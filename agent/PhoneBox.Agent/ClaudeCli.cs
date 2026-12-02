using System.Diagnostics;
using System.Globalization;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace PhoneBox.Agent;

/// <summary>
/// The Claude quota without the OAuth token: Claude Code's own <c>claude -p /usage</c> is a local command (no model call, no
/// credits; its JSON says so: <c>local_command: "usage"</c> and no cost). Running it also makes Claude Code renew an expired
/// sign-in, which is what keeps the normal OAuth reading working when only Claude Desktop is used for chatting: nothing else runs
/// Claude Code to renew the token. It is only asked while the token is expired or refused, at most every ten minutes, and it is
/// switched off for good if it ever turns out not to be free.
/// </summary>
internal static class ClaudeCli
{
    private const long MinGapMs = 10 * 60 * 1000;
    private static long _lastRunAt;
    private static volatile bool _off;

    internal static string? Exe()
    {
        var home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        foreach (var c in new[] { Path.Combine(home, ".local", "bin", "claude.exe"), Path.Combine(home, ".local", "bin", "claude") })
            if (File.Exists(c)) return c;
        foreach (var dir in (Environment.GetEnvironmentVariable("PATH") ?? "").Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries))
            foreach (var name in new[] { "claude.exe", "claude" })
            {
                try { var p = Path.Combine(dir.Trim('"'), name); if (File.Exists(p)) return p; } catch (ArgumentException) { }
            }
        return null;
    }

    /// <summary>The limits from <c>claude -p /usage</c>, or null (not installed, asked recently, failed, or not free).</summary>
    internal static async Task<List<QuotaLimit>?> ReadAsync(long nowMs, CancellationToken ct)
    {
        if (_off || nowMs - _lastRunAt < MinGapMs || Exe() is not { } exe) return null;
        _lastRunAt = nowMs;
        try
        {
            var psi = new ProcessStartInfo(exe)
            {
                RedirectStandardOutput = true, RedirectStandardError = true, UseShellExecute = false, CreateNoWindow = true,
                WorkingDirectory = Path.GetTempPath(),
            };
            foreach (var a in new[] { "-p", "/usage", "--output-format", "json", "--no-session-persistence" }) psi.ArgumentList.Add(a);
            using var proc = Process.Start(psi);
            if (proc is null) return null;
            var stdout = proc.StandardOutput.ReadToEndAsync(ct);
            _ = proc.StandardError.ReadToEndAsync(ct);
            using var limit = CancellationTokenSource.CreateLinkedTokenSource(ct);
            limit.CancelAfter(TimeSpan.FromSeconds(45));
            try { await proc.WaitForExitAsync(limit.Token); }
            catch (OperationCanceledException) { try { proc.Kill(true); } catch (InvalidOperationException) { } return null; }
            return Parse(await stdout, nowMs, out var free) ?? (free ? null : Off());
        }
        catch (Exception ex) when (ex is System.ComponentModel.Win32Exception or IOException or InvalidOperationException) { return null; }
    }

    private static List<QuotaLimit>? Off() { _off = true; return null; }

    /// <summary>Limits out of the command's JSON. <paramref name="free"/> is false when the command was not a free local command.</summary>
    internal static List<QuotaLimit>? Parse(string json, long nowMs, out bool free)
    {
        free = true;
        try
        {
            using var doc = JsonDocument.Parse(json);
            var root = doc.RootElement;
            var local = root.TryGetProperty("local_command", out var lc) && lc.ValueKind == JsonValueKind.String && lc.GetString() == "usage";
            var cost = root.TryGetProperty("total_cost_usd", out var tc) && tc.ValueKind == JsonValueKind.Number ? tc.GetDouble() : 0;
            if (!local || cost > 0) { free = false; return null; }
            return ParseText(root.TryGetProperty("result", out var r) ? r.GetString() ?? "" : "", nowMs);
        }
        catch (JsonException) { return null; }
    }

    private static readonly Regex Line = new(@"^Current (?<what>session|week)(?<paren>[^:\r\n]*):\s*(?<pct>\d+)% used(?<rest>[^\r\n]*)", RegexOptions.Multiline);

    internal static List<QuotaLimit>? ParseText(string text, long nowMs)
    {
        var list = new List<QuotaLimit>();
        foreach (Match m in Line.Matches(text))
        {
            var session = m.Groups["what"].Value == "session";
            var paren = m.Groups["paren"].Value.Trim().Trim('(', ')');
            var label = session ? "5-hour session" : paren is "" or "all models" ? "Weekly" : "Weekly · " + paren;
            var pct = double.Parse(m.Groups["pct"].Value, CultureInfo.InvariantCulture);
            var reset = Regex.Match(m.Groups["rest"].Value, @"resets\s+(?<t>[^(\r\n]+)");
            long? at = reset.Success ? ParseReset(reset.Groups["t"].Value.Trim(), nowMs) : null;
            list.Add(new QuotaLimit(label, pct, at, session ? 5 * 3600 : 7 * 86400, pct >= 95 ? "critical" : pct >= 80 ? "warning" : "normal"));
        }
        return list.Count == 0 ? null : list;
    }

    /// <summary>"Dec 2, 3:09pm" or "3:09pm" (this computer's time zone) as Unix milliseconds.</summary>
    internal static long? ParseReset(string text, long nowMs)
    {
        var now = DateTimeOffset.FromUnixTimeMilliseconds(nowMs).ToLocalTime().DateTime;
        string[] formats = ["MMM d, h:mmtt", "MMM d, htt", "h:mmtt", "htt"];
        if (!DateTime.TryParseExact(text, formats, CultureInfo.InvariantCulture, DateTimeStyles.AllowWhiteSpaces, out var dt)) return null;
        var timeOnly = text.Length > 0 && char.IsDigit(text[0]);   // a time without a date parses as today, a date without a year as this year
        if (dt < now.AddHours(-1)) dt = timeOnly ? dt.AddDays(1) : dt.AddYears(1);
        return new DateTimeOffset(dt, TimeZoneInfo.Local.GetUtcOffset(dt)).ToUnixTimeMilliseconds();
    }
}
