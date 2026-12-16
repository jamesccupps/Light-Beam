// HW Blackbox on this PC's page (this app 1.27, Beam 1.35; the IDEAS row "HW Blackbox on each PC's page", picked by the
// user on 2026-11-17: "yeah integrate that into beam"). HW Blackbox (the user's hardware monitor for Windows, on GitHub
// as HW-Blackbox) serves a dashboard on 127.0.0.1 to this Windows session. With the status check
// (every 15 minutes; read again at most every 10) Beam reads three of its answers and sends a summary in its status:
// HW Blackbox's version, the Diagnose findings that aren't fine (most serious first), and the last time the PC went off
// without shutting down, with the power supply's last readings before it. Read only: Beam presses none of its buttons
// (its POSTs need a page of its own anyway). Not installed, its dashboard off, or served by another user's session (a
// 403): nothing is sent, and a summary sent before is taken back.
//   where   C:\ProgramData\HWBlackbox\config.json: dashboard.enabled, dashboard.port (9070); never a port guessed
//           without that file (another program could be there)
//   ask     /api/ping (it must say app "hw-blackbox-dashboard"), /api/diagnose, /api/overview's power_offs
//           (1.46) and its UPS (service.ups, ups_wall): where there's one, the overview again every minute (Status.cs)
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Net;
using System.Text;

namespace Beam
{
    static class HwBlackbox
    {
        const int ChecksMax = 12, TitleMax = 80, SummaryMax = 300;
        // (1.27.1) Soon: its dashboard is set up here but didn't answer (it starts with the session, as Beam does): looked
        // for again within a minute, and the status goes out as soon as it answers (a power loss's alert waits for it)
        static readonly TimeSpan Fresh = TimeSpan.FromMinutes(10), Retry = TimeSpan.FromMinutes(2), Grace = TimeSpan.FromMinutes(30), Soon = TimeSpan.FromSeconds(50);
        static readonly object gate = new object();
        static DateTime nextRead = DateTime.MinValue, lastGood = DateTime.MinValue;
        static string readFrom;
        static bool missing; // (said so in the log already)
        static Dictionary<string, object> last;

        // The summary for the status (null: no HW Blackbox here). On a worker thread: up to a few seconds.
        public static Dictionary<string, object> Read(Config cfg)
        {
            string url = BaseUrl(cfg);
            lock (gate)
            {
                if (url == readFrom && DateTime.UtcNow < nextRead) return last;
                readFrom = url;
                Dictionary<string, object> got = null;
                string why = null;
                if (url != null)
                {
                    try { got = Ask(url); }
                    catch (Exception ex) { why = ex.Message; }
                }
                if (got == null && last != null && url != null && DateTime.UtcNow - lastGood < Grace)
                {
                    // A moment without it (HW Blackbox updating, its agent starting again): what it said last stays a while.
                    if (!missing) Log.Write("HW Blackbox doesn't answer here" + (why != null ? " (" + why + ")" : "") + ": its last findings stay for now");
                    missing = true;
                    nextRead = DateTime.UtcNow + Retry;
                    return last;
                }
                if (got != null && (last == null || missing || Version(got) != Version(last))) Log.Write("HW Blackbox " + Version(got) + " runs here: its findings go with this PC's status");
                else if (got == null && last != null) Log.Write("HW Blackbox doesn't answer here any more: its findings are taken back");
                else if (got == null && why != null && !missing) Log.Write("HW Blackbox: couldn't read its dashboard (" + why + ")");
                missing = got == null && why != null;
                if (got != null) lastGood = DateTime.UtcNow;
                nextRead = DateTime.UtcNow + (got != null || url == null ? Fresh : why != null ? Retry : Soon);
                last = got;
                return got;
            }
        }

        // (1.27.1) HW Blackbox is set up here (its settings say where its dashboard is), and whether it has answered.
        public static bool Configured(Config cfg)
        {
            return BaseUrl(cfg) != null;
        }

        public static bool Answered
        {
            get { lock (gate) return last != null; }
        }

        static string Version(Dictionary<string, object> d)
        {
            return d != null ? Json.Str(d, "version") : null;
        }

