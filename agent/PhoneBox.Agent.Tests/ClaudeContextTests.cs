using PhoneBox.Agent;
using Xunit;

/// <summary>The context ring: tokens of the newest chat's last assistant message against the window.</summary>
public sealed class ClaudeContextTests : IDisposable
{
    private readonly string _root = Directory.CreateTempSubdirectory("pb-ctx-").FullName;

    public void Dispose() => Directory.Delete(_root, true);

    private string Chat(string project, params string[] lines)
    {
        var dir = Directory.CreateDirectory(Path.Combine(_root, project)).FullName;
        var file = Path.Combine(dir, Guid.NewGuid() + ".jsonl");
        File.WriteAllLines(file, lines);
        return file;
    }

    private static string Assistant(long input, long cacheWrite, long cacheRead, long output, bool side = false) =>
        "{\"isSidechain\":" + (side ? "true" : "false") + ",\"type\":\"assistant\",\"message\":{\"role\":\"assistant\",\"usage\":{\"input_tokens\":" + input
        + ",\"cache_creation_input_tokens\":" + cacheWrite + ",\"cache_read_input_tokens\":" + cacheRead + ",\"output_tokens\":" + output + "}}}";

    [Fact]
    public void LastMainAssistantMessageDecidesTheTokens()
    {
        Chat("a", Assistant(1, 10, 1000, 5), Assistant(2, 100, 49_000, 50), Assistant(9, 9, 9, 9, side: true), """{"type":"user"}""");
        var limit = ClaudeContext.Read(DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(), projectsRoot: _root);
        Assert.NotNull(limit);
        Assert.Equal("Context", limit!.Label);
        Assert.Equal(49_152 * 100.0 / 200_000, limit.Percent, 3); // 2 + 100 + 49000 + 50, in a 200k window
    }

    [Fact]
    public void MoreThan200kMeansTheMillionTokenWindow() =>
        Assert.Equal(60.0, ClaudeContext.Limit(600_000, 0).Percent, 3);

    [Fact]
    public void ConfiguredWindowWins() =>
        Assert.Equal(10.0, ClaudeContext.Limit(100_000, 1_000_000).Percent, 3);

    [Fact]
    public void WarnsAndStaysUnderOneHundred()
    {
        Assert.Equal("warning", ClaudeContext.Limit(170_000, 200_000).Severity);
        Assert.Equal(100.0, ClaudeContext.Limit(250_000, 200_000).Percent);
    }

    [Fact]
    public void NoChatMeansNoRing() =>
        Assert.Null(ClaudeContext.Read(DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(), projectsRoot: _root));
}
