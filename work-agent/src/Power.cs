// Restart, shut down, sign out, lock (the user, 2026-12-03: "remote restart … all of those IT IT things"). Restart and
// shut down go through Windows' own shutdown.exe, which shows whoever is at the PC a notice with the time left and the
// message (and works on Windows Server too: the agent is SYSTEM); "cancel" takes a waiting one back. Sign out ends the
// session at the screen; lock locks it (run as that user). Test mode (BEAMWORK_TEST=1) only logs.
using System;
using System.Collections.Generic;
using System.Diagnostics;

namespace BeamWork
{
    static class Power
    {
        public static void OnEvent(Agent agent, Dictionary<string, object> d)
        {
            string action = Json.Str(d, "action") ?? "";
            int delay = (int)Math.Max(0, Math.Min(3600, Json.Long(d, "delay", 60)));
            string by = Json.Str(d, "by") ?? "one of your devices";
            string message = Clean(Json.Str(d, "message"));
            if (message.Length == 0) message = "This PC will " + (action == "shutdown" ? "shut down" : "restart") + " for maintenance (Beam, from " + by + ").";
            Log.Write("Power: " + action + (action == "restart" || action == "shutdown" ? " in " + delay + " s" : "") + ", asked from " + by);
            if (Agent.TestMode) { Log.Write("Power: test mode, nothing done"); return; }
            try
            {
                switch (action)
                {
                    case "restart": Shutdown("/r /t " + delay + " /d p:4:1 /c \"" + message + "\""); break;
                    case "shutdown": Shutdown("/s /t " + delay + " /d p:4:1 /c \"" + message + "\""); break;
                    case "cancel": Shutdown("/a"); break;
                    case "signout":
                        uint session = Native.WTSGetActiveConsoleSessionId();
                        if (session == Native.NoSession || !Native.WTSLogoffSession(IntPtr.Zero, session, false)) Log.Write("Power: nobody to sign out at the screen");
                        break;
                    case "lock":
                        string why = UserProcess.Start("rundll32.exe user32.dll,LockWorkStation");
                        if (why != null) Log.Write("Power: couldn't lock (" + why + ")");
                        break;
                    default: Log.Write("Power: an action this agent doesn't know (" + action + ")"); break;
                }
            }
            catch (Exception ex) { Log.Error("power " + action, ex); }
        }

        // The message goes inside shutdown.exe's quotes: no quotes, no line breaks, at most 400 characters.
        static string Clean(string s)
        {
            if (string.IsNullOrEmpty(s)) return "";
            var t = s.Replace("\"", "'").Replace("\r", " ").Replace("\n", " ").Trim();
            return t.Length > 400 ? t.Substring(0, 400) : t;
        }

        static void Shutdown(string args)
        {
            var psi = new ProcessStartInfo(Environment.ExpandEnvironmentVariables(@"%SystemRoot%\System32\shutdown.exe"), args) { UseShellExecute = false, CreateNoWindow = true };
            using (var p = Process.Start(psi))
            {
                p.WaitForExit(15000);
                if (p.HasExited && p.ExitCode != 0) Log.Write("Power: shutdown.exe said " + p.ExitCode + (args == "/a" ? " (nothing was waiting?)" : ""));
            }
        }
    }
}
