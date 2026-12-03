// Commands on a work PC (Beam's "Commands" window, the protocol of the Beam app for Windows 1.25: `command-run` /
// `command-stop`, POST /api/devices/me/commands with seq, running, out [{s, t}], end {code, ms, stopped?, cut?}). Unlike
// Beam.exe (the user's own PCs: never as administrator), the work agent runs a command as SYSTEM, or with "as": "user"
// as whoever is signed in at the screen (the user, 2026-12-03: system level for the work agent). PowerShell gets the
// command on its standard input, never its command line; Command Prompt one line. Stop ends its whole process tree (a
// job object). The log says who, which shell, as whom, how long, the exit code and how much output: never the command or
// what it printed.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net.Http;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Win32.SafeHandles;

namespace BeamWork
{
    sealed class Commands
    {
        const int MaxRunning = 4, MaxCommandChars = 8000, PostChars = 64 * 1024, SendEveryMs = 150, BeatMs = 30000;
        const long MaxOutputChars = 16L * 1024 * 1024;
        const string PsHost =
            "$ProgressPreference='SilentlyContinue';$e=New-Object System.Text.UTF8Encoding $false;[Console]::InputEncoding=$e;[Console]::OutputEncoding=$e;$OutputEncoding=$e;" +
            "$command=[ScriptBlock]::Create([Console]::In.ReadToEnd()+[Environment]::NewLine+'$global:BeamLastOk=$?');$global:LASTEXITCODE=0\n" +
            "& $command\n" +
            "if($global:BeamLastOk -eq $false){if($global:LASTEXITCODE){exit $global:LASTEXITCODE}exit 1}exit 0";

        sealed class Run
        {
            public string Id, By, Shell, As;
            public readonly object Gate = new object();
            public readonly List<KeyValuePair<string, string>> Pending = new List<KeyValuePair<string, string>>();
            public long OutChars;
            public bool Exited, Stopped, Cut;
            public int Code, Seq;
            public IntPtr Job;
            public readonly Stopwatch Clock = Stopwatch.StartNew();
            public readonly ManualResetEventSlim Wake = new ManualResetEventSlim(false);
        }

        readonly Agent agent;
        readonly Dictionary<string, Run> runs = new Dictionary<string, Run>();
        readonly HashSet<string> seen = new HashSet<string>();

        public Commands(Agent agent) { this.agent = agent; }

        public void OnEvent(string name, Dictionary<string, object> d)
        {
            string id = Json.Str(d, "id");
            if (string.IsNullOrEmpty(id) || id.Length > 64) return;
            if (name == "command-stop") { Run r; lock (runs) runs.TryGetValue(id, out r); if (r != null) Stop(r, "asked to"); return; }
            lock (runs) { if (!seen.Add(id)) return; if (seen.Count > 500) seen.Clear(); }
            string shell = Json.Str(d, "shell"), command = Json.Str(d, "command"), by = Json.Str(d, "by") ?? "a device", asWho = Json.Str(d, "as") == "user" ? "user" : "system";
            string why = null, reason = "declined";
            if (shell != "powershell" && shell != "cmd") why = "it asked for a shell this PC doesn't have";
            else if (string.IsNullOrEmpty(command) || command.Length > MaxCommandChars || command.IndexOf('\0') >= 0 || (shell == "cmd" && command.IndexOfAny(new[] { '\r', '\n' }) >= 0)) why = "the command isn't one this PC runs";
            lock (runs) if (why == null && runs.Count >= MaxRunning) { why = "this PC is already running " + MaxRunning + " commands"; reason = "busy"; }
            if (why != null) { Log.Write("Commands: refused one from " + by + ": " + why); Refuse(id, why, reason); return; }
            var run = new Run { Id = id, By = by, Shell = shell, As = asWho };
            lock (runs) runs[id] = run;
            Log.Write("Commands: " + by + " runs a " + (shell == "cmd" ? "Command Prompt" : "PowerShell") + " command as " + (asWho == "user" ? "the signed-in user" : "SYSTEM") + " (" + command.Length + " characters)");
            Task.Run(() => Start(run, command));
        }

