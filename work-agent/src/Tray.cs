// (The work agent 1.0.2; the user, 2026-12-03: "can we make it hide the tailscale windows tray icon after installing and
// setting unattended access?") Tailscale's tray app (tailscale-ipn.exe) starts at every sign-in from the all-users
// Startup shortcut its installer makes; its service (tailscaled) keeps the PC on the tailnet without it once it runs
// unattended. So, at the agent's start and every 6 hours (a Tailscale update puts the shortcut back): when Tailscale runs
// unattended (its policy UnattendedMode=always, or its ForceDaemon pref), the shortcut goes and the tray apps running now
// close. Without unattended mode the tray is how Tailscale stays signed in: left alone. Someone at the PC can still open
// Tailscale from the Start menu. Test mode (BEAMWORK_TEST=1, a developer's own PC): never.
using System;
using System.Diagnostics;
using System.IO;
using Microsoft.Win32;

namespace BeamWork
{
    static class TailscaleTray
    {
        static string Shortcut { get { return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonStartup), "Tailscale.lnk"); } }

        public static void Hide()
        {
            if (Agent.TestMode || Agent.Foreground) return;
            try
            {
                if (!File.Exists(Shortcut)) return;
                if (!Unattended()) { Log.Write("Tailscale's tray icon stays: Tailscale doesn't run unattended here (the tray keeps it signed in)"); return; }
                File.Delete(Shortcut);
                int closed = 0;
                foreach (var p in Process.GetProcessesByName("tailscale-ipn"))
                {
                    try { p.Kill(); closed++; } catch { }
                    finally { p.Dispose(); }
                }
                Log.Write("Tailscale's tray icon hidden: it no longer starts at sign-in (" + closed + " closed); its service keeps this PC connected");
            }
            catch (Exception ex) { Log.Error("hiding Tailscale's tray icon", ex); }
        }

        // Tailscale runs unattended: its policy (the MSI's TS_UNATTENDEDMODE=always), or its own pref (tailscale up
        // --unattended=true: ForceDaemon in `tailscale debug prefs`).
        static bool Unattended()
        {
            try
            {
                using (var k = Registry.LocalMachine.OpenSubKey(@"SOFTWARE\Policies\Tailscale"))
                    if (k != null && string.Equals(Convert.ToString(k.GetValue("UnattendedMode")), "always", StringComparison.OrdinalIgnoreCase)) return true;
            }
            catch { }
            try
            {
                string exe = Path.Combine(Environment.GetEnvironmentVariable("ProgramW6432") ?? Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), @"Tailscale\tailscale.exe");
                if (!File.Exists(exe)) return false;
                using (var p = Process.Start(new ProcessStartInfo(exe, "debug prefs") { UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, RedirectStandardError = true }))
                {
                    var read = p.StandardOutput.ReadToEndAsync();
                    if (!p.WaitForExit(15000)) { try { p.Kill(); } catch { } return false; }
                    var prefs = Json.ParseObjectQuiet(read.Result);
                    return Json.Bool(prefs, "ForceDaemon", false);
                }
            }
            catch { return false; }
        }
    }
}
