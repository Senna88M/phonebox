using System.Text.Json;

namespace PhoneBox.Agent;

/// <summary>
/// How full the context window of the Claude Code chat you are working in is: the third ring next to the 5-hour and weekly
/// limits. It is read from the newest chat transcript (~/.claude/projects/*/*.jsonl, read only): the last assistant message
/// records the tokens the model was given (input + cache) and wrote. Claude Code itself is not touched.
/// </summary>
internal static class ClaudeContext
{
    /// <summary>A chat not touched for this long is no longer "the active chat": the ring then shows nothing.</summary>
    private const long ActiveMs = 12L * 3600 * 1000;
    private const long Window200k = 200_000, Window1M = 1_000_000;
    private static (long At, string? Path, long Mtime, QuotaLimit? Limit) _cache;

    /// <summary>
    /// The context ring, or null without a recent chat. <paramref name="window"/> is the model's window in tokens; 0 = automatic:
    /// 200k, or 1M once a chat holds more than 200k (the transcript does not say which one the chat runs with).
    /// </summary>
    internal static QuotaLimit? Read(long nowMs, long window = 0, string? projectsRoot = null)
    {
        try
        {
            var root = projectsRoot ?? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".claude", "projects");
            if (!Directory.Exists(root)) return null;
            if (nowMs - _cache.At < 4000 && projectsRoot is null) return _cache.Limit;
            var newest = new DirectoryInfo(root).EnumerateDirectories()
                .SelectMany(d => d.EnumerateFiles("*.jsonl", SearchOption.TopDirectoryOnly))
                .OrderByDescending(f => f.LastWriteTimeUtc).FirstOrDefault();
            QuotaLimit? limit = null;
            if (newest is not null && nowMs - new DateTimeOffset(newest.LastWriteTimeUtc).ToUnixTimeMilliseconds() <= ActiveMs)
            {
                var used = LastContextTokens(newest.FullName);
                if (used is > 0) limit = Limit(used.Value, window);
            }
            if (projectsRoot is null) _cache = (nowMs, newest?.FullName, 0, limit);
            return limit;
        }
        catch (Exception) { return null; } // a transcript that is being written or locked: the ring just keeps its last value next time
    }

    internal static QuotaLimit Limit(long used, long window)
    {
        var w = window > 0 ? window : used > Window200k ? Window1M : Window200k;
        var pct = Math.Min(100.0, used * 100.0 / w);
        return new QuotaLimit("Context", pct, null, null, pct >= 95 ? "critical" : pct >= 80 ? "warning" : "normal",
            ResetDescription: $"{used / 1000}k of {w / 1000}k tokens");
    }

    /// <summary>The tokens in the context after the chat's last assistant message, from the end of the transcript.</summary>
    internal static long? LastContextTokens(string path)
    {
        using var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
        var take = (int)Math.Min(fs.Length, 400_000); // a message line holds the content too: the tail has the newest few
        fs.Seek(-take, SeekOrigin.End);
        var buf = new byte[take];
        var n = 0;
        while (n < take) { var r = fs.Read(buf, n, take - n); if (r == 0) break; n += r; }
        var lines = System.Text.Encoding.UTF8.GetString(buf, 0, n).Split('\n');
        for (var i = lines.Length - 1; i >= 0; i--)
        {
            var line = lines[i];
            if (!line.Contains("\"usage\"", StringComparison.Ordinal) || !line.Contains("\"assistant\"", StringComparison.Ordinal)) continue;
            try
            {
                using var doc = JsonDocument.Parse(line);
                var root = doc.RootElement;
                if (root.TryGetProperty("isSidechain", out var side) && side.ValueKind == JsonValueKind.True) continue; // a sub-agent's own context
                if (!root.TryGetProperty("message", out var msg) || msg.ValueKind != JsonValueKind.Object
                    || !msg.TryGetProperty("usage", out var u) || u.ValueKind != JsonValueKind.Object) continue;
                long N(string k) => u.TryGetProperty(k, out var v) && v.TryGetInt64(out var x) ? x : 0;
                var total = N("input_tokens") + N("cache_creation_input_tokens") + N("cache_read_input_tokens") + N("output_tokens");
                if (total > 0) return total;
            }
            catch (JsonException) { } // the first line of the tail is cut in the middle, the last may be half written
        }
        return null;
    }
}