        void Refuse(string id, string why, string reason)
        {
            var body = new Dictionary<string, object>();
            body["id"] = id; body["seq"] = 1; body["error"] = char.ToUpperInvariant(why[0]) + why.Substring(1); body["reason"] = reason;
            Task.Run(async () => { try { await agent.Api.Call(HttpMethod.Post, "/api/devices/me/commands", body, 20, CancellationToken.None).ConfigureAwait(false); } catch { } });
        }

        void Start(Run run, string command)
        {
            Task sender = Send(run);
            try
            {
                string sys = Environment.GetFolderPath(Environment.SpecialFolder.System);
                string line = run.Shell == "cmd" ? "\"" + Path.Combine(sys, "cmd.exe") + "\" /d /s /c \"" + command + "\""
                    : "\"" + Path.Combine(sys, @"WindowsPowerShell\v1.0\powershell.exe") + "\" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command \"" + PsHost.Replace("\"", "\\\"") + "\"";
                Encoding enc = run.Shell == "cmd" ? Encoding.GetEncoding((int)Native.GetOEMCP()) : new UTF8Encoding(false);
                using (var child = UserProcess.Launch(line, run.As == "user"))
                {
                    run.Job = child.Job;
                    var outT = Pump(run, child.StdOut, enc, "o");
                    var errT = Pump(run, child.StdErr, enc, "e");
                    using (var input = new StreamWriter(child.StdIn, enc)) { if (run.Shell == "powershell") input.Write(command); }
                    child.Wait();
                    Task.WaitAll(new Task[] { outT, errT }, 10000);
                    lock (run.Gate) { run.Code = child.ExitCode; run.Exited = true; }
                }
            }
            catch (Exception ex)
            {
                lock (run.Gate) { run.Pending.Add(new KeyValuePair<string, string>("e", "Couldn't start it: " + ex.Message + "\n")); run.Code = -1; run.Exited = true; }
            }
            run.Wake.Set();
            sender.Wait(70000);
            lock (runs) runs.Remove(run.Id);
            Log.Write("Commands: " + run.By + "'s command ended (exit " + run.Code + ", " + (run.Clock.ElapsedMilliseconds / 1000) + " s, " + run.OutChars + " characters" + (run.Stopped ? ", stopped" : "") + ")");
        }

        Task Pump(Run run, Stream s, Encoding enc, string which)
        {
            return Task.Run(() =>
            {
                var r = new StreamReader(s, enc);
                var buf = new char[8192];
                int n;
                try
                {
                    while ((n = r.Read(buf, 0, buf.Length)) > 0)
                    {
                        lock (run.Gate)
                        {
                            if (run.OutChars + n > MaxOutputChars) { if (!run.Cut) { run.Cut = true; run.Pending.Add(new KeyValuePair<string, string>("e", "\n(Beam: more than 16 million characters; the rest isn't shown)\n")); } continue; }
                            run.OutChars += n;
                            run.Pending.Add(new KeyValuePair<string, string>(which, new string(buf, 0, n)));
                        }
                        run.Wake.Set();
                    }
                }
                catch { }
            });
        }

        async Task Send(Run run)
        {
            bool started = false, ended = false;
            var quiet = Stopwatch.StartNew();
            while (!ended)
            {
                if (started) { if (run.Wake.Wait(SendEveryMs)) await Task.Delay(50).ConfigureAwait(false); run.Wake.Reset(); }
                var body = new Dictionary<string, object>();
                body["id"] = run.Id;
                var parts = new List<object>();
                bool exited;
                lock (run.Gate)
                {
                    int room = PostChars;
                    while (run.Pending.Count > 0 && room > 0)
                    {
                        var p = run.Pending[0];
                        string t = p.Value;
                        if (t.Length > room) { int cut = room; if (char.IsHighSurrogate(t[cut - 1])) cut--; run.Pending[0] = new KeyValuePair<string, string>(p.Key, t.Substring(cut)); t = t.Substring(0, cut); }
                        else run.Pending.RemoveAt(0);
                        room -= t.Length;
                        var o = new Dictionary<string, object>(); o["s"] = p.Key; o["t"] = t; parts.Add(o);
                    }
                    exited = run.Exited && run.Pending.Count == 0;
                }
                if (!started) { body["running"] = true; started = true; }
                if (parts.Count > 0) body["out"] = parts.ToArray();
                if (exited)
                {
                    var end = new Dictionary<string, object>();
                    end["code"] = run.Code; end["ms"] = run.Clock.ElapsedMilliseconds;
                    if (run.Stopped) end["stopped"] = true;
                    if (run.Cut) end["cut"] = true;
                    body["end"] = end;
                    ended = true;
                }
                if (parts.Count == 0 && !exited && body.Count == 1 && quiet.ElapsedMilliseconds < BeatMs) continue;
                body["seq"] = ++run.Seq;
                var answer = await Post(body).ConfigureAwait(false);
                quiet.Restart();
                if (answer == null) { if (!ended) Stop(run, "Beam no longer has it"); if (ended) break; await WaitExit(run).ConfigureAwait(false); break; }
                if (Json.Bool(answer, "stop", false) && !ended) Stop(run, "asked to");
            }
        }

