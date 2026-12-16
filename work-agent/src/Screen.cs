// Screen control of a work PC (the user, 2026-12-03: "control it when note signed in"). Beam's existing VNC relay (rc
// sessions of kind `vnc`, as for Beam for Linux: the viewer's noVNC and this agent each open
// GET /api/rc/sessions/{id}/vnc as a WebSocket, the server pipes them together). Here, for each session: the lease every
// 30 s, the WebSocket, and the helper: this same exe started as SYSTEM in the session at the screen (`helper <pipe>`),
// an RFB server (Rfb.cs) on whatever desktop has the input: the sign-in or lock screen, a UAC prompt, someone's desktop.
// Agent and helper talk over a named pipe only SYSTEM may open. Test mode: the helper runs as this account, no input.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Net.Http;
using System.Net.WebSockets;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Threading;
using System.Threading.Tasks;

namespace BeamWork
{
    static class Screen
    {
        sealed class Session { public string Id, By, EndWith; public bool Told; public Agent Owner; public int Screen = -1; public CancellationTokenSource Stop = new CancellationTokenSource(); }
        static readonly Dictionary<string, Session> sessions = new Dictionary<string, Session>();

        public static int Count { get { lock (sessions) return sessions.Count; } }

        // (Beam 1.57, the sign-in helper) every session ends now, and Beam hears why (signed-in: the PC was signed in or
        // unlocked, so its Beam app takes over).
        public static void EndAll(string reason)
        {
            List<Session> all;
            lock (sessions) all = new List<Session>(sessions.Values);
            foreach (var s in all)
            {
                if (s.EndWith != null) continue;
                s.EndWith = reason;
                var x = s;
                // Beam hears why first (cancelling the relay's WebSocket aborts it at once, and a closed relay is a reason too)
                Task.Run(async () =>
                {
                    try { await TellEnd(x.Owner, x, reason, null).ConfigureAwait(false); }
                    finally { x.Stop.Cancel(); }
                });
            }
        }

        public static void OnRequest(Agent agent, Dictionary<string, object> d)
        {
            string id = Json.Str(d, "id");
            if (id == null || id.Length != 16 || Json.Str(d, "kind") != "vnc") return;
            var s = new Session { Id = id, By = Json.Str(d, "by") ?? "another device", Owner = agent, Screen = (int)Math.Max(-1, Math.Min(65535, Json.Long(d, "screen", -1))) };
            lock (sessions) { if (sessions.ContainsKey(id)) return; sessions[id] = s; }
            Log.Write("Screen: " + s.By + " asked to control this PC" + (s.Screen >= 0 ? " (session " + s.Screen + ")" : ""));
            Task.Run(() => Run(agent, s));
        }

        public static void OnEnd(Dictionary<string, object> d)
        {
            Session s;
            lock (sessions) { if (!sessions.TryGetValue(Json.Str(d, "id") ?? "", out s)) return; }
            s.Stop.Cancel();
        }

