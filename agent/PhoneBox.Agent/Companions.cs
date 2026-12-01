using System.Diagnostics;
using System.Text.Json;

namespace PhoneBox.Agent;

/// <summary>
/// Programs that belong to PhoneBox and run only while it does: PhoneBox starts them when it starts and stops them when it
/// quits (tray › Quit), so "Start with Windows" in the tray is the only startup switch there is. They are listed in
/// companions.json in the settings folder; no file means none. An entry is either a program (exe, optional args, dir; started
/// hidden) or a scheduled task to run on demand (task; for an elevated program such as LibreHardwareMonitor, which this agent
/// cannot start itself). Off-switch per entry: "enabled": false.
/// </summary>
internal static class Companions
{
    private sealed record Entry(string Name, bool Enabled = true, string? Exe = null, string? Args = null, string? Dir = null, string? Task = null);

    private static readonly List<Process> Running = new();
    private static readonly List<string> Tasks = new();

    private static string FilePath => Path.Combine(AppPaths.ConfigDir, "companions.json");

    public static void Start(ILogger log)
    {
        if (!OperatingSystem.IsWindows() || !File.Exists(FilePath)) return;
        KillLeftovers();
        Entry[] entries;
        try
        {
            entries = JsonSerializer.Deserialize<Entry[]>(File.ReadAllText(FilePath), new JsonSerializerOptions { PropertyNameCaseInsensitive = true }) ?? [];
        }
        catch (Exception e)
        {
            log.LogWarning("companions.json could not be read: {Message}", e.Message);
            return;
        }
        foreach (var e in entries.Where(x => x.Enabled))
        {
            try
            {
                if (e.Task is { Length: > 0 } task)
                {
                    Run("schtasks.exe", $"/run /tn \"{task}\"");
                    Tasks.Add(task);
                    log.LogInformation("companion {Name}: scheduled task {Task} started", e.Name, task);
                }
                else if (e.Exe is { Length: > 0 } exe && File.Exists(exe))
                {
                    var p = Process.Start(new ProcessStartInfo(exe, e.Args ?? "")
                    {
                        WorkingDirectory = e.Dir ?? Path.GetDirectoryName(exe) ?? "",
                        UseShellExecute = false,
                        CreateNoWindow = true,
                        WindowStyle = ProcessWindowStyle.Hidden,
                    });
                    if (p is not null) { Running.Add(p); Remember(); }
                    log.LogInformation("companion {Name}: started", e.Name);
                }
                else log.LogWarning("companion {Name}: nothing to start (no task, or {Exe} is missing)", e.Name, e.Exe);
            }
            catch (Exception ex)
            {
                log.LogWarning("companion {Name} failed to start: {Message}", e.Name, ex.Message);
            }
        }
    }

    public static void Stop()
    {
        foreach (var p in Running)
        {
            try { if (!p.HasExited) p.Kill(true); } catch { }
        }
        Running.Clear();
        try { File.Delete(PidFile); } catch { }
        foreach (var task in Tasks) Run("schtasks.exe", $"/end /tn \"{task}\"");
        Tasks.Clear();
    }

    private static void Run(string exe, string args)
    {
        try
        {
            using var p = Process.Start(new ProcessStartInfo(exe, args) { CreateNoWindow = true, UseShellExecute = false });
            p?.WaitForExit(5000);
        }
        catch { }
    }

    // a PhoneBox that crashed leaves its companions running: their process ids are kept and those processes are ended at the next start
    private static string PidFile => Path.Combine(AppPaths.LocalDir, "companions.pids");

    private static void Remember()
    {
        try { File.WriteAllLines(PidFile, Running.Where(p => !p.HasExited).Select(p => $"{p.ProcessName}:{p.Id}")); } catch { }
    }

    private static void KillLeftovers()
    {
        try
        {
            if (!File.Exists(PidFile)) return;
            foreach (var line in File.ReadAllLines(PidFile))
            {
                var parts = line.Split(':');
                if (parts.Length != 2 || !int.TryParse(parts[1], out var id)) continue;
                try { using var p = Process.GetProcessById(id); if (p.ProcessName == parts[0]) p.Kill(true); } catch { }
            }
            File.Delete(PidFile);
        }
        catch { }
    }
}
