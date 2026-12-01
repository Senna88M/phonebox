using System.Text.Json;
using Microsoft.Extensions.Logging.Abstractions;
using PhoneBox.Agent;
using Xunit;

/// <summary>
/// AskUserQuestion with up to four questions, multi-select and typed answers, answered on the phone one card after the
/// other; the answers go back together as updatedInput.answers ({ question: "Label" } or "Label A, Label B").
/// </summary>
[Collection("Approval request expiry")] // shares the static PhoneLastSeen with ApprovalExpiryTests
public sealed class ClaudeMultiQuestionTests : IDisposable
{
    private readonly long _phone = Interlocked.Read(ref ApprovalStore.PhoneLastSeen);
    private readonly string _dir = Directory.CreateTempSubdirectory("pb-claude-multi-").FullName;
    private readonly PushStore _events;

    public ClaudeMultiQuestionTests()
    {
        _events = new PushStore(NullLogger<PushStore>.Instance, Path.Combine(_dir, "events.json"));
        Interlocked.Exchange(ref ApprovalStore.PhoneLastSeen, long.MaxValue);
    }

    public void Dispose()
    {
        Interlocked.Exchange(ref ApprovalStore.PhoneLastSeen, _phone);
        _events.Dispose();
        Directory.Delete(_dir, recursive: true);
    }

    private static JsonElement Json(string s) => JsonDocument.Parse(s).RootElement.Clone();

    private const string Four = """
        {"questions":[
          {"header":"Route","question":"Which route?","multiSelect":false,"options":[{"label":"VNC"},{"label":"Spacedesk"}]},
          {"header":"Wake word","question":"When may the mic listen?","multiSelect":false,"options":[{"label":"Plugged in"},{"label":"Always"}]},
          {"header":"Model","question":"Which model?","multiSelect":false,"options":[{"label":"Keep"},{"label":"Switch"}]},
          {"header":"Alerts","question":"What should I build?","multiSelect":true,"options":[{"label":"Wake clock","description":"light the screen"},{"label":"Quick actions"},{"label":"Hook check"}]}]}
        """;

    private static JsonElement Request(string toolInput) =>
        Json("""{"tool_name":"AskUserQuestion","session_id":"s","cwd":"/work/app","tool_input":""" + toolInput + "}");

    private ConfigStore Config()
    {
        var path = Path.Combine(_dir, "config.json");
        File.WriteAllText(path, "{\"claude\":{\"phoneApprovals\":true,\"onlyWhenAway\":false,\"timeoutSec\":30,\"answerQuestions\":true,\"typedAnswers\":true}}");
        return new ConfigStore(path);
    }

    private ApprovalStore Store() => new(_events, NullLogger<ApprovalStore>.Instance);
    private static SessionMonitor Sessions() => new(NullLogger<SessionMonitor>.Instance);

    // the card on the phone, other than the one just answered (that one leaves a moment after its answer)
    private static async Task<Approval> CardAsync(ApprovalStore store, string? except = null)
    {
        for (var i = 0; i < 200; i++)
        {
            if (store.Snapshot() is [var card] && card.Id != except) return card;
            await Task.Delay(20);
        }
        throw new TimeoutException("no card reached the phone");
    }

    [Fact]
    public void OneToFourQuestionsAreAnswerableWithMultiSelect()
    {
        var steps = ClaudeHook.AnswerableQuestions(Json(Four).Clone());
        Assert.NotNull(steps);
        Assert.Equal(4, steps!.Count);
        Assert.False(steps[0].Multi);
        Assert.True(steps[3].Multi);
        Assert.StartsWith("Question 2 of 4", steps[1].Detail);
        Assert.Contains("When may the mic listen?", steps[1].Detail);
        Assert.DoesNotContain("Which route?", steps[1].Detail);
    }

    [Theory]
    [InlineData("""{"questions":[]}""")]
    [InlineData("""{"questions":[{"question":"A?","options":[{"label":"x"}]},{"question":"A?","options":[{"label":"y"}]}]}""")] // the same question twice
    [InlineData("""{"questions":[{"question":"Q?","multiSelect":"yes","options":[{"label":"x"}]}]}""")]
    [InlineData("""{"questions":[{"question":"Q?","extra":1,"options":[{"label":"x"}]}]}""")]
    [InlineData("""{"questions":[{"question":"Q?","options":[{"label":"x"},{"label":"x"}]}]}""")]
    [InlineData("""{"questions":[{"question":"1","options":[{"label":"x"}]},{"question":"2","options":[{"label":"x"}]},{"question":"3","options":[{"label":"x"}]},{"question":"4","options":[{"label":"x"}]},{"question":"5","options":[{"label":"x"}]}]}""")]
    public void OtherShapesKeepTheTextCard(string input) => Assert.Null(ClaudeHook.AnswerableQuestions(Json(input)));

