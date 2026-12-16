// Sign in from afar (Windows 1.45, Beam 1.57; plan Beam-dev\plan\signin-1215.md). The user, 2026-12-15: "i dont want the
// work agent itself, just the abilitiy to sign on to my computers when they are locked" (and after a restart). Beam's
// sign-in helper (BeamSignIn.exe, built from signin\) is a Windows service that shows this PC's lock or sign-in screen
// to the devices that may control it, through Beam, until someone is signed in. This app turns it on and off (Settings,
// This PC: Windows asks for administrator rights) and gives it the devices that may control this PC as they change
// (\\.\pipe\BeamSignIn, which only this Windows account and SYSTEM may open).
// - On: the server makes the helper's sign-in for this app's own device (POST /api/devices/me/signin); the helper comes
//   from the server (GET /api/devices/me/signin/helper), checked with the update key ("beam-signin-update"); its setup
//   runs elevated with the sign-in and the list in files only this account can read, which the setup deletes. Anything
//   that fails takes the sign-in back (DELETE).
// - Off: the helper's own uninstall (elevated), then DELETE.
// Tests (BEAMWORK_TEST=1 in the app's environment, a --config instance): no Windows prompt, no service: the helper's
// test mode (BEAMWORK_DATA, BEAMSIGNIN_TEST_PIPE).
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Linq;
using System.Net.Http;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Win32;

namespace Beam
{
    static class SignInHelper
    {
        static bool Test { get { return Environment.GetEnvironmentVariable("BEAMWORK_TEST") == "1"; } }
        static string ProgramExe { get { return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "BeamSignIn", "BeamSignIn.exe"); } }
        static string PipeName
        {
            get { string t = Test ? Environment.GetEnvironmentVariable("BEAMSIGNIN_TEST_PIPE") : null; return string.IsNullOrEmpty(t) ? "BeamSignIn" : t; }
        }

        public static bool Installed
        {
            get
            {
                if (Test)
                {
                    string d = Environment.GetEnvironmentVariable("BEAMWORK_DATA");
                    return !string.IsNullOrEmpty(d) && File.Exists(Path.Combine(d, "config.json"));
                }
                try { using (var k = Registry.LocalMachine.OpenSubKey(@"SYSTEM\CurrentControlSet\Services\BeamSignIn")) return k != null; }
                catch { return false; }
            }
        }

        public static Dictionary<string, object> StatusObject(App app)
        {
            var d = new Dictionary<string, object>();
            d["installed"] = Installed;
            d["busy"] = busy == 1;
            return d;
        }

        static int busy;

        // action: "on" or "off"; done(null) or done(why not), on the UI thread
        public static void Run(App app, string action, Action<string> done)
        {
            if (Interlocked.Exchange(ref busy, 1) == 1) { done("it's being set up already"); return; }
            bool off = action == "off";
            Log.Write("Sign in from afar: " + (off ? "turning it off" : "turning it on") + (Test ? " (test)" : " (Windows asks for administrator rights)"));
            Task.Run(async () =>
            {
                string err;
                try { err = off ? await Off(app).ConfigureAwait(false) : await On(app).ConfigureAwait(false); }
                catch (Exception ex) { err = Api.Describe(ex); }
                Interlocked.Exchange(ref busy, 0);
                Log.Write("Sign in from afar: " + (err == null ? (off ? "turned off" : "turned on") : "not done (" + err + ")"));
                app.Post(() => done(err));
            });
        }

        static string WorkDir(App app)
        {
            return app.Cfg.CustomPath ? Path.Combine(app.Cfg.Dir, "signin")
                : Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Beam", "signin");
        }

        static async Task<string> On(App app)
        {
            if (!app.Cfg.AllowRemoteControl) return "turn on Allow remote control first";
            if (app.Api == null) return "this app isn't connected to Beam";
            if (app.Cfg.CustomPath && !Test) return "a test instance sets it up only in test mode";
            string dir = WorkDir(app);
            Directory.CreateDirectory(dir);
            string exe = Path.Combine(dir, "BeamSignIn.exe"), tokenFile = Path.Combine(dir, "token.txt"), allowedFile = Path.Combine(dir, "allowed.json");
            var made = Json.Obj(await app.Api.Call(HttpMethod.Post, "/api/devices/me/signin", new Dictionary<string, object>(), 30, CancellationToken.None).ConfigureAwait(false));
            string token = Json.Str(made, "token");
            if (string.IsNullOrEmpty(token)) return "Beam didn't make the helper's sign-in";
            string why = null;
            try
            {
                why = await Download(app, exe).ConfigureAwait(false);
                if (why == null)
                {
                    File.WriteAllText(tokenFile, token, new UTF8Encoding(false));
                    File.WriteAllText(allowedFile, AllowedJson(app), new UTF8Encoding(false));
                    string sid;
                    using (var me = WindowsIdentity.GetCurrent()) sid = me.User.Value;
                    why = RunHelper(exe, "install --server \"" + app.Cfg.Server.TrimEnd('/') + "\" --device " + app.Cfg.DeviceId +
                        " --token-file \"" + tokenFile + "\" --user " + sid + " --allowed-file \"" + allowedFile + "\"");
                }
            }
            catch (Exception ex) { why = Api.Describe(ex); }
            foreach (var f in new[] { tokenFile, allowedFile }) try { File.Delete(f); } catch { }
            if (why != null)
            {
                try { await app.Api.Call(HttpMethod.Delete, "/api/devices/me/signin", null, 15, CancellationToken.None).ConfigureAwait(false); } catch { }
            }
            return why;
        }

