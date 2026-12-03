// Installing the work agent on a work PC (by hand as an administrator, or as ESET PROTECT's Run Command task, which runs
// as SYSTEM): BeamWork.exe into %ProgramFiles%\BeamWork, its settings into %ProgramData%\BeamWork (only SYSTEM and
// administrators), the service "BeamWork" (LocalSystem, automatic, restarted by Windows if it ends), started at once.
// The enrollment key is kept (sealed) only until the service has signed in with it. Installing again (a new key, a new
// address) keeps the PC's device id, so it stays the same work PC in Beam.
using System;
using System.Diagnostics;
using System.IO;
using System.Security.Principal;
using System.Threading;

namespace BeamWork
{
    static class Install
    {
        public const string ServiceName = "BeamWork";
        static string ProgramDir { get { return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "BeamWork"); } }
        static string ExePath { get { return Path.Combine(ProgramDir, "BeamWork.exe"); } }

        static bool IsAdmin()
        {
            using (var id = WindowsIdentity.GetCurrent()) return new WindowsPrincipal(id).IsInRole(WindowsBuiltInRole.Administrator) || id.IsSystem;
        }

        static string Arg(string[] args, string name)
        {
            for (int i = 1; i < args.Length - 1; i++) if (string.Equals(args[i], name, StringComparison.OrdinalIgnoreCase)) return args[i + 1];
            return null;
        }

        public static int Run(string[] args)
        {
            string server = (Arg(args, "--server") ?? "").Trim().TrimEnd('/'), key = (Arg(args, "--key") ?? "").Trim(), name = (Arg(args, "--name") ?? "").Trim();
            Uri u;
            if (!Uri.TryCreate(server, UriKind.Absolute, out u) || (u.Scheme != "https" && !(u.Scheme == "http" && (u.IsLoopback || u.Host.StartsWith("100.", StringComparison.Ordinal)))))
                throw new ArgumentException("--server must be Beam's https address (Settings, Work PCs shows the whole command)");
            if (!key.StartsWith("be_", StringComparison.Ordinal) || key.Length < 20) throw new ArgumentException("--key must be an enrollment key from Beam (be_...)");
            bool test = Agent.TestMode;
            if (!test && !IsAdmin()) throw new UnauthorizedAccessException("run it as an administrator (or as SYSTEM, e.g. ESET PROTECT's Run Command task)");

            if (!test) { Sc("stop " + ServiceName, true); WaitStopped(); }
            var cfg = Config.Load();
            if (!test) Config.LockDown(Config.Dir);
            if (string.IsNullOrEmpty(cfg.DeviceId)) cfg.DeviceId = "work-" + Config.Hex(Config.RandomBytes(8));
            if (string.IsNullOrEmpty(cfg.Profile)) cfg.Profile = Config.Hex(Config.RandomBytes(8));
            if (string.IsNullOrEmpty(cfg.DeviceKey)) cfg.DeviceKey = Config.Base64Url(Config.RandomBytes(32));
            if (!string.Equals(cfg.Server, server, StringComparison.OrdinalIgnoreCase)) cfg.Token = null; // (another Beam: sign in there)
            cfg.Server = server;
            cfg.Name = name.Length > 0 ? name : (string.IsNullOrEmpty(cfg.Name) ? Environment.MachineName : cfg.Name);
            cfg.EnrollKey = key;
            cfg.Save();
            if (test) { Console.WriteLine("Set up in " + Config.Dir + " (test mode: no service)"); return 0; }

            string self = Process.GetCurrentProcess().MainModule.FileName;
            Directory.CreateDirectory(ProgramDir);
            if (!string.Equals(Path.GetFullPath(self), Path.GetFullPath(ExePath), StringComparison.OrdinalIgnoreCase)) File.Copy(self, ExePath, true);
            string bin = "\"" + ExePath + "\" service";
            if (Sc("query " + ServiceName, true) == 0) Sc("config " + ServiceName + " binPath= \"" + bin.Replace("\"", "\\\"") + "\" start= auto obj= LocalSystem", false);
            else Sc("create " + ServiceName + " binPath= \"" + bin.Replace("\"", "\\\"") + "\" start= auto obj= LocalSystem DisplayName= \"Beam work agent\"", false);
            Sc("description " + ServiceName + " \"Keeps this PC reachable from Beam (remote help, monitoring). Beam for work.\"", true);
            Sc("failure " + ServiceName + " reset= 86400 actions= restart/5000/restart/10000/restart/60000", true);
            Sc("failureflag " + ServiceName + " 1", true);
            // Ctrl+Alt+Del from the viewer: Windows lets a service send it (SendSAS) only with this policy (1: services).
            try
            {
                using (var k = Microsoft.Win32.Registry.LocalMachine.CreateSubKey(@"SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System"))
                {
                    object v = k.GetValue("SoftwareSASGeneration");
                    if (!(v is int) || ((int)v & 1) == 0) k.SetValue("SoftwareSASGeneration", (v is int ? (int)v : 0) | 1, Microsoft.Win32.RegistryValueKind.DWord);
                }
            }
            catch (Exception ex) { Log.Write("Couldn't allow Ctrl+Alt+Del from the service: " + ex.Message); }
            Sc("start " + ServiceName, false);
            Log.Write("Installed " + Version.Text + " for " + server + " as " + cfg.Name);
            Console.WriteLine("Beam's work agent " + Version.Text + " is installed and running. " + cfg.Name + " shows up in Beam (Settings, Work PCs) in a few seconds.");
            return 0;
        }

        public static int Remove(string[] args)
        {
            if (!IsAdmin()) throw new UnauthorizedAccessException("run it as an administrator");
            Sc("stop " + ServiceName, true);
            WaitStopped();
            Sc("delete " + ServiceName, true);
            try { if (Directory.Exists(ProgramDir)) Directory.Delete(ProgramDir, true); }
            catch { Console.WriteLine("The program folder is in use; delete " + ProgramDir + " after a restart."); }
            bool keep = Array.Exists(args, a => string.Equals(a, "--keep-settings", StringComparison.OrdinalIgnoreCase));
            if (!keep) try { Directory.Delete(Config.Dir, true); } catch { }
            Console.WriteLine("Beam's work agent is removed" + (keep ? " (its settings are kept)" : "") + ". Remove the PC in Beam too (its Device info, Sign out).");
            return 0;
        }

        static void WaitStopped()
        {
            for (int i = 0; i < 30; i++)
            {
                var p = Process.Start(new ProcessStartInfo("sc.exe", "query " + ServiceName) { UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true });
                string o = p.StandardOutput.ReadToEnd();
                p.WaitForExit();
                if (p.ExitCode != 0 || o.Contains("STOPPED")) return;
                Thread.Sleep(500);
            }
        }

        static int Sc(string args, bool quiet)
        {
            var p = Process.Start(new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, "sc.exe"), args) { UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, RedirectStandardError = true });
            string o = p.StandardOutput.ReadToEnd() + p.StandardError.ReadToEnd();
            p.WaitForExit();
            if (p.ExitCode != 0 && !quiet) throw new InvalidOperationException("sc " + args.Split(' ')[0] + " failed: " + o.Trim());
            return p.ExitCode;
        }
    }
}
