// Beam's sign-in helper (Beam 1.57). The user, 2026-12-15: "i dont want the work agent itself, just the abilitiy to sign
// on to my computers when they are locked", and, asked, after a restart too. A Windows service (LocalSystem, from boot)
// on his own PCs, next to their Beam app. It shows Beam the PC's own screen only while that is the lock screen or the
// sign-in screen (the work agent's screen code, Screen.cs and Rfb.cs, built in with SIGNIN), so he can sign in from
// afar; once the PC is signed in and unlocked it steps aside and the PC's Beam app takes over Control. It is part of the
// PC's own device in Beam (never a device of its own) and hides nothing. Its sign-in is made by the PC's Beam app and is
// good only for its own few routes, from this machine. What it does goes to %ProgramData%\BeamSignIn\logs\signin.log.
// Plan: Beam-dev\plan\signin-1215.md.
//
//   BeamSignIn.exe install --server <Beam's address> --device <the PC's device id> --token-file <file>
//                          [--user <the Windows account's SID>] [--allowed-file <file>]     (as an administrator)
//   BeamSignIn.exe uninstall
//   BeamSignIn.exe service      (Windows' service manager runs this)
//   BeamSignIn.exe console      (in the foreground, for tests: BEAMWORK_DATA, BEAMWORK_TEST=1, BEAMSIGNIN_TEST_DESKTOP)
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Linq;
using System.Net.Http;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.ServiceProcess;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

namespace BeamWork
{
    static class Version { public const string Text = "1.0.2"; }

    // (Screen.cs asks about a work PC's Remote Desktop sessions: the sign-in helper only ever shows the PC's own screen)
    static class Status { public static bool Active(int id) { return false; } }

    static class Program
    {
        static int Main(string[] args)
        {
            string mode = args.Length > 0 ? args[0].ToLowerInvariant() : "";
            try
            {
                switch (mode)
                {
                    case "install": return SignInInstall.Run(args);
                    case "uninstall": return SignInInstall.Remove();
                    case "service": ServiceBase.Run(new SignInService()); return 0;
                    case "console": return Agent.RunConsole();
                    case "helper": return args.Length > 1 ? Rfb.RunHelper(args[1]) : 2; // (the screen, started by the service)
                    case "version": Console.WriteLine(Version.Text); return 0;
                    case "screen": { string who; Console.WriteLine(Screens.Desktop(out who) + (who == null ? "" : " (" + who + ")")); return 0; } // (1.0.2) what it reads
                    default:
                        Console.WriteLine("Beam's sign-in helper " + Version.Text + "\n\n" +
                            "Lets you sign in to this PC from your other devices when it's locked or after a restart.\n" +
                            "Turn it on or off in Beam on this PC: Settings, Control and sharing, Sign in from afar.");
                        return mode.Length == 0 ? 0 : 2;
                }
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine("Beam's sign-in helper: " + ex.Message);
                Log.Error("main (" + mode + ")", ex);
                return 1;
            }
        }
    }

    sealed class SignInService : ServiceBase
    {
        Agent agent;

        public SignInService()
        {
            ServiceName = SignInInstall.ServiceName;
            CanStop = true;
            CanShutdown = true;
        }

        protected override void OnStart(string[] args)
        {
            agent = new Agent(Config.Load(), false);
            agent.Start();
        }

        protected override void OnStop() { if (agent != null) agent.Stop("the service is stopping"); }
        protected override void OnShutdown() { if (agent != null) agent.Stop("Windows is shutting down"); }
    }

    // The helper's connection to Beam (named Agent: the work agent's Screen.cs and Update.cs talk to one).
    sealed class Agent
    {
        public static bool Foreground; // `console`: also printed
        public static bool TestMode { get { return Environment.GetEnvironmentVariable("BEAMWORK_TEST") == "1"; } }

        public readonly Config Cfg;
        public readonly Api Api;
        readonly CancellationTokenSource stop = new CancellationTokenSource();
        string sentDesktop, sentUser;
        volatile bool connected; // (1.0.2) its stream is up: the watch tells Beam only then (it tried every second while Beam was down)
        DateTime lastUpdateCheck = DateTime.MinValue;

