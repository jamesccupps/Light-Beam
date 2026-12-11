// The work agent's connection to Beam: its sign-in (the enrollment key, once), the event stream, its status every few
// minutes, and what Beam asks of it (commands, power, its log, updates).
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Management;
using System.Net;
using System.Net.Http;
using System.Net.NetworkInformation;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Win32;

namespace BeamWork
{
    sealed class ApiException : Exception
    {
        public readonly int Status;
        public readonly string Reason;
        public ApiException(int status, string message, string reason) : base(message) { Status = status; Reason = reason; }
    }

    sealed class Api
    {
        readonly Config cfg;
        readonly HttpClient http;

        public Api(Config cfg)
        {
            this.cfg = cfg;
            ServicePointManager.SecurityProtocol |= SecurityProtocolType.Tls12;
            // (1.4.1) .NET Framework allows 2 connections per server unless told: the event stream holds one, and a request
            // made while both were busy went down the stream's own connection, behind it, and waited there for good (the
            // 1.3.4 and 1.4.0 downloads, 2026-12-04). 16, as Beam.exe.
            if (ServicePointManager.DefaultConnectionLimit < 16) ServicePointManager.DefaultConnectionLimit = 16;
            http = new HttpClient(new HttpClientHandler { UseCookies = false, AutomaticDecompression = DecompressionMethods.GZip | DecompressionMethods.Deflate });
            http.Timeout = Timeout.InfiniteTimeSpan;
        }

        // Who this is, on every request (and the relay's WebSocket).
        public List<KeyValuePair<string, string>> Headers()
        {
            var h = new List<KeyValuePair<string, string>>();
            if (!string.IsNullOrEmpty(cfg.Token)) h.Add(new KeyValuePair<string, string>("Authorization", "Bearer " + cfg.Token));
            h.Add(new KeyValuePair<string, string>("X-Beam-Device-Id", cfg.DeviceId));
            h.Add(new KeyValuePair<string, string>("X-Beam-Device", Uri.EscapeDataString(cfg.Name ?? Machine.Name)));
            h.Add(new KeyValuePair<string, string>("X-Beam-Platform", "work"));
            h.Add(new KeyValuePair<string, string>("X-Beam-App-Version", Version.Text));
            if (!string.IsNullOrEmpty(cfg.DeviceKey)) h.Add(new KeyValuePair<string, string>("X-Beam-Device-Key", cfg.DeviceKey));
            if (!string.IsNullOrEmpty(cfg.Profile)) h.Add(new KeyValuePair<string, string>("X-Beam-Profile", cfg.Profile));
            return h;
        }

        HttpRequestMessage Make(HttpMethod method, string path, object body)
        {
            var req = new HttpRequestMessage(method, cfg.Server.TrimEnd('/') + path);
            foreach (var h in Headers()) req.Headers.TryAddWithoutValidation(h.Key, h.Value);
            if (body != null) req.Content = new StringContent(body as string ?? Json.Stringify(body), Encoding.UTF8, "application/json");
            return req;
        }

        public async Task<string> Call(HttpMethod method, string path, object body, int seconds, CancellationToken ct)
        {
            using (var cts = CancellationTokenSource.CreateLinkedTokenSource(ct))
            {
                cts.CancelAfter(TimeSpan.FromSeconds(seconds));
                using (var res = await http.SendAsync(Make(method, path, body), HttpCompletionOption.ResponseContentRead, cts.Token).ConfigureAwait(false))
                {
                    string text = await res.Content.ReadAsStringAsync().ConfigureAwait(false);
                    if (!res.IsSuccessStatusCode)
                    {
                        var d = Json.ParseObjectQuiet(text);
                        throw new ApiException((int)res.StatusCode, Json.Str(d, "error") ?? res.ReasonPhrase, Json.Str(d, "reason"));
                    }
                    return text;
                }
            }
        }