        static async Task WaitExit(Run run) { for (int i = 0; i < 100 && !run.Exited; i++) await Task.Delay(100).ConfigureAwait(false); }

        async Task<Dictionary<string, object>> Post(Dictionary<string, object> body)
        {
            var deadline = DateTime.UtcNow.AddSeconds(60);
            int wait = 1000;
            for (;;)
            {
                try { return Json.ParseObjectQuiet(await agent.Api.Call(HttpMethod.Post, "/api/devices/me/commands", body, 30, CancellationToken.None).ConfigureAwait(false)) ?? new Dictionary<string, object>(); }
                catch (ApiException ex) { if (ex.Status == 404 || ex.Status == 403 || ex.Status == 400) return null; }
                catch { }
                if (DateTime.UtcNow > deadline) return null;
                await Task.Delay(wait).ConfigureAwait(false);
                wait = Math.Min(wait * 2, 8000);
            }
        }

        void Stop(Run run, string why)
        {
            lock (run.Gate) { if (run.Exited || run.Stopped) return; run.Stopped = true; }
            Log.Write("Commands: stopping " + run.By + "'s command (" + why + ")");
            if (run.Job != IntPtr.Zero) Native.TerminateJobObject(run.Job, 1);
        }

        public void StopAll(string why)
        {
            List<Run> all;
            lock (runs) all = new List<Run>(runs.Values);
            foreach (var r in all) Stop(r, why);
        }
    }

    // A program started as SYSTEM (the agent's own token) or as the user signed in at the screen, hidden, with pipes for
    // its standard input, output and error, in a job of its own (ended with it).
    sealed class UserProcess : IDisposable
    {
        public Stream StdIn, StdOut, StdErr;
        public IntPtr Job, Process;
        public int ExitCode;