        public Agent(Config cfg, bool foreground)
        {
            Cfg = cfg;
            Api = new Api(cfg);
            Foreground = foreground;
        }

        public static int RunConsole()
        {
            var a = new Agent(Config.Load(), true);
            a.Start();
            Console.CancelKeyPress += (s, e) => { e.Cancel = true; a.Stop("Ctrl+C"); };
            a.stop.Token.WaitHandle.WaitOne();
            Thread.Sleep(500);
            return 0;
        }

        public static string Describe(Exception ex)
        {
            var api = ex as ApiException;
            if (api != null) return api.Status + " " + api.Message;
            while (ex.InnerException != null) ex = ex.InnerException;
            return ex.Message;
        }

        public void Start()
        {
            Log.Write("Beam's sign-in helper " + Version.Text + " starts (" + (Cfg.Server ?? "no server") + (TestMode ? ", test mode: no input" : "") + ")");
            Allowed.Load();
            Task.Run(() => Run());
            Task.Run(() => Watch());
            Task.Run(() => Pipe.Serve(Cfg, stop.Token));
        }

        public void Stop(string why)
        {
            if (stop.IsCancellationRequested) return;
            Log.Write("Stopping: " + why);
            Screen.EndAll("stopped");
            stop.Cancel();
        }

        // Connected to Beam whenever it can be: after a failure, again in 5 s doubling to a minute; signed out or turned
        // off (its sign-in revoked): every 10 minutes, in case it's turned on again with the same sign-in (it isn't: a new
        // one comes with a new install).
        async Task Run()
        {
            if (string.IsNullOrEmpty(Cfg.Server) || string.IsNullOrEmpty(Cfg.Token)) { Log.Write("Not set up (no server or sign-in): turn it on in Beam on this PC"); return; }
            int wait = 5;
            while (!stop.IsCancellationRequested)
            {
                try { await Stream().ConfigureAwait(false); wait = 5; }
                catch (Exception ex)
                {
                    var api = ex as ApiException;
                    if (api != null && (api.Status == 401 || api.Status == 403))
                    {
                        Log.Write("Beam refused the sign-in helper (" + Describe(ex) + "): signing in from afar is off for this PC");
                        wait = 600;
                    }
                    else if (!stop.IsCancellationRequested) Log.Write("The connection to Beam dropped: " + Describe(ex));
                }
                connected = false;
                sentDesktop = null;
                try { await Task.Delay(TimeSpan.FromSeconds(wait), stop.Token).ConfigureAwait(false); } catch { }
                wait = Math.Min(Math.Max(wait, 5) * 2, wait >= 600 ? 600 : 60);
            }
        }

        async Task Stream()
        {
            using (var res = await Api.Open("/api/signin/events", stop.Token).ConfigureAwait(false))
            {
                if (!res.IsSuccessStatusCode) throw new ApiException((int)res.StatusCode, res.ReasonPhrase, null);
                Log.Write("Connected to Beam");
                connected = true;
                using (var s = await res.Content.ReadAsStreamAsync().ConfigureAwait(false))
                using (var r = new StreamReader(s, Encoding.UTF8))
                using (stop.Token.Register(() => { try { s.Dispose(); } catch { } }))
                {
                    string ev = null;
                    var data = new StringBuilder();
                    for (;;)
                    {
                        var read = r.ReadLineAsync();
                        if (await Task.WhenAny(read, Task.Delay(TimeSpan.FromSeconds(120), stop.Token)).ConfigureAwait(false) != read) { Log.Write("The connection to Beam went quiet: reconnecting"); return; }
                        string line = read.Result;
                        if (line == null) return;
                        if (line.Length == 0)
                        {
                            if (ev != null) Dispatch(ev, data.ToString());
                            ev = null;
                            data.Clear();
                        }
                        else if (line.StartsWith("event: ", StringComparison.Ordinal)) ev = line.Substring(7);
                        else if (line.StartsWith("data: ", StringComparison.Ordinal)) data.Append(line.Substring(6));
                        if (DateTime.UtcNow - lastUpdateCheck > TimeSpan.FromHours(6)) CheckUpdate();
                    }
                }
            }
        }