        // (1.1) A body of its own (a file's stream: a work PC's files sent to a device).
        public async Task<string> Send(HttpMethod method, string path, HttpContent content, Dictionary<string, string> headers = null)
        {
            var req = Make(method, path, null);
            req.Content = content;
            if (headers != null) foreach (var h in headers) req.Headers.TryAddWithoutValidation(h.Key, h.Value); // (1.5) a piece's X-Beam-Size
            using (var res = await http.SendAsync(req, HttpCompletionOption.ResponseContentRead, CancellationToken.None).ConfigureAwait(false))
            {
                string text = await res.Content.ReadAsStringAsync().ConfigureAwait(false);
                if (!res.IsSuccessStatusCode) { var d = Json.ParseObjectQuiet(text); throw new ApiException((int)res.StatusCode, Json.Str(d, "error") ?? res.ReasonPhrase, Json.Str(d, "reason")); }
                return text;
            }
        }

        public Task<HttpResponseMessage> Open(string path, CancellationToken ct)
        {
            return http.SendAsync(Make(HttpMethod.Get, path, null), HttpCompletionOption.ResponseHeadersRead, ct);
        }

        // A file from Beam into `dest` (an update, an app). (1.4.1) Its answer starts within a minute and no piece takes
        // longer: a download that waits for good never holds up the next update check again.
        public async Task Download(string path, string dest, CancellationToken ct)
        {
            using (var cts = CancellationTokenSource.CreateLinkedTokenSource(ct))
            {
                cts.CancelAfter(TimeSpan.FromSeconds(60));
                using (var res = await Open(path, cts.Token).ConfigureAwait(false))
                using (cts.Token.Register(() => { try { res.Dispose(); } catch { } }))
                {
                    if (!res.IsSuccessStatusCode) throw new ApiException((int)res.StatusCode, res.ReasonPhrase, null);
                    using (var src = await res.Content.ReadAsStreamAsync().ConfigureAwait(false))
                    using (var file = File.Create(dest))
                    {
                        var buf = new byte[81920];
                        for (;;)
                        {
                            cts.CancelAfter(TimeSpan.FromSeconds(60));
                            int n = await src.ReadAsync(buf, 0, buf.Length, cts.Token).ConfigureAwait(false);
                            if (n <= 0) break;
                            await file.WriteAsync(buf, 0, n).ConfigureAwait(false);
                        }
                    }
                    cts.Token.ThrowIfCancellationRequested();
                }
            }
        }
    }

    sealed class Agent
    {
        public static bool Foreground; // `console`: also printed
        public static bool TestMode { get { return Environment.GetEnvironmentVariable("BEAMWORK_TEST") == "1"; } }

        public readonly Config Cfg;
        public readonly Api Api;
        public readonly Commands Commands;
        readonly CancellationTokenSource stop = new CancellationTokenSource();
        Task loop;
        string serverId;
        DateTime lastStatus = DateTime.MinValue, lastUpdateCheck = DateTime.MinValue;
        DateTime lastScreensLook = DateTime.MinValue; // (1.8.0) a sign-in or a Remote Desktop session reported at once
        string screensSeen;

        public Agent(Config cfg, bool foreground)
        {
            Foreground = foreground;
            Cfg = cfg;
            Api = new Api(cfg);
            Commands = new Commands(this);
        }

        public static int RunConsole()
        {
            var a = new Agent(Config.Load(), true);
            a.Start();
            Console.CancelKeyPress += (s, e) => { e.Cancel = true; a.Stop("Ctrl+C"); };
            try { a.loop.Wait(); } catch { }
            return 0;
        }

        public void Start()
        {
            if (string.IsNullOrEmpty(Cfg.Server) || string.IsNullOrEmpty(Cfg.DeviceId))
            {
                Log.Write("Not set up: run BeamWork.exe install --server <Beam's address> --key <enrollment key>");
                loop = Task.FromResult(0);
                return;
            }
            // (1.0.1) installed under the short NetBIOS name (cut at 15 characters): the whole one from now on (Beam renames it)
            string whole = Machine.Name;
            if (Cfg.Name == Environment.MachineName && whole.Length > Cfg.Name.Length && whole.StartsWith(Cfg.Name, StringComparison.OrdinalIgnoreCase))
            {
                Cfg.Name = whole;
                Cfg.Save();
            }
            Log.Write("Beam's work agent " + Version.Text + " starts (" + Cfg.Name + ", " + Cfg.Server + (TestMode ? ", test mode: no power actions" : "") + ")");
            loop = Task.Run(() => Run());
        }

