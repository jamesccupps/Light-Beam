// (1.41, Beam 1.53) Beam's own problems. Every Log.Error here, a UI error and a fatal one are counted by kind (where it
// was and the exception's type; numbers and long ids as N and H, so one kind stays one) and sent to the server once a
// minute when something was counted (POST /api/devices/me/problems): Device info's "Beam's own problems", `beam
// problems` and an alert for a kind new to this PC (the server's lib/problems.js). The user, 2026-12-08: "Why do I have
// to always be the one to tell you about bugs or what we should implement into this?" Left out: the network (the server
// restarting, Tailscale, a timeout), which comes with every deploy and which nothing here can fix. Nothing of a message,
// a file's contents, a key or a token is in them (Beam never logs those): an exception's own message, one line.
// A fatal error's count is kept in problems.pending beside beam.log and sent after the next start.
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Net.Sockets;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;

namespace Beam
{
    static class Problems
    {
        class Kind { public int Count; public string Sample; public long At; }

        const int MaxKinds = 50;  // in one report (the server takes 50)
        const int KindMax = 120;  // the server's own limits
        const int SampleMax = 300;
        static readonly object sync = new object();
        static Dictionary<string, Kind> pending = new Dictionary<string, Kind>();
        static readonly Regex Hex = new Regex(@"\b[0-9a-fA-F]{8,}\b", RegexOptions.Compiled);
        static readonly Regex Digits = new Regex(@"\d+", RegexOptions.Compiled);
        static readonly Regex Spaces = new Regex(@"\s+", RegexOptions.Compiled);
        static bool sending;

        public static int Pending { get { lock (sync) return pending.Count; } }

        // Log.Error's: "<context>: <exception type>", unless it's the network's.
        public static void FromError(string context, Exception ex)
        {
            try
            {
                var e = Unwrap(ex);
                if (e == null || Network(e)) return;
                Note((context ?? "?") + ": " + e.GetType().Name, e.Message);
            }
            catch { }
        }

        public static void Note(string kind, string sample)
        {
            try
            {
                kind = Normalize(kind);
                if (kind.Length == 0) return;
                lock (sync)
                {
                    Kind k;
                    if (!pending.TryGetValue(kind, out k))
                    {
                        if (pending.Count >= MaxKinds) return;
                        pending[kind] = k = new Kind();
                    }
                    k.Count++;
                    k.Sample = OneLine(sample, SampleMax);
                    k.At = NowMs();
                }
            }
            catch { }
        }

        static Exception Unwrap(Exception ex)
        {
            for (int i = 0; i < 8 && ex != null; i++)
            {
                var agg = ex as AggregateException;
                if (agg != null && agg.InnerExceptions.Count == 1) { ex = agg.InnerExceptions[0]; continue; }
                if (ex is System.Reflection.TargetInvocationException && ex.InnerException != null) { ex = ex.InnerException; continue; }
                break;
            }
            return ex;
        }

        // The server out of reach or restarting (Tailscale's 502 meanwhile), a timeout, a connection that dropped.
        public static bool Network(Exception e)
        {
            if (e is TimeoutException || e is OperationCanceledException || e is HttpRequestException || e is WebException || e is SocketException) return true;
            var api = e as ApiException;
            if (api != null) return api.Status <= 0 || api.Status == 408 || api.Status == 429 || api.Status == 502 || api.Status == 503 || api.Status == 504;
            if (e is IOException && e.InnerException is SocketException) return true;
            return false;
        }

        public static string Normalize(string kind)
        {
            string s = OneLine(kind, KindMax * 2);
            s = Digits.Replace(Hex.Replace(s, "H"), "N");
            return (s.Length > KindMax ? s.Substring(0, KindMax) : s).Trim();
        }

        static string OneLine(string s, int max)
        {
            if (string.IsNullOrEmpty(s)) return "";
            var b = new StringBuilder(Math.Min(s.Length, max + 16));
            foreach (char c in s) b.Append(char.IsControl(c) || c == '\u2028' || c == '\u2029' ? ' ' : c);
            string t = Spaces.Replace(b.ToString(), " ").Trim();
            return t.Length > max ? t.Substring(0, max) : t;
        }

