using PhoneBox.Agent;
using Xunit;

/// <summary>The free `claude -p /usage` reading (see ClaudeCli).</summary>
public sealed class ClaudeCliTests
{
    private const string Real = "You are currently using your subscription to power your Claude Code usage\n\n" +
        "Current session: 44% used \u00b7 resets Dec 2, 3:09pm (Europe/Amsterdam)\n" +
        "Current week (all models): 6% used \u00b7 resets Dec 9, 2:59am (Europe/Amsterdam)\n\nWhat's contributing to your usage?\n";

    private static long Ms(int y, int mo, int d, int h, int mi) =>
        new DateTimeOffset(new DateTime(y, mo, d, h, mi, 0), TimeZoneInfo.Local.GetUtcOffset(new DateTime(y, mo, d, h, mi, 0))).ToUnixTimeMilliseconds();

    [Fact]
    public void ReadsSessionAndWeekWithTheirResets()
    {
        var now = Ms(2026, 12, 2, 12, 0);
        var limits = ClaudeCli.ParseText(Real, now)!;
        Assert.Equal(2, limits.Count);
        Assert.Equal(("5-hour session", 44.0, 5L * 3600), (limits[0].Label, limits[0].Percent, limits[0].WindowSec!.Value));
        Assert.Equal(Ms(2026, 12, 2, 15, 9), limits[0].ResetsAt);
        Assert.Equal(("Weekly", 6.0), (limits[1].Label, limits[1].Percent));
        Assert.Equal(Ms(2026, 12, 9, 2, 59), limits[1].ResetsAt);
    }

    [Fact]
    public void ATimeWithoutADateMeansTodayOrTomorrow()
    {
        Assert.Equal(Ms(2026, 12, 2, 15, 9), ClaudeCli.ParseReset("3:09pm", Ms(2026, 12, 2, 12, 0)));
        Assert.Equal(Ms(2026, 12, 3, 3, 9), ClaudeCli.ParseReset("3:09am", Ms(2026, 12, 2, 12, 0)));
    }

    [Fact]
    public void OnlyAFreeLocalCommandIsAccepted()
    {
        var ok = "{\"local_command\":\"usage\",\"total_cost_usd\":0,\"result\":" + System.Text.Json.JsonSerializer.Serialize(Real) + "}";
        Assert.NotNull(ClaudeCli.Parse(ok, Ms(2026, 12, 2, 12, 0), out var free1));
        Assert.True(free1);
        var paid = "{\"local_command\":\"usage\",\"total_cost_usd\":0.02,\"result\":\"x\"}";
        Assert.Null(ClaudeCli.Parse(paid, 0, out var free2));
        Assert.False(free2);
        Assert.Null(ClaudeCli.Parse("{\"result\":\"a model answer\"}", 0, out var free3));  // not a local command: it would have cost something
        Assert.False(free3);
    }
}