        public void Stop(string why)
        {
            Log.Write("Stopping (" + why + ")");
            stop.Cancel();
            Commands.StopAll("the agent is stopping");
            try { if (loop != null) loop.Wait(5000); } catch { }
        }

        async Task Run()
        {
            int wait = 2000;
            while (!stop.IsCancellationRequested)
            {
                try
                {
                    if (string.IsNullOrEmpty(Cfg.Token)) await Enroll().ConfigureAwait(false);
                    await Stream().ConfigureAwait(false);
                    wait = 2000;
                }
                catch (ApiException ex)
                {
                    if (ex.Status == 401)
                    {
                        // Signed out from Beam (removed there): the key may sign it in again, if it's still good.
                        Log.Write("Beam signed this PC out (" + ex.Message + ")");
                        Cfg.Token = null;
                        Cfg.Save();
                        if (string.IsNullOrEmpty(Cfg.EnrollKey)) wait = 300000;
                    }
                    else Log.Write("Beam can't be reached: " + Describe(ex));
                }
                catch (Exception ex)
                {
                    if (stop.IsCancellationRequested) break;
                    Log.Write("Beam can't be reached: " + Describe(ex));
                }
                try { await Task.Delay(wait, stop.Token).ConfigureAwait(false); } catch { break; }
                wait = Math.Min(wait * 2, 60000);
            }
        }

        public static string Describe(Exception ex)
        {
            var api = ex as ApiException;
            if (api != null) return api.Status + " " + api.Message;
            while (ex.InnerException != null) ex = ex.InnerException;
            return ex.Message;
        }

        // The enrollment key, once: Beam gives this PC its own sign-in (a work PC's), and the key is forgotten.
        async Task Enroll()
        {
            if (string.IsNullOrEmpty(Cfg.EnrollKey)) throw new InvalidOperationException("no sign-in and no enrollment key: install again with a new key");
            var body = new Dictionary<string, object>();
            body["secret"] = Cfg.EnrollKey;
            body["client"] = "app";
            body["deviceId"] = Cfg.DeviceId;
            string text;
            try { text = await Api.Call(HttpMethod.Post, "/api/login", body, 30, stop.Token).ConfigureAwait(false); }
            catch (ApiException ex)
            {
                if (ex.Status == 403 || ex.Status == 401) { Log.Write("Beam refused the enrollment key: " + ex.Message); Cfg.EnrollKey = null; Cfg.Save(); }
                throw;
            }
            var d = Json.ParseObject(text);
            string token = Json.Str(d, "key");
            if (string.IsNullOrEmpty(token)) throw new InvalidOperationException("Beam's answer had no sign-in");
            Cfg.Token = token;
            Cfg.EnrollKey = null;
            string you = Json.Str(d, "you");
            if (!string.IsNullOrEmpty(you)) Cfg.DeviceId = you;
            Cfg.Save();
            Log.Write("Signed in to Beam as a work PC (" + Cfg.Name + ")");
        }