    [Fact]
    public void MultiAnswersJoinTheChoicesAndOneTypedText()
    {
        var opts = new[] { new ApprovalOption("A", "A", null), new ApprovalOption("B", "B", null), new ApprovalOption("C", "C", null) };
        Assert.Equal("A, C", ApprovalStore.MultiAnswer("A\nC", opts, custom: false));
        Assert.Equal("A", ApprovalStore.MultiAnswer("A\nA", opts, custom: false)); // a choice counts once
        Assert.Equal("B, something else", ApprovalStore.MultiAnswer("B\nsomething else", opts, custom: true));
        Assert.Null(ApprovalStore.MultiAnswer("B\nsomething else", opts, custom: false)); // not a choice, and no typed text allowed
        Assert.Null(ApprovalStore.MultiAnswer("", opts, custom: true));
        Assert.Null(ApprovalStore.MultiAnswer("typed\nmore typed", opts, custom: true)); // only one typed answer
    }

    [Fact]
    public async Task FourQuestionsAreAskedOneCardAtATimeAndAnsweredTogether()
    {
        var store = Store();
        var asking = ClaudeHook.HandlePermissionAsync(Request(Four), Config(), store, Sessions(), CancellationToken.None,
            "Claude Code", null, allowQuestions: true, answerQuestions: true);

        var card = await CardAsync(store);
        Assert.Equal("question", card.Kind);
        Assert.StartsWith("Question 1 of 4", card.Detail);
        Assert.False(card.Multi);
        Assert.True(store.Decide(card.Id, "answer", "VNC"));

        card = await CardAsync(store, card.Id);
        Assert.StartsWith("Question 2 of 4", card.Detail);
        Assert.True(store.Decide(card.Id, "answer", "Plugged in"));

        card = await CardAsync(store, card.Id);
        Assert.StartsWith("Question 3 of 4", card.Detail);
        Assert.True(card.Custom); // typed answers are on
        Assert.True(store.Decide(card.Id, "answer", "my own model idea"));

        card = await CardAsync(store, card.Id);
        Assert.StartsWith("Question 4 of 4", card.Detail);
        Assert.True(card.Multi);
        Assert.False(store.Decide(card.Id, "answer", "Nonsense\nWake clock\nHook check\nsecond typed")); // two typed answers: refused
        Assert.True(store.Decide(card.Id, "answer", "Wake clock\nHook check\nand a typed extra"));

        var decision = JsonSerializer.SerializeToElement(await asking).GetProperty("hookSpecificOutput").GetProperty("decision");
        Assert.Equal("allow", decision.GetProperty("behavior").GetString());
        var answers = decision.GetProperty("updatedInput").GetProperty("answers");
        Assert.Equal("VNC", answers.GetProperty("Which route?").GetString());
        Assert.Equal("Plugged in", answers.GetProperty("When may the mic listen?").GetString());
        Assert.Equal("my own model idea", answers.GetProperty("Which model?").GetString());
        Assert.Equal("Wake clock, Hook check, and a typed extra", answers.GetProperty("What should I build?").GetString());
        // the questions go back unchanged
        Assert.Equal(4, decision.GetProperty("updatedInput").GetProperty("questions").GetArrayLength());
    }

    [Fact]
    public async Task AnsweringOnTheComputerWithdrawsTheCurrentStepCard()
    {
        var store = Store();
        var asking = ClaudeHook.HandlePermissionAsync(Request(Four), Config(), store, Sessions(), CancellationToken.None,
            "Claude Code", null, allowQuestions: true, answerQuestions: true);
        var card = await CardAsync(store);
        Assert.StartsWith("Question 1 of 4", card.Detail);

        var done = Json("""{"hook_event_name":"PostToolUse","session_id":"s","tool_name":"AskUserQuestion","tool_input":""" + Four + "}");
        Assert.Equal(1, ClaudeHook.Continued(done, store));
        Assert.Null(await asking); // no answer: Claude Code asks in the terminal as usual
        Assert.Empty(store.Snapshot());
    }

    [Fact]
    public async Task ASingleQuestionStillGetsTheOriginalCard()
    {
        var store = Store();
        const string one = """{"questions":[{"header":"H","question":"Pick?","multiSelect":false,"options":[{"label":"a"},{"label":"b"}]}]}""";
        var asking = ClaudeHook.HandlePermissionAsync(Request(one), Config(), store, Sessions(), CancellationToken.None,
            "Claude Code", null, allowQuestions: true, answerQuestions: true);
        var card = await CardAsync(store);
        Assert.DoesNotContain("Question 1 of", card.Detail);
        Assert.True(store.Decide(card.Id, "answer", "b"));
        var answers = JsonSerializer.SerializeToElement(await asking).GetProperty("hookSpecificOutput").GetProperty("decision")
            .GetProperty("updatedInput").GetProperty("answers");
        Assert.Equal("b", answers.GetProperty("Pick?").GetString());
    }
}