        void Dispatch(string ev, string data)
        {
            Dictionary<string, object> d = null;
            try { d = Json.ParseObject(data); } catch { }
            switch (ev)
            {
                case "hello":
                    sentDesktop = null;
                    SendStatus();
                    if (Json.Obj(Json.Get(d, "update")) != null) CheckUpdate();
                    break;
                case "rc-request": OnRequest(d); break;
                case "rc-end": Screen.OnEnd(d); break;
            }
        }

        void CheckUpdate()
        {
            lastUpdateCheck = DateTime.UtcNow;
            Task.Run(async () =>
            {
                if (Screen.Count > 0) return; // (not in the middle of someone signing in)
                try { await Update.Check(this, stop.Token).ConfigureAwait(false); }
                catch (Exception ex) { Log.Write("Update check failed: " + Describe(ex)); }
            });
        }

        // A request to control the PC at its sign-in screen: only from a device on the PC's own list ("Remote control
        // devices…" in its Beam app, given here by that app), and only while the PC is at that screen.
        void OnRequest(Dictionary<string, object> d)
        {
            string id = Json.Str(d, "id"), from = Json.Str(d, "from"), by = Json.Str(d, "by") ?? "another device";
            if (id == null || Json.Str(d, "kind") != "vnc" || Json.Get(d, "signin") as bool? != true) return;
            var viewer = Json.Obj(Json.Get(d, "viewer"));
            string why = Allowed.Check(from, Json.Str(viewer, "stableId")); // (the PC's list pins each device to its machine's StableID)
            string user;
            string desktop = Screens.Desktop(out user);
            if (why == null && desktop == "default") why = "signed-in";
            if (why != null)
            {
                Log.Write("Refused " + by + "'s request to sign in to this PC: " + (why == "signed-in" ? "it's signed in and unlocked" : why));
                var body = new Dictionary<string, object>();
                body["reason"] = why == "signed-in" ? "signed-in" : "not-listed";
                Task.Run(async () => { try { await Api.Call(HttpMethod.Post, "/api/rc/sessions/" + id + "/end", body, 15, CancellationToken.None).ConfigureAwait(false); } catch { } });
                return;
            }
            Screen.OnRequest(this, d);
        }

        // What the PC's own screen shows, every second: Beam hears each change; once someone is signed in and the PC is
        // unlocked, any session ends (signed-in) and the PC's Beam app takes over.
        async Task Watch()
        {
            while (!stop.IsCancellationRequested)
            {
                try
                {
                    string user;
                    string desktop = Screens.Desktop(out user);
                    if (connected && (desktop != sentDesktop || user != sentUser)) SendStatus();
                    if (desktop == "default" && Screen.Count > 0)
                    {
                        Log.Write("Signed in: the session ends, the PC's Beam app takes over");
                        Screen.EndAll("signed-in");
                    }
                }
                catch (Exception ex) { Log.Error("watch", ex); }
                try { await Task.Delay(1000, stop.Token).ConfigureAwait(false); } catch { }
            }
        }

        int sending;
        void SendStatus()
        {
            if (Interlocked.Exchange(ref sending, 1) == 1) return;
            string user;
            string desktop = Screens.Desktop(out user);
            var body = new Dictionary<string, object>();
            body["version"] = Version.Text;
            body["desktop"] = desktop;
            if (!string.IsNullOrEmpty(user)) body["user"] = user;
            bool? unattended = Tailscale.Unattended();
            if (unattended.HasValue) body["unattended"] = unattended.Value;
            Task.Run(async () =>
            {
                try
                {
                    var res = Json.ParseObjectQuiet(await Api.Call(HttpMethod.Put, "/api/signin/status", body, 20, stop.Token).ConfigureAwait(false));
                    if (desktop != sentDesktop) Log.Write("The PC's screen: " + desktop + (string.IsNullOrEmpty(user) ? "" : " (" + user + ")"));
                    sentDesktop = desktop;
                    sentUser = user;
                    if (Json.Obj(Json.Get(res, "update")) != null) CheckUpdate();
                }
                catch (Exception ex) { if (!stop.IsCancellationRequested) Log.Write("Couldn't tell Beam the screen's state: " + Describe(ex)); }
                finally { Interlocked.Exchange(ref sending, 0); }
            });
        }
    }