        // What makes a report worth sending at once: another version, a finding that came, went or changed its level,
        // another power-off. (Their wording changes all the time, "a core flat out for 1 h 53 min": that waits for the
        // 6-hour refresh.)
        public static string Signature(Dictionary<string, object> d)
        {
            if (d == null) return "";
            var sb = new StringBuilder(Json.Str(d, "version") ?? "");
            var checks = Json.Get(d, "checks") as object[] ?? (Json.Get(d, "checks") as List<object> ?? new List<object>()).ToArray();
            foreach (var o in checks)
            {
                var c = Json.Obj(o);
                if (c != null) sb.Append('|').Append(Json.Str(c, "id")).Append(':').Append(Json.Str(c, "level"));
            }
            var p = Json.Obj(Json.Get(d, "powerOff"));
            if (p != null) sb.Append("|off:").Append(Json.Long(p, "up", 0));
            var u = Json.Obj(Json.Get(d, "ups"));
            if (u != null) sb.Append("|ups:").Append(UpsSignature(u));
            return sb.ToString();
        }

        // (1.46) What about the UPS goes out at once (the minute check, Status.cs): its state (on battery, back, not
        // answering), a warning it raises or drops, its self-test's result, the wall voltage going outside its range, and
        // on battery each 10 % of charge. Its numbers wait for the 15-minute check (UpsMoved).
        static readonly HashSet<string> UpsWarnings = new HashSet<string> { "low battery", "shutdown imminent", "runtime limit", "empty", "replace battery", "overload", "internal failure", "too hot", "communication lost" };

        public static string UpsSignature(Dictionary<string, object> u)
        {
            if (u == null) return "";
            var flags = Json.StrList(u, "flags").Where(f => UpsWarnings.Contains(f));
            var spell = Json.Obj(Json.Get(u, "wallSpell"));
            string state = Json.Str(u, "state");
            long charge = Json.Long(u, "chargePct", -1);
            return state + "|" + Json.Str(u, "test") + "|" + string.Join(",", flags) + "|" + (spell != null ? Json.Str(spell, "kind") : "")
                + "|" + (state == "on battery" && charge >= 0 ? (charge / 10).ToString(CultureInfo.InvariantCulture) : "");
        }

        // (1.46) The UPS's numbers moved enough since the last report to send them with the 15-minute check: the load by 5
        // points, the wall voltage by 3 V, the charge by 5 %, the runtime by a fifth, its runtime against its best by 3
        // points. Compared with what was sent (not in steps), so a reading going to and fro over a line sends nothing.
        public static bool UpsMoved(Dictionary<string, object> sent, Dictionary<string, object> now)
        {
            var a = Json.Obj(Json.Get(sent, "ups")); var b = Json.Obj(Json.Get(now, "ups"));
            if (a == null || b == null) return (a == null) != (b == null);
            Func<Dictionary<string, object>, string, double> n = (d, k) => Json.Double(d, k, double.NaN);
            Func<string, double, bool> moved = (k, by) =>
            {
                double x = n(a, k), y = n(b, k);
                if (double.IsNaN(x) || double.IsNaN(y)) return double.IsNaN(x) != double.IsNaN(y);
                return Math.Abs(x - y) >= by;
            };
            double ra = n(a, "runtimeMin"), rb = n(b, "runtimeMin");
            bool runtime = !double.IsNaN(ra) && !double.IsNaN(rb) ? Math.Abs(ra - rb) >= Math.Max(1, Math.Max(ra, rb) / 5) : double.IsNaN(ra) != double.IsNaN(rb);
            var ha = Json.Obj(Json.Get(a, "runtime")); var hb = Json.Obj(Json.Get(b, "runtime"));
            bool health = (ha == null) != (hb == null) || (ha != null && Math.Abs(Json.Long(ha, "pct", 0) - Json.Long(hb, "pct", 0)) >= 3);
            return moved("loadPct", 5) || moved("inputV", 3) || moved("outputV", 3) || moved("chargePct", 5) || runtime || health;
        }