        static async Task<string> Off(App app)
        {
            string why = null;
            if (Installed)
            {
                string exe = Test ? Path.Combine(WorkDir(app), "BeamSignIn.exe") : ProgramExe;
                why = File.Exists(exe) ? RunHelper(exe, "uninstall") : "the helper's program is missing: " + exe;
            }
            if (why == null)
            {
                try { await app.Api.Call(HttpMethod.Delete, "/api/devices/me/signin", null, 15, CancellationToken.None).ConfigureAwait(false); }
                catch (Exception ex) { Log.Write("Sign in from afar: Beam didn't take the helper's sign-in back: " + Api.Describe(ex)); }
            }
            return why;
        }

        // dist's helper, checked as this app's own updates are (size, SHA-256, signature with the update key)
        static async Task<string> Download(App app, string dest)
        {
            using (var req = app.Api.Request(HttpMethod.Get, "/api/devices/me/signin/helper"))
            using (var resp = await app.Api.Send(req, 120, CancellationToken.None, HttpCompletionOption.ResponseHeadersRead).ConfigureAwait(false))
            {
                if (!resp.IsSuccessStatusCode) throw await Api.ErrorFrom(resp).ConfigureAwait(false);
                string version = Header(resp, "X-Beam-Version"), sha = Header(resp, "X-Beam-Sha256"), sig = Header(resp, "X-Beam-Sig");
                if (version == null || sha == null || sig == null) return "Beam didn't say which helper it is";
                string tmp = dest + ".tmp";
                using (var src = await resp.Content.ReadAsStreamAsync().ConfigureAwait(false))
                using (var file = File.Create(tmp)) await src.CopyToAsync(file).ConfigureAwait(false);
                long size = new FileInfo(tmp).Length;
                string got;
                using (var s = File.OpenRead(tmp)) using (var h = SHA256.Create()) got = BitConverter.ToString(h.ComputeHash(s)).Replace("-", "").ToLowerInvariant();
                string refused = !string.Equals(got, sha, StringComparison.OrdinalIgnoreCase) ? "its SHA-256 isn't the one Beam said"
                    : !UpdateSignature.Required ? "this Beam app has no update key to check it with"
                    : UpdateSignature.Check(version, got, size, sig, "signin");
                if (refused != null) { try { File.Delete(tmp); } catch { } return "the helper from Beam was refused: " + refused; }
                if (File.Exists(dest)) File.Delete(dest);
                File.Move(tmp, dest);
                Log.Write("Sign in from afar: the helper " + version + " came from Beam, checked");
                return null;
            }
        }

        static string Header(HttpResponseMessage resp, string name)
        {
            IEnumerable<string> v;
            return resp.Headers.TryGetValues(name, out v) ? v.FirstOrDefault() : null;
        }

        // The helper's setup or removal, elevated (Windows asks), at most two minutes; its exit code says how it went.
        static string RunHelper(string exe, string args)
        {
            var psi = new ProcessStartInfo(exe, args);
            if (Test) { psi.UseShellExecute = false; psi.CreateNoWindow = true; }
            else { psi.UseShellExecute = true; psi.Verb = "runas"; psi.WindowStyle = ProcessWindowStyle.Hidden; }
            try
            {
                using (var p = Process.Start(psi))
                {
                    if (p == null || !p.WaitForExit(120000)) return "Windows didn't finish in time";
                    return p.ExitCode == 0 ? null : "the helper's " + args.Split(' ')[0] + " failed (" + p.ExitCode + "): its log is in " +
                        Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), "BeamSignIn", "logs");
                }
            }
            catch (Win32Exception ex) { return ex.NativeErrorCode == 1223 ? "cancelled at Windows' prompt" : ex.Message; }
        }

        // The devices that may control this PC, each pinned to its Tailscale machine (StableID), as the helper checks them.
        static string AllowedJson(App app)
        {
            var list = (app.Cfg.AllowRemoteControl ? app.Cfg.RemoteControlDevices : new List<RcAllowed>()).Select(a =>
            {
                var d = new Dictionary<string, object>();
                d["id"] = a.Id;
                if (!string.IsNullOrEmpty(a.Node)) d["node"] = a.Node;
                if (!string.IsNullOrEmpty(a.Name)) d["name"] = a.Name;
                return (object)d;
            }).ToList();
            var all = new Dictionary<string, object>();
            all["allowed"] = list;
            return Json.Stringify(all);
        }

        // The list changed (or the app started): the helper hears it, if it's there. Never on the UI thread.
        static int sending;
        public static void SendAllowed(App app, string why)
        {
            if (!Installed) return;
            string json = AllowedJson(app);
            if (Interlocked.Exchange(ref sending, 1) == 1) { pending = json; return; }
            Task.Run(() =>
            {
                try
                {
                    for (string next = json; next != null; next = Interlocked.Exchange<string>(ref pending, null))
                    {
                        using (var c = new NamedPipeClientStream(".", PipeName, PipeDirection.InOut))
                        {
                            c.Connect(3000);
                            byte[] b = Encoding.UTF8.GetBytes(next + "\n");
                            c.Write(b, 0, b.Length);
                            c.Flush();
                            var r = new StreamReader(c, new UTF8Encoding(false));
                            string answer = r.ReadLine();
                            Log.Write("Sign in from afar: the helper " + (answer == "ok" ? "has" : "didn't take") + " the devices that may control this PC (" + why + ")");
                        }
                    }
                }
                catch (Exception ex) { Log.Write("Sign in from afar: the helper couldn't be given the devices (" + why + "): " + ex.Message); }
                finally { Interlocked.Exchange(ref sending, 0); }
            });
        }
        static string pending;
    }
}
