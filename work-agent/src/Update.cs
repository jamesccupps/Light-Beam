// Updates from Beam (the user: "can be updated remotely too if we want to change it or add features"): a newer
// BeamWork.exe in Beam's dist folder, signed with the same update key as Beam.exe but over "beam-work-update\n…" (one
// app's signed build can't pass for another's), downloaded, checked (size, SHA-256, signature), put in place of this one
// (a running exe can be renamed, not overwritten), and the service ends so Windows starts it again (its recovery action).
using System;
using System.Diagnostics;
using System.IO;
using System.Net.Http;
using System.Security.Cryptography;
using System.Threading;
using System.Threading.Tasks;

namespace BeamWork
{
    static class Update
    {
        static int busy;

        public static async Task Check(Agent agent, CancellationToken ct)
        {
            if (Interlocked.Exchange(ref busy, 1) == 1) return;
            try
            {
#if SIGNIN
                // (the sign-in helper, Beam 1.57) its own offer: dist's BeamSignIn.exe, signed over "beam-signin-update\n…"
                var w = Json.ParseObject(await agent.Api.Call(HttpMethod.Get, "/api/signin/update", null, 30, ct).ConfigureAwait(false));
                const string Kind = "signin", NewName = "BeamSignIn.new.exe", From = "/api/signin/download";
#else
                var all = Json.ParseObject(await agent.Api.Call(HttpMethod.Get, "/api/updates", null, 30, ct).ConfigureAwait(false));
                var w = Json.Obj(Json.Get(all, "work"));
                const string Kind = "work", NewName = "BeamWork.new.exe", From = "/download/work";
#endif
                string version = Json.Str(w, "version"), sha = Json.Str(w, "sha256"), sig = Json.Str(w, "sig");
                long size = Json.Long(w, "size", -1);
                if (version == null || !Newer(version, Version.Text)) return;
                if (Agent.Foreground) { Log.Write("Update: " + version + " is there (not installed while running in the console)"); return; }
                string exe = Process.GetCurrentProcess().MainModule.FileName;
                string tmp = Path.Combine(Config.Dir, NewName);
                Log.Write("Update: downloading " + version);
                await agent.Api.Download(From, tmp, ct).ConfigureAwait(false);
                string why = Verify(tmp, version, sha, size, sig, Kind);
                if (why != null) { Log.Write("Update: " + version + " refused: " + why); File.Delete(tmp); return; }
                string old = exe + ".old";
                if (File.Exists(old)) File.Delete(old);
                File.Move(exe, old);
                try { File.Copy(tmp, exe); }
                catch { File.Move(old, exe); throw; }
                File.Delete(tmp);
                Log.Write("Update: " + Version.Text + " -> " + version + "; restarting");
                Environment.Exit(3); // (not a clean stop: the service manager's recovery starts the new one in 5 s)
            }
            finally { Interlocked.Exchange(ref busy, 0); }
        }

        static string Verify(string file, string version, string sha, long size, string sig, string kind)
        {
            var info = new FileInfo(file);
            if (info.Length != size) return "its size isn't the one Beam said";
            string got;
            using (var s = File.OpenRead(file)) using (var h = SHA256.Create()) got = Config.Hex(h.ComputeHash(s));
            if (!string.Equals(got, sha, StringComparison.OrdinalIgnoreCase)) return "its SHA-256 isn't the one Beam said";
            if (!Beam.UpdateSignature.Required) return "this build has no update key to check it with";
            return Beam.UpdateSignature.Check(version, got, size, sig, kind);
        }

        // a.b.c(.d) newer than b?
        public static bool Newer(string a, string b)
        {
            System.Version x, y;
            return System.Version.TryParse(a, out x) && System.Version.TryParse(b, out y) && x > y;
        }
    }
}