    // Whether Tailscale here runs before anyone signs in (Windows: "Run unattended", tailscaled's ForceDaemon): after a
    // restart, without it, this PC reaches Beam only once someone signs in. Looked at every 10 minutes at most.
    // (1.0.1) Tailscale leaves ForceDaemon out of `debug prefs` when it's off (its JSON tag is omitempty): 1.0.0 read
    // that as "can't tell", so Settings never warned (2026-12-16). Its policy (the MSI's
    // TS_UNATTENDEDMODE=always) counts too, as for the work agent's Tray.cs.
    static class Tailscale
    {
        static bool? last;
        static string said;
        static DateTime at = DateTime.MinValue;

        public static bool? Unattended()
        {
            if (Agent.TestMode) return null;
            if (DateTime.UtcNow - at < TimeSpan.FromMinutes(10)) return last;
            at = DateTime.UtcNow;
            string why;
            last = Read(out why);
            string now = last == true ? "on" : last == false ? "off" : "unknown (" + why + ")";
            if (now != said) { said = now; Log.Write("Tailscale's Run unattended: " + now); }
            return last;
        }

        static bool? Read(out string why)
        {
            why = null;
            try
            {
                using (var k = Microsoft.Win32.Registry.LocalMachine.OpenSubKey(@"SOFTWARE\Policies\Tailscale"))
                    if (k != null && string.Equals(Convert.ToString(k.GetValue("UnattendedMode")), "always", StringComparison.OrdinalIgnoreCase)) return true;
            }
            catch { }
            try
            {
                string exe = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "Tailscale", "tailscale.exe");
                if (!File.Exists(exe)) { why = "no tailscale.exe"; return null; }
                using (var p = Process.Start(new ProcessStartInfo(exe, "debug prefs") { UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, RedirectStandardError = true }))
                {
                    var read = p.StandardOutput.ReadToEndAsync();
                    var err = p.StandardError.ReadToEndAsync();
                    if (!p.WaitForExit(5000)) { try { p.Kill(); } catch { } why = "no answer in 5 s"; return last; }
                    var d = Json.ParseObjectQuiet(read.Result);
                    // tailscaled's own settings always carry ControlURL; anything else is an error
                    if (d == null || !d.ContainsKey("ControlURL"))
                    {
                        string e = (err.Result ?? "").Trim();
                        why = e.Length == 0 ? "exit " + p.ExitCode : e.Length > 120 ? e.Substring(0, 120) : e;
                        return null;
                    }
                    return Json.Bool(d, "ForceDaemon", false);
                }
            }
            catch (Exception ex) { why = ex.GetType().Name; return last; }
        }
    }

    // The PC's own screen (the console session): winlogon (the lock screen, or the sign-in screen with nobody signed in),
    // default (someone signed in, unlocked), other (Windows doesn't say), none (no console session).
    // (1.0.2) 1.0.0 and 1.0.1 read SessionState as the lock flag (WTSActive, 0: "locked" whenever anyone was signed in)
    // and the ANSI function's names as UTF-16: so every signed-in PC was "at its sign-in screen" and Control went through
    // the helper (Desktop, 2026-12-17: the user's own Control there froze). The Unicode function, the flag at 16, as
    // the Windows app's RemoteControl.ReadLockState; `BeamSignIn.exe screen` prints what it reads.
    static class Screens
    {
        [DllImport("wtsapi32.dll", SetLastError = true, CharSet = CharSet.Unicode, EntryPoint = "WTSQuerySessionInformationW")] static extern bool WTSQuerySessionInformation(IntPtr server, uint session, int cls, out IntPtr buffer, out int bytes);
        [DllImport("wtsapi32.dll")] static extern void WTSFreeMemory(IntPtr memory);
        const int WTSUserName = 5, WTSDomainName = 7, WTSSessionInfoEx = 25;

        public static string Desktop(out string user)
        {
            user = null;
            string test = Agent.TestMode ? Environment.GetEnvironmentVariable("BEAMSIGNIN_TEST_DESKTOP") : null;
            if (!string.IsNullOrEmpty(test))
            {
                try { string v = File.ReadAllText(test).Trim(); user = v == "default" ? "TEST\\robin" : null; return v; } catch { return "other"; }
            }
            uint session = Native.WTSGetActiveConsoleSessionId();
            if (session == Native.NoSession) return "none";
            string name = Text(session, WTSUserName);
            if (string.IsNullOrEmpty(name)) return "winlogon";
            string domain = Text(session, WTSDomainName);
            user = string.IsNullOrEmpty(domain) ? name : domain + "\\" + name;
            IntPtr buf;
            int bytes;
            if (!WTSQuerySessionInformation(IntPtr.Zero, session, WTSSessionInfoEx, out buf, out bytes)) return "other";
            try
            {
                // WTSINFOEXW: Level (1), then (8-aligned: the union holds LARGE_INTEGERs) WTSINFOEX_LEVEL1_W: SessionId (8),
                // SessionState (12), SessionFlags (16: 0 locked, 1 unlocked)
                if (bytes < 20 || Marshal.ReadInt32(buf) != 1) return "other";
                int flags = Marshal.ReadInt32(buf, 16);
                return flags == 0 ? "winlogon" : flags == 1 ? "default" : "other";
            }
            finally { WTSFreeMemory(buf); }
        }

        static string Text(uint session, int cls)
        {
            IntPtr buf;
            int bytes;
            if (!WTSQuerySessionInformation(IntPtr.Zero, session, cls, out buf, out bytes)) return null;
            try { return Marshal.PtrToStringUni(buf); }
            finally { WTSFreeMemory(buf); }
        }
    }

    // The devices that may control this PC, as its Beam app keeps them ("Remote control devices…", each pinned to its
    // Tailscale machine): given by that app at install and whenever they change (Pipe), kept for when nobody is signed in.
    static class Allowed
    {
        sealed class Entry { public string Id, Node, Name; }
        static List<Entry> list;
        static readonly object Gate = new object();
        static string FilePath { get { return Path.Combine(Config.Dir, "allowed.json"); } }

        public static void Load()
        {
            try { if (File.Exists(FilePath)) Set(File.ReadAllText(FilePath, Encoding.UTF8), false); }
            catch (Exception ex) { Log.Error("the allowed devices", ex); }
        }

        // { allowed: [{ id, node?, name? }] }; false if it isn't one
        public static bool Set(string json, bool save)
        {
            var d = Json.ParseObjectQuiet(json);
            var items = Json.Get(d, "allowed") as object[];
            if (items == null) return false;
            var next = new List<Entry>();
            foreach (var o in items)
            {
                var e = Json.Obj(o);
                string id = Json.Str(e, "id");
                if (string.IsNullOrEmpty(id) || id.Length > 64) continue;
                next.Add(new Entry { Id = id, Node = Json.Str(e, "node"), Name = Json.Str(e, "name") });
            }
            lock (Gate) list = next;
            if (save)
            {
                Directory.CreateDirectory(Config.Dir);
                File.WriteAllText(FilePath, json, new UTF8Encoding(false));
                Log.Write("The devices that may sign in from afar: " + (next.Count == 0 ? "none" : string.Join(", ", next.Select(x => x.Name ?? x.Id))));
            }
            return true;
        }

        // null if `from` may; else why not
        public static string Check(string from, string node)
        {
            lock (Gate)
            {
                if (list == null) return "this PC's list of devices hasn't come from its Beam app yet";
                var e = list.FirstOrDefault(x => x.Id == from);
                if (e == null) return "that device isn't on this PC's list (its Beam app: Remote control devices…)";
                if (!string.IsNullOrEmpty(e.Node) && !string.Equals(e.Node, node, StringComparison.OrdinalIgnoreCase)) return "that device is on another Tailscale machine than the one on this PC's list";
                return null;
            }
        }
    }

    // \\.\pipe\BeamSignIn: the PC's Beam app (only the Windows account that turned the helper on, and SYSTEM) gives the
    // list of devices, one JSON line; the answer is "ok" or "no".
    static class Pipe
    {
        // (tests: a pipe of their own, so a real helper on the same PC is never in the way)
        public static string Name
        {
            get
            {
                string test = Agent.TestMode ? Environment.GetEnvironmentVariable("BEAMSIGNIN_TEST_PIPE") : null;
                return string.IsNullOrEmpty(test) ? "BeamSignIn" : test;
            }
        }

        public static async Task Serve(Config cfg, CancellationToken ct)
        {
            while (!ct.IsCancellationRequested)
            {
                try
                {
                    using (var p = Make(cfg))
                    {
                        await p.WaitForConnectionAsync(ct).ConfigureAwait(false);
                        var r = new StreamReader(p, new UTF8Encoding(false), false, 4096, true);
                        var read = r.ReadLineAsync();
                        if (await Task.WhenAny(read, Task.Delay(5000, ct)).ConfigureAwait(false) != read) continue;
                        string line = read.Result ?? "";
                        bool ok = line.Length <= 256 * 1024 && Allowed.Set(line, true);
                        byte[] answer = Encoding.UTF8.GetBytes(ok ? "ok\n" : "no\n");
                        await p.WriteAsync(answer, 0, answer.Length, ct).ConfigureAwait(false);
                        p.WaitForPipeDrain();
                    }
                }
                catch (OperationCanceledException) { return; }
                catch (Exception ex) { Log.Error("pipe", ex); }
                // (after a failure, or a client that said nothing: not in a tight loop)
                try { await Task.Delay(200, ct).ConfigureAwait(false); } catch { return; }
            }
        }

        static NamedPipeServerStream Make(Config cfg)
        {
            var sec = new PipeSecurity();
            sec.AddAccessRule(new PipeAccessRule(new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null), PipeAccessRights.FullControl, AccessControlType.Allow));
            try { if (!string.IsNullOrEmpty(cfg.User)) sec.AddAccessRule(new PipeAccessRule(new SecurityIdentifier(cfg.User), PipeAccessRights.ReadWrite, AccessControlType.Allow)); }
            catch (Exception ex) { Log.Write("The Windows account " + cfg.User + " can't be given the pipe: " + ex.Message); }
            using (var me = WindowsIdentity.GetCurrent()) sec.AddAccessRule(new PipeAccessRule(me.User, PipeAccessRights.FullControl, AccessControlType.Allow));
            return new NamedPipeServerStream(Name, PipeDirection.InOut, 1, PipeTransmissionMode.Byte, PipeOptions.Asynchronous, 64 * 1024, 64 * 1024, sec);
        }
    }

    // Installing it (the PC's Beam app runs this once as an administrator: Windows asks): BeamSignIn.exe into
    // %ProgramFiles%\BeamSignIn, its settings into %ProgramData%\BeamSignIn (only SYSTEM and administrators), the service
    // "BeamSignIn" (LocalSystem, automatic, restarted by Windows if it ends), started at once.
    static class SignInInstall
    {
        public const string ServiceName = "BeamSignIn";
        static string ProgramDir { get { return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "BeamSignIn"); } }
        static string ExePath { get { return Path.Combine(ProgramDir, "BeamSignIn.exe"); } }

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
            string server = (Arg(args, "--server") ?? "").Trim().TrimEnd('/'), device = (Arg(args, "--device") ?? "").Trim();
            string tokenFile = Arg(args, "--token-file"), user = (Arg(args, "--user") ?? "").Trim(), allowedFile = Arg(args, "--allowed-file");
            Uri u;
            if (!Uri.TryCreate(server, UriKind.Absolute, out u) || (u.Scheme != "https" && !(u.Scheme == "http" && (u.IsLoopback || u.Host.StartsWith("100.", StringComparison.Ordinal)))))
                throw new ArgumentException("--server must be Beam's https address");
            if (device.Length < 8 || device.Length > 64) throw new ArgumentException("--device must be this PC's device id in Beam");
            if (string.IsNullOrEmpty(tokenFile) || !File.Exists(tokenFile)) throw new ArgumentException("--token-file must name the file with the helper's sign-in");
            string token = File.ReadAllText(tokenFile).Trim();
            if (!token.StartsWith("bt_", StringComparison.Ordinal)) throw new ArgumentException("the token file doesn't hold a Beam sign-in");
            if (user.Length > 0) new SecurityIdentifier(user); // (a SID, or this throws)
            bool test = Agent.TestMode;
            if (!test && !IsAdmin()) throw new UnauthorizedAccessException("run it as an administrator");

            if (!test) { Sc("stop " + ServiceName, true); WaitStopped(); }
            var cfg = Config.Load();
            if (!test) Config.LockDown(Config.Dir);
            cfg.Server = server;
            cfg.DeviceId = device;
            cfg.Name = Machine.Name;
            cfg.Token = token;
            if (user.Length > 0) cfg.User = user;
            cfg.Save();
            try { File.Delete(tokenFile); } catch { }
            if (!string.IsNullOrEmpty(allowedFile) && File.Exists(allowedFile))
            {
                if (!Allowed.Set(File.ReadAllText(allowedFile, Encoding.UTF8), true)) throw new ArgumentException("--allowed-file isn't a list of devices");
                try { File.Delete(allowedFile); } catch { }
            }
            if (test) { Console.WriteLine("Set up in " + Config.Dir + " (test mode: no service)"); return 0; }

            string self = Process.GetCurrentProcess().MainModule.FileName;
            Directory.CreateDirectory(ProgramDir);
            if (!string.Equals(Path.GetFullPath(self), Path.GetFullPath(ExePath), StringComparison.OrdinalIgnoreCase)) File.Copy(self, ExePath, true);
            string bin = "\"" + ExePath + "\" service";
            if (Sc("query " + ServiceName, true) == 0) Sc("config " + ServiceName + " binPath= \"" + bin.Replace("\"", "\\\"") + "\" start= auto obj= LocalSystem", false);
            else Sc("create " + ServiceName + " binPath= \"" + bin.Replace("\"", "\\\"") + "\" start= auto obj= LocalSystem DisplayName= \"Beam sign-in helper\"", false);
            Sc("description " + ServiceName + " \"Lets you sign in to this PC from your other devices in Beam when it's locked or after a restart. Turn it off in Beam on this PC.\"", true);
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
            Log.Write("Installed " + Version.Text + " for " + server);
            Console.WriteLine("Beam's sign-in helper " + Version.Text + " is installed and running.");
            return 0;
        }

        public static int Remove()
        {
            if (!Agent.TestMode && !IsAdmin()) throw new UnauthorizedAccessException("run it as an administrator");
            if (!Agent.TestMode)
            {
                Sc("stop " + ServiceName, true);
                WaitStopped();
                Sc("delete " + ServiceName, true);
                try { if (Directory.Exists(ProgramDir)) Directory.Delete(ProgramDir, true); }
                catch { Console.WriteLine("The program folder is in use; delete " + ProgramDir + " after a restart."); }
            }
            try { Directory.Delete(Config.Dir, true); } catch { }
            Console.WriteLine("Beam's sign-in helper is removed.");
            return 0;
        }

        static void WaitStopped()
        {
            for (int i = 0; i < 30; i++)
            {
                var p = Process.Start(new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, "sc.exe"), "query " + ServiceName) { UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true });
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