        static async Task Run(Agent agent, Session s)
        {
            var ct = s.Stop.Token;
            Process helper = null;
            string reason = "stopped", detail = null;
            try
            {
                await agent.Api.Call(HttpMethod.Post, "/api/rc/sessions/" + s.Id + "/lease", null, 20, ct).ConfigureAwait(false);
                var lease = Task.Run(async () =>
                {
                    while (!ct.IsCancellationRequested)
                    {
                        await Task.Delay(30000, ct).ConfigureAwait(false);
                        try { await agent.Api.Call(HttpMethod.Post, "/api/rc/sessions/" + s.Id + "/lease", null, 20, ct).ConfigureAwait(false); }
                        catch (ApiException ex) { if (ex.Status == 404 || ex.Status == 410) { s.Stop.Cancel(); return; } }
                    }
                });
                string pipe = "BeamWork-" + Config.Hex(Config.RandomBytes(8));
                var server = MakePipe(pipe);
                helper = StartHelper(pipe, s.Screen);
                var accept = server.WaitForConnectionAsync(ct);
                if (await Task.WhenAny(accept, Task.Delay(15000, ct)).ConfigureAwait(false) != accept) throw new IOException("the screen helper didn't start");
                await accept.ConfigureAwait(false);
                using (server)
                using (var ws = new ClientWebSocket())
                {
                    foreach (var h in agent.Api.Headers()) ws.Options.SetRequestHeader(h.Key, h.Value);
                    var u = new Uri(agent.Cfg.Server.TrimEnd('/') + "/api/rc/sessions/" + s.Id + "/vnc");
                    await ws.ConnectAsync(new UriBuilder(u) { Scheme = u.Scheme == "https" ? "wss" : "ws" }.Uri, ct).ConfigureAwait(false);
                    Log.Write("Screen: " + s.By + " is controlling this PC");
                    var up = Task.Run(async () =>
                    {
                        var buf = new byte[65536];
                        for (;;)
                        {
                            int n = await server.ReadAsync(buf, 0, buf.Length, ct).ConfigureAwait(false);
                            if (n <= 0) break;
                            await ws.SendAsync(new ArraySegment<byte>(buf, 0, n), WebSocketMessageType.Binary, true, ct).ConfigureAwait(false);
                        }
                    });
                    var down = Task.Run(async () =>
                    {
                        var buf = new byte[65536];
                        for (;;)
                        {
                            var r = await ws.ReceiveAsync(new ArraySegment<byte>(buf), ct).ConfigureAwait(false);
                            if (r.MessageType == WebSocketMessageType.Close) break;
                            await server.WriteAsync(buf, 0, r.Count, ct).ConfigureAwait(false);
                            await server.FlushAsync(ct).ConfigureAwait(false);
                        }
                    });
                    await Task.WhenAny(up, down, Task.Delay(Timeout.Infinite, ct)).ConfigureAwait(false);
                    if (up.IsFaulted || (up.IsCompleted && !ct.IsCancellationRequested)) { reason = "stopped"; detail = "the screen helper ended"; }
                    // (1.57) a reason of its own (signed-in) reaches Beam before the relay closes: else the close is the reason
                    if (s.EndWith != null) await TellEnd(agent, s, s.EndWith, null).ConfigureAwait(false);
                    try { await ws.CloseAsync(WebSocketCloseStatus.NormalClosure, "", CancellationToken.None).ConfigureAwait(false); } catch { }
                }
            }
            catch (Exception ex)
            {
                if (!ct.IsCancellationRequested) { reason = "failed"; detail = Agent.Describe(ex); Log.Write("Screen: couldn't share the screen with " + s.By + ": " + detail); }
            }
            finally
            {
                try { if (helper != null && !helper.HasExited) helper.Kill(); } catch { }
                lock (sessions) sessions.Remove(s.Id);
                Log.Write("Screen: " + s.By + "'s session ended");
            }
            if (!ct.IsCancellationRequested || s.EndWith != null) await TellEnd(agent, s, s.EndWith ?? reason, s.EndWith != null ? null : detail).ConfigureAwait(false);
        }

        static async Task TellEnd(Agent agent, Session s, string reason, string detail)
        {
            if (s.Told) return;
            s.Told = true;
            var body = new Dictionary<string, object>();
            body["reason"] = reason;
            if (detail != null) body["detail"] = detail.Length > 160 ? detail.Substring(0, 160) : detail;
            try { await agent.Api.Call(HttpMethod.Post, "/api/rc/sessions/" + s.Id + "/end", body, 15, CancellationToken.None).ConfigureAwait(false); } catch { }
        }