        static long NowMs() { return (long)(DateTime.UtcNow - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds; }

        // What was counted goes to the server (the app's minute timer): one report at a time; kept for the next minute
        // when the server can't be reached; dropped when it refuses it (an older server, or one that never will).
        public static async void Send(App app)
        {
            var api = app.Api;
            if (sending || api == null || app.Conn != Conn.Online || !app.ServerHas("problems")) return;
            List<KeyValuePair<string, Kind>> taken;
            lock (sync)
            {
                if (pending.Count == 0) return;
                taken = pending.ToList();
                pending = new Dictionary<string, Kind>();
            }
            sending = true;
            try
            {
                var list = taken.Select(kv =>
                {
                    var x = new Dictionary<string, object>();
                    x["kind"] = kv.Key;
                    x["count"] = kv.Value.Count;
                    if (!string.IsNullOrEmpty(kv.Value.Sample)) x["sample"] = kv.Value.Sample;
                    x["at"] = kv.Value.At;
                    return (object)x;
                }).ToArray();
                var body = new Dictionary<string, object>();
                body["problems"] = list;
                await api.Call(HttpMethod.Post, "/api/devices/me/problems", body, 20, CancellationToken.None);
                Log.Write("Problems: sent " + list.Length + " kind" + (list.Length == 1 ? "" : "s") + " to the server (" + string.Join("; ", taken.Select(kv => kv.Key + " ×" + kv.Value.Count)) + ")");
            }
            catch (ApiException ex)
            {
                if (ex.Status == 400 || ex.Status == 403 || ex.Status == 404) Log.Write("Problems: the server didn't take them (" + ex.Message + ")");
                else { PutBack(taken); Log.Write("Problems: not sent (" + ex.Message + "); again in a minute"); }
            }
            catch (Exception ex)
            {
                PutBack(taken);
                Log.Write("Problems: not sent (" + Api.Describe(ex) + "); again in a minute");
            }
            finally { sending = false; }
        }

        static void PutBack(List<KeyValuePair<string, Kind>> taken)
        {
            lock (sync)
            {
                foreach (var kv in taken)
                {
                    Kind k;
                    if (pending.TryGetValue(kv.Key, out k)) { k.Count += kv.Value.Count; if (k.At < kv.Value.At) k.At = kv.Value.At; }
                    else if (pending.Count < MaxKinds) pending[kv.Key] = kv.Value;
                }
            }
        }

        // ------------------------------------------------------------------ a fatal error: kept for the next start

        static string PendingFile { get { return Log.FilePath == null ? null : Path.Combine(Path.GetDirectoryName(Log.FilePath), "problems.pending"); } }

        // From the fatal handler: what wasn't sent yet, a line each (kind, count, time, sample; tabs between).
        public static void Keep()
        {
            try
            {
                string file = PendingFile;
                if (file == null) return;
                var b = new StringBuilder();
                lock (sync)
                    foreach (var kv in pending)
                        b.Append(kv.Key.Replace('\t', ' ')).Append('\t').Append(kv.Value.Count).Append('\t').Append(kv.Value.At).Append('\t').Append((kv.Value.Sample ?? "").Replace('\t', ' ')).Append('\n');
                if (b.Length > 0) File.WriteAllText(file, b.ToString(), new UTF8Encoding(false));
            }
            catch { }
        }

        // At start: a fatal error's count, back among the pending ones.
        public static void Restore()
        {
            try
            {
                string file = PendingFile;
                if (file == null || !File.Exists(file)) return;
                string[] lines = File.ReadAllLines(file, Encoding.UTF8);
                File.Delete(file);
                lock (sync)
                    foreach (string line in lines.Take(MaxKinds))
                    {
                        string[] p = line.Split('\t');
                        int count;
                        long at;
                        if (p.Length < 4 || !int.TryParse(p[1], out count) || count < 1 || !long.TryParse(p[2], out at)) continue;
                        string kind = Normalize(p[0]);
                        if (kind.Length == 0 || pending.ContainsKey(kind)) continue;
                        pending[kind] = new Kind { Count = Math.Min(count, 1000000), At = at, Sample = OneLine(p[3], SampleMax) };
                    }
                if (lines.Length > 0) Log.Write("Problems: " + lines.Length + " kept from the last run (it ended with a fatal error) go to the server");
            }
            catch { }
        }
    }
}