        // The event stream: what Beam asks of this PC. Reconnects (Run) when it drops or goes quiet.
        async Task Stream()
        {
            using (var res = await Api.Open("/api/events", stop.Token).ConfigureAwait(false))
            {
                if ((int)res.StatusCode == 401) throw new ApiException(401, "signed out", null);
                if (!res.IsSuccessStatusCode) throw new ApiException((int)res.StatusCode, res.ReasonPhrase, null);
                using (var s = await res.Content.ReadAsStreamAsync().ConfigureAwait(false))
                using (var r = new StreamReader(s, Encoding.UTF8))
                {
                    string ev = null;
                    var data = new StringBuilder();
                    var quiet = TimeSpan.FromSeconds(120);
                    using (stop.Token.Register(() => { try { s.Dispose(); } catch { } }))
                    {
                        for (;;)
                        {
                            var read = r.ReadLineAsync();
                            if (await Task.WhenAny(read, Task.Delay(quiet, stop.Token)).ConfigureAwait(false) != read) { Log.Write("The connection to Beam went quiet: reconnecting"); return; }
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
                            if (DateTime.UtcNow - lastStatus > TimeSpan.FromMinutes(5)) SendStatus();
                            else if (DateTime.UtcNow - lastScreensLook > TimeSpan.FromSeconds(30))
                            {
                                // (1.8.0, the hub alerts on anyone remoting in) who's at which screen, every 30 s: a change
                                // goes out now instead of with the next 5-minute report
                                lastScreensLook = DateTime.UtcNow;
                                string seen = Sessions.Signature(Sessions.Screens());
                                if (screensSeen != null && seen != screensSeen) { Log.Write("Screens changed: reporting now"); SendStatus(); }
                                screensSeen = seen;
                            }
                            if (DateTime.UtcNow - lastUpdateCheck > TimeSpan.FromHours(6)) CheckUpdate();
                            if (History.Due) ReportHistory(); // (hourly)
                        }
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
                    string id = Json.Str(d, "serverId");
                    if (serverId != id) Log.Write("Connected to Beam " + Json.Str(d, "version"));
                    Status.ServerVersion = Json.Str(d, "version"); // (1.4: what the status may say)
                    serverId = id;
                    lastStatus = DateTime.MinValue;
                    SendStatus();
                    CheckUpdate();
                    ReportHistory(true); // (1.2: Windows' restarts, sign-ins and crashes, for Beam and its monitor feed)
                    Apps.ReportInstalled(this); // (1.4: what Beam installed here)
                    break;
                case "collect-request": Collect.OnRequest(this, d); break; // (1.4)
                case "app-install": case "app-uninstall": Apps.OnEvent(this, ev, d); break; // (1.4)
                case "command-run": case "command-stop": Commands.OnEvent(ev, d); break;
                case "rc-request": Screen.OnRequest(this, d); break;
                case "files-request": case "files-copy": case "files-search": case "files-preview": case "files-icons": case "files-thumbs":
                case "files-put": case "files-mkdir": case "files-new": case "files-rename": case "files-delete": case "files-range": Files.OnEvent(this, ev, d); break; // (1.1; 1.5: range)
                case "rc-end": Screen.OnEnd(d); break;
                case "power": Power.OnEvent(this, d); break;
                case "log-request": SendLog(d); break;
                case "app-update": CheckUpdate(); break;
            }
        }

        void ReportHistory(bool force = false) { Task.Run(() => History.Report(this, force)); }

        // ---- status: what Beam shows about this PC (Device info), every 5 minutes and on connecting

        void SendStatus()
        {
            lastStatus = DateTime.UtcNow;
            Task.Run(async () =>
            {
                try { await Api.Call(HttpMethod.Put, "/api/devices/me/status", Status.Read(), 30, stop.Token).ConfigureAwait(false); }
                catch (Exception ex) { Log.Write("Couldn't send the status: " + Describe(ex)); }
            });
        }

        // ---- its log, when one of his devices asks (a PC's log from anywhere)

        void SendLog(Dictionary<string, object> d)
        {
            string id = Json.Str(d, "id");
            if (string.IsNullOrEmpty(id)) return;
            Task.Run(async () =>
            {
                var body = new Dictionary<string, object>();
                body["id"] = id;
                body["name"] = "agent.log";
                body["text"] = Log.Tail(512 * 1024);
                try { await Api.Call(HttpMethod.Post, "/api/devices/me/log", body, 60, stop.Token).ConfigureAwait(false); }
                catch (Exception ex) { Log.Write("Couldn't send the log: " + Describe(ex)); }
            });
        }

        // ---- updates: a newer BeamWork.exe from Beam, signed with the update key, takes this one's place

        void CheckUpdate()
        {
            lastUpdateCheck = DateTime.UtcNow;
            Task.Run(async () =>
            {
                try { await Update.Check(this, stop.Token).ConfigureAwait(false); } catch (Exception ex) { Log.Write("Update check: " + Describe(ex)); }
                TailscaleTray.Hide(); // (1.0.2) at the start, then every 6 hours: a Tailscale update puts its shortcut back
            });
        }
    }

}