        // Only SYSTEM (and this account, in test mode) may open it.
        static NamedPipeServerStream MakePipe(string name)
        {
            var sec = new PipeSecurity();
            sec.AddAccessRule(new PipeAccessRule(new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null), PipeAccessRights.FullControl, AccessControlType.Allow));
            using (var me = WindowsIdentity.GetCurrent()) sec.AddAccessRule(new PipeAccessRule(me.User, PipeAccessRights.FullControl, AccessControlType.Allow));
            return new NamedPipeServerStream(name, PipeDirection.InOut, 1, PipeTransmissionMode.Byte, PipeOptions.Asynchronous, 1 << 20, 1 << 20, sec);
        }

        // The helper: as SYSTEM in the session at the screen (the service), or a plain child (console / test mode).
        // (1.4) screen: a Remote Desktop session's (its id), or -1: the PC's own screen (the console session).
        static Process StartHelper(string pipe, int screen)
        {
            string exe = Process.GetCurrentProcess().MainModule.FileName;
            string args = "helper " + pipe;
            bool system;
            using (var me = WindowsIdentity.GetCurrent()) system = me.IsSystem;
            if (!system) return Process.Start(new ProcessStartInfo(exe, args) { UseShellExecute = false, CreateNoWindow = true });
            uint session = Native.WTSGetActiveConsoleSessionId();
            if (screen >= 0 && (uint)screen != session)
            {
                if (!Status.Active(screen)) throw new InvalidOperationException("that Remote Desktop session isn't active now (disconnected, or signed out)");
                session = (uint)screen;
            }
            if (session == Native.NoSession) throw new InvalidOperationException("there's no screen session (is the PC at a Remote Desktop session only?)");
            int pid = SessionProcess.Start(exe, "\"" + exe + "\" " + args, session);
            return Process.GetProcessById(pid);
        }
    }

    // A process as SYSTEM in another session (the service's own token, its session changed), on winsta0\default: the
    // helper itself follows the input desktop (Winlogon, the secure desktop of a UAC prompt, Default).
    static class SessionProcess
    {
        [DllImport("advapi32.dll", SetLastError = true)] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
        [DllImport("advapi32.dll", SetLastError = true)] static extern bool DuplicateTokenEx(IntPtr token, uint access, IntPtr sa, int level, int type, out IntPtr dup);
        [DllImport("advapi32.dll", SetLastError = true)] static extern bool SetTokenInformation(IntPtr token, int cls, ref uint value, int size);
        [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();

        public static int Start(string exe, string commandLine, uint session)
        {
            IntPtr token, dup;
            if (!OpenProcessToken(GetCurrentProcess(), 0x000F01FF, out token)) throw new InvalidOperationException("no token (" + Marshal.GetLastWin32Error() + ")");
            try
            {
                if (!DuplicateTokenEx(token, 0x02000000, IntPtr.Zero, 2, 1, out dup)) throw new InvalidOperationException("no token copy (" + Marshal.GetLastWin32Error() + ")");
                try
                {
                    if (!SetTokenInformation(dup, 12, ref session, 4)) throw new InvalidOperationException("the session couldn't be set (" + Marshal.GetLastWin32Error() + ")");
                    var si = new Native.STARTUPINFO { cb = Marshal.SizeOf(typeof(Native.STARTUPINFO)), lpDesktop = @"winsta0\default", dwFlags = Native.STARTF_USESHOWWINDOW, wShowWindow = 0 };
                    Native.PROCESS_INFORMATION pi;
                    if (!Native.CreateProcessAsUser(dup, exe, commandLine, IntPtr.Zero, IntPtr.Zero, false, Native.CREATE_NO_WINDOW, IntPtr.Zero, null, ref si, out pi))
                        throw new InvalidOperationException("the screen helper couldn't start (" + Marshal.GetLastWin32Error() + ")");
                    Native.CloseHandle(pi.hThread);
                    Native.CloseHandle(pi.hProcess);
                    return pi.dwProcessId;
                }
                finally { Native.CloseHandle(dup); }
            }
            finally { Native.CloseHandle(token); }
        }
    }
}