        [DllImport("advapi32.dll", SetLastError = true)] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
        [DllImport("advapi32.dll", SetLastError = true)] static extern bool DuplicateTokenEx(IntPtr token, uint access, IntPtr sa, int level, int type, out IntPtr dup);
        [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();

        // Starts a program as the user at the screen, without waiting or pipes (lock). Null, or why not.
        public static string Start(string commandLine)
        {
            try { using (var p = Launch(commandLine, true, false)) { } return null; }
            catch (Exception ex) { return ex.Message; }
        }

        public static UserProcess Launch(string commandLine, bool asUser) { return Launch(commandLine, asUser, true); }

        static UserProcess Launch(string commandLine, bool asUser, bool pipes)
        {
            IntPtr token = IntPtr.Zero, primary = IntPtr.Zero, env = IntPtr.Zero;
            var up = new UserProcess();
            IntPtr inR = IntPtr.Zero, inW = IntPtr.Zero, outR = IntPtr.Zero, outW = IntPtr.Zero, errR = IntPtr.Zero, errW = IntPtr.Zero;
            try
            {
                if (asUser)
                {
                    uint session = Native.WTSGetActiveConsoleSessionId();
                    if (session == Native.NoSession || !Native.WTSQueryUserToken(session, out token)) throw new InvalidOperationException("nobody is signed in at the screen");
                }
                else if (!OpenProcessToken(GetCurrentProcess(), 0x0002 | 0x0008 | 0x0001, out token)) throw new InvalidOperationException("no token (" + Marshal.GetLastWin32Error() + ")");
                if (!DuplicateTokenEx(token, 0x02000000, IntPtr.Zero, 2, 1, out primary)) throw new InvalidOperationException("the token couldn't be used (" + Marshal.GetLastWin32Error() + ")");
                Native.CreateEnvironmentBlock(out env, primary, false);
                var si = new Native.STARTUPINFO();
                si.cb = Marshal.SizeOf(typeof(Native.STARTUPINFO));
                si.lpDesktop = asUser ? @"winsta0\default" : null;
                si.dwFlags = Native.STARTF_USESHOWWINDOW;
                si.wShowWindow = 0;
                if (pipes)
                {
                    var sa = new Native.SECURITY_ATTRIBUTES { nLength = Marshal.SizeOf(typeof(Native.SECURITY_ATTRIBUTES)), bInheritHandle = true };
                    if (!Native.CreatePipe(out inR, out inW, ref sa, 0) || !Native.CreatePipe(out outR, out outW, ref sa, 0) || !Native.CreatePipe(out errR, out errW, ref sa, 0)) throw new InvalidOperationException("no pipes");
                    Native.SetHandleInformation(inW, 1, 0);
                    Native.SetHandleInformation(outR, 1, 0);
                    Native.SetHandleInformation(errR, 1, 0);
                    si.dwFlags |= Native.STARTF_USESTDHANDLES;
                    si.hStdInput = inR; si.hStdOutput = outW; si.hStdError = errW;
                }
                Native.PROCESS_INFORMATION pi;
                uint flags = Native.CREATE_NO_WINDOW | Native.CREATE_SUSPENDED | (env != IntPtr.Zero ? Native.CREATE_UNICODE_ENVIRONMENT : 0);
                string dir = asUser ? null : Environment.GetFolderPath(Environment.SpecialFolder.System);
                if (!Native.CreateProcessAsUser(primary, null, commandLine, IntPtr.Zero, IntPtr.Zero, pipes, flags, env, dir, ref si, out pi))
                    throw new InvalidOperationException("it couldn't start (" + Marshal.GetLastWin32Error() + ")");
                up.Job = Native.KillOnCloseJob();
                if (up.Job != IntPtr.Zero) Native.AssignProcessToJobObject(up.Job, pi.hProcess);
                Native.ResumeThread(pi.hThread);
                Native.CloseHandle(pi.hThread);
                up.Process = pi.hProcess;
                if (pipes)
                {
                    up.StdIn = new FileStream(new SafeFileHandle(inW, true), FileAccess.Write, 4096); inW = IntPtr.Zero;
                    up.StdOut = new FileStream(new SafeFileHandle(outR, true), FileAccess.Read, 4096); outR = IntPtr.Zero;
                    up.StdErr = new FileStream(new SafeFileHandle(errR, true), FileAccess.Read, 4096); errR = IntPtr.Zero;
                }
                else { Native.CloseHandle(up.Job); up.Job = IntPtr.Zero; } // (a lock: it ends by itself)
                return up;
            }
            catch { up.Dispose(); throw; }
            finally
            {
                foreach (var h in new[] { inR, outW, errW, inW, outR, errR, token, primary }) if (h != IntPtr.Zero) Native.CloseHandle(h);
                if (env != IntPtr.Zero) Native.DestroyEnvironmentBlock(env);
            }
        }

        public void Wait()
        {
            Native.WaitForSingleObject(Process, 0xFFFFFFFF);
            uint code;
            ExitCode = Native.GetExitCodeProcess(Process, out code) ? (int)code : -1;
        }

        public void Dispose()
        {
            foreach (var s in new[] { StdIn, StdOut, StdErr }) if (s != null) try { s.Dispose(); } catch { }
            if (Process != IntPtr.Zero) { Native.CloseHandle(Process); Process = IntPtr.Zero; }
            if (Job != IntPtr.Zero) { Native.CloseHandle(Job); Job = IntPtr.Zero; } // (kill on close: what's left of it ends)
        }
    }
}