        public static bool HasUps
        {
            get { lock (gate) return last != null && last.ContainsKey("ups"); }
        }

        // (1.46) The minute check where a UPS was seen: its part read again (the dashboard's overview, ~20 ms there) into
        // the summary kept here, so the next report has it. Null when the dashboard doesn't answer now (HW Blackbox
        // updating: the next full read decides), or runs another version (the next report reads it all).
        public static Dictionary<string, object> RefreshUps(Config cfg)
        {
            string url = BaseUrl(cfg);
            if (url == null) return null;
            Dictionary<string, object> overview;
            try { overview = Get(url + "/api/overview", 10000); }
            catch { return null; }
            if (overview == null) return null;
            lock (gate)
            {
                if (last == null || url != readFrom) return null;
                if (Json.Str(overview, "version") != Version(last)) { nextRead = DateTime.MinValue; return null; }
                var ups = Ups(overview);
                var copy = new Dictionary<string, object>(last);
                if (ups != null) copy["ups"] = ups; else copy.Remove("ups");
                last = copy;
                return ups;
            }
        }

        // The dashboard's address from HW Blackbox's own settings; a test instance only ever its stand-in (testHwbUrl).
        static string BaseUrl(Config cfg)
        {
            if (cfg.CustomPath) return string.IsNullOrEmpty(cfg.TestHwbUrl) ? null : cfg.TestHwbUrl.TrimEnd('/');
            try
            {
                string file = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), "HWBlackbox", "config.json");
                if (!File.Exists(file)) return null;
                var fi = new FileInfo(file);
                if (fi.Length > 1 << 20) return null;
                var d = Json.ParseObject(File.ReadAllText(file, Encoding.UTF8));
                var dash = Json.Obj(Json.Get(d, "dashboard"));
                if (dash != null && !Json.Bool(dash, "enabled", true)) return null;
                long port = dash != null ? Json.Long(dash, "port", 9070) : 9070;
                return port >= 1 && port <= 65535 ? "http://127.0.0.1:" + port : null;
            }
            catch { return null; }
        }

        static Dictionary<string, object> Ask(string url)
        {
            var ping = Get(url + "/api/ping", 3000);
            if (ping == null || Json.Str(ping, "app") != "hw-blackbox-dashboard") return null;
            string version = Clean(Json.Str(ping, "version"), 20);
            if (version == null) return null;
            var o = new Dictionary<string, object>();
            o["version"] = version;
            o["port"] = new Uri(url).Port; // (its own PC's window offers "Open HW Blackbox")
            // Diagnose (1.0.8 and later): ~1 s there, kept a minute
            var diag = Get(url + "/api/diagnose", 20000);
            if (diag != null)
            {
                var counts = new Dictionary<string, object>();
                var c = Json.Obj(Json.Get(diag, "counts"));
                if (c != null) foreach (var k in new[] { "bad", "warn", "info", "ok" }) { long n = Json.Long(c, k, -1); if (n >= 0 && n <= 1000) counts[k] = n; }
                o["counts"] = counts;
                var list = new List<object>();
                foreach (var x in AsList(Json.Get(diag, "checks")))
                {
                    var check = Json.Obj(x);
                    string level = check != null ? Json.Str(check, "level") : null;
                    if (level != "bad" && level != "warn" && level != "info") continue;
                    string title = Clean(Json.Str(check, "title"), TitleMax);
                    if (title == null) continue;
                    var one = new Dictionary<string, object>();
                    string id = Clean(Json.Str(check, "id"), 80);
                    if (id != null) one["id"] = id;
                    one["level"] = level;
                    one["title"] = title;
                    string summary = Clean(Json.Str(check, "summary"), SummaryMax);
                    if (summary != null) one["summary"] = summary;
                    list.Add(one);
                }
                string[] order = { "bad", "warn", "info" };
                o["checks"] = list.OrderBy(x => Array.IndexOf(order, Json.Str((Dictionary<string, object>)x, "level"))).Take(ChecksMax).ToArray();
                double at = Json.Double(diag, "at", 0);
                if (at > 0) o["at"] = (long)(at * 1000);
            }
            if (!o.ContainsKey("at")) o["at"] = Fmt.NowMs();
            // The newest power-off (its incident reports, oldest first)
            var overview = Get(url + "/api/overview", 10000);
            var offs = overview != null ? AsList(Json.Get(overview, "power_offs")) : new List<object>();
            var newest = offs.Count > 0 ? Json.Obj(offs[offs.Count - 1]) : null;
            long up = newest != null ? Ms(Json.Str(newest, "boot")) : 0;
            if (up > 0)
            {
                var p = new Dictionary<string, object>();
                p["up"] = up;
                long down = Ms(Json.Str(newest, "went_down"));
                if (down > 0 && down <= up) p["down"] = down;
                string why = Clean(Json.Str(newest, "why"), 200);
                if (why != null) p["why"] = why;
                var rails = Json.Obj(Json.Get(newest, "last_rails"));
                if (rails != null)
                {
                    var r = new Dictionary<string, object>();
                    foreach (var pair in new[] { new[] { "v12_v", "v12" }, new[] { "v5_v", "v5" }, new[] { "v33_v", "v33" } })
                    {
                        double v = Json.Double(rails, pair[0], -1);
                        if (v > 0 && v < 30) r[pair[1]] = Math.Round(v, 3);
                    }
                    if (r.Count > 0) p["rails"] = r;
                }
                o["powerOff"] = p;
            }
            var ups = overview != null ? Ups(overview) : null;
            if (ups != null) o["ups"] = ups;
            return o;
        }

        // (1.46, Beam 1.58) The UPS HW Blackbox reads here over USB (HW Blackbox 1.3 and later: its overview's service.ups,
        // and from 1.5 ups_wall, the wall voltage's last 24 hours), for the PC's page and the monitor feed (the user,
        // 2026-12-16: the UPS in the hub's feed, as asked). Its serial number stays here. A number outside
        // what a UPS can say is left out: the server would refuse the whole report for it.
        static Dictionary<string, object> Ups(Dictionary<string, object> overview)
        {
            var u = Json.Obj(Json.Get(Json.Obj(Json.Get(overview, "service")), "ups"));
            if (u == null) return null;
            var o = new Dictionary<string, object>();
            bool answering = Json.Bool(u, "answering", true), onBattery = Json.Bool(u, "on_battery", false);
            o["state"] = !answering ? (Json.Bool(u, "laptop", false) ? "not connected" : "not answering") : onBattery ? "on battery" : "on wall power";
            string model = Clean(((Json.Str(u, "maker") ?? "") + " " + (Json.Str(u, "model") ?? "")), 80);
            if (model != null) o["model"] = model;
            foreach (var f in new[] {
                new object[] { "inputV", "input_v", 400.0 }, new object[] { "outputV", "output_v", 400.0 }, new object[] { "batteryV", "battery_v", 100.0 },
                new object[] { "loadPct", "load_pct", 200.0 }, new object[] { "loadW", "load_w", 100000.0 }, new object[] { "chargePct", "charge_pct", 100.0 },
                new object[] { "runtimeMin", "runtime_min", 10000.0 }, new object[] { "ratedVA", "nominal_va", 100000.0 }, new object[] { "ratedW", "nominal_w", 100000.0 },
                new object[] { "nominalV", "nominal_input_v", 400.0 }, new object[] { "transferLowV", "transfer_low_v", 400.0 },
                new object[] { "transferHighV", "transfer_high_v", 400.0 }, new object[] { "batteryNominalV", "battery_nominal_v", 100.0 } })
            {
                double v = Json.Double(u, (string)f[1], double.NaN);
                if (v >= 0 && v <= (double)f[2]) o[(string)f[0]] = Math.Round(v, 1);
            }
            long since = !answering ? Ms(Json.Str(u, "lost_at")) : onBattery ? Ms(Json.Str(u, "on_battery_since")) : 0;
            if (since > 0) o["since"] = since;
            long readAt = Ms(Json.Str(u, "read_at"));
            if (readAt > 0) o["readAt"] = readAt;
            string test = Clean(Json.Str(u, "test"), 40);
            if (test != null) o["test"] = test;
            var flags = AsList(Json.Get(u, "flags")).Select(x => Clean(x as string, 40)).Where(x => x != null).Take(12).ToArray();
            if (flags.Length > 0) o["flags"] = flags;
            // "2026-11-28 11:02:03: on battery" (this PC's time)
            string ev = Json.Str(u, "last_event");
            if (ev != null && ev.Length > 21 && ev[19] == ':')
            {
                long at = Ms(ev.Substring(0, 19));
                string text = Clean(ev.Substring(20), 80);
                if (at > 0 && text != null) o["lastEvent"] = new Dictionary<string, object> { { "at", at }, { "text", text } };
            }
            // the wall voltage outside its range now: {kind low|high, since, lowest, highest}
            var spell = Json.Obj(Json.Get(u, "wall_spell"));
            string kind = spell != null ? Json.Str(spell, "kind") : null;
            long spellSince = spell != null ? Ms(Json.Str(spell, "since")) : 0;
            if ((kind == "low" || kind == "high") && spellSince > 0)
            {
                var s = new Dictionary<string, object> { { "kind", kind }, { "since", spellSince } };
                double lo = Json.Double(spell, "lowest", -1), hi = Json.Double(spell, "highest", -1);
                if (lo >= 0 && lo <= 400) s["lowestV"] = Math.Round(lo, 1);
                if (hi >= 0 && hi <= 400) s["highestV"] = Math.Round(hi, 1);
                o["wallSpell"] = s;
            }
            // its runtime at a full charge against its best day, at the load of the moment
            var rt = Json.Obj(Json.Get(u, "runtime"));
            if (rt != null)
            {
                double pct = Json.Double(rt, "pct", -1), nowMin = Json.Double(rt, "now_min", -1), bestMin = Json.Double(rt, "best_min", -1);
                long days = Json.Long(rt, "days", -1);
                string bestDay = Json.Str(rt, "best_day");
                var band = AsList(Json.Get(rt, "band_w")).Select(Num).ToList();
                if (pct >= 0 && pct <= 1000 && nowMin >= 0 && nowMin <= 10000 && bestMin >= 0 && bestMin <= 10000 && days >= 0 && days <= 10000
                    && bestDay != null && System.Text.RegularExpressions.Regex.IsMatch(bestDay, @"^\d{4}-\d{2}-\d{2}$"))
                {
                    var r = new Dictionary<string, object> { { "pct", (long)Math.Round(pct) }, { "nowMin", Math.Round(nowMin, 1) }, { "bestMin", Math.Round(bestMin, 1) }, { "bestDay", bestDay }, { "days", days } };
                    if (band.Count == 2 && band.All(x => x >= 0 && x <= 100000)) r["bandW"] = band.Select(x => Math.Round(x)).ToArray();
                    o["runtime"] = r;
                }
            }
            // the wall voltage's last 24 hours (HW Blackbox 1.5 and later)
            var w = Json.Obj(Json.Get(overview, "ups_wall"));
            if (w != null)
            {
                double median = Json.Double(w, "median", -1);
                var usual = AsList(Json.Get(w, "usual")).Select(Num).ToList();
                var low = AsList(Json.Get(w, "lowest")).Select(Num).ToList();
                var high = AsList(Json.Get(w, "highest")).Select(Num).ToList();
                var range = AsList(Json.Get(w, "range")).Select(Num).ToList();
                Func<string, long> count = k => Json.Long(w, k + "_n", AsList(Json.Get(w, k)).Count);
                long dips = count("dips"), rises = count("rises"), outside = count("outside");
                Func<double, bool> volts = x => x >= 0 && x <= 400;
                if (volts(median) && usual.Count == 2 && usual.All(volts) && low.Count == 2 && volts(low[0]) && high.Count == 2 && volts(high[0])
                    && dips >= 0 && dips <= 1000000 && rises >= 0 && rises <= 1000000 && outside >= 0 && outside <= 1000000)
                {
                    var s = new Dictionary<string, object> {
                        { "medianV", Math.Round(median, 1) }, { "usualV", usual.Select(x => Math.Round(x, 1)).ToArray() },
                        { "lowestV", Math.Round(low[0], 1) }, { "highestV", Math.Round(high[0], 1) },
                        { "dips", dips }, { "rises", rises }, { "outside", outside } };
                    long lowAt = SecondsMs(low[1]), highAt = SecondsMs(high[1]);
                    if (lowAt > 0) s["lowestAt"] = lowAt;
                    if (highAt > 0) s["highestAt"] = highAt;
                    if (range.Count == 2 && range.All(volts)) s["rangeV"] = range.Select(x => Math.Round(x, 1)).ToArray();
                    o["wall"] = s;
                }
            }
            return o;
        }

        // A JSON number (JavaScriptSerializer: int, long, decimal or double), else NaN.
        static double Num(object v)
        {
            if (!(v is int || v is long || v is decimal || v is double)) return double.NaN;
            try { return Convert.ToDouble(v, CultureInfo.InvariantCulture); }
            catch { return double.NaN; }
        }

        // Seconds since 1970 (HW Blackbox's epoch times) as ms, or 0 when it isn't a sane time.
        static long SecondsMs(double s)
        {
            if (double.IsNaN(s) || double.IsInfinity(s)) return 0;
            long ms = (long)Math.Round(s * 1000);
            return ms > 946684800000L && ms < Fmt.NowMs() + 86400000L ? ms : 0;
        }

        static List<object> AsList(object v)
        {
            var a = v as object[];
            if (a != null) return a.ToList();
            var l = v as List<object>;
            return l ?? new List<object>();
        }

        // "2026-10-23T22:24:32" (this PC's time, before 1.1.0) or with its offset: ms since 1970, or 0.
        static long Ms(string text)
        {
            DateTimeOffset t;
            if (string.IsNullOrEmpty(text) || !DateTimeOffset.TryParse(text, CultureInfo.InvariantCulture, DateTimeStyles.AssumeLocal, out t)) return 0;
            long ms = t.ToUnixTimeMilliseconds();
            return ms > 946684800000L && ms < Fmt.NowMs() + 86400000L ? ms : 0;
        }

        // One line, at most `max` characters (cut with "…").
        static string Clean(string s, int max)
        {
            if (string.IsNullOrWhiteSpace(s)) return null;
            var sb = new StringBuilder();
            foreach (char ch in s) sb.Append(char.IsControl(ch) ? ' ' : ch);
            string t = System.Text.RegularExpressions.Regex.Replace(sb.ToString(), @"\s+", " ").Trim();
            if (t.Length == 0) return null;
            return t.Length > max ? t.Substring(0, max - 1).TrimEnd() + "…" : t;
        }

        // A GET on this PC (no proxy, no redirects, 1 MB at most): its JSON object, or null.
        static Dictionary<string, object> Get(string url, int timeoutMs)
        {
            var req = (HttpWebRequest)WebRequest.Create(url);
            req.Proxy = null;
            req.AllowAutoRedirect = false;
            req.Timeout = timeoutMs;
            req.ReadWriteTimeout = timeoutMs;
            req.Accept = "application/json";
            req.UserAgent = "Beam (this PC's status)";
            try
            {
                using (var resp = (HttpWebResponse)req.GetResponse())
                using (var s = resp.GetResponseStream())
                using (var ms = new MemoryStream())
                {
                    if (resp.StatusCode != HttpStatusCode.OK) return null;
                    var buf = new byte[65536];
                    int n;
                    while ((n = s.Read(buf, 0, buf.Length)) > 0)
                    {
                        ms.Write(buf, 0, n);
                        if (ms.Length > 1 << 20) return null;
                    }
                    return Json.ParseObject(Encoding.UTF8.GetString(ms.ToArray()));
                }
            }
            catch (WebException ex)
            {
                var r = ex.Response as HttpWebResponse;
                if (r != null) { int code = (int)r.StatusCode; r.Close(); if (code == 403 || code == 404 || code == 421) return null; }
                if (ex.Status == WebExceptionStatus.ConnectFailure) return null; // (not running: its service starts it at sign-in)
                throw;
            }
        }
    }
}
