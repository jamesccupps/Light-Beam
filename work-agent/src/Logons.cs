// (1.7.0, Beam 1.55) Windows' sign-ins for the building hub (its chat, 2026-12-11, the user: "All six"): what the hub's
// own probe reads on its server, from the Security log (administrators only: the agent, never the Windows app).
// Events 4624 (signed in), 4625 (failed), 4740 (locked out), 4720 (account made), 4728/4732/4756 (added to a group),
// 1102 (the log cleared). Read from where the last read stopped (the record id kept in logons.json), 30k events a read;
// the first one goes 14 days back. Grouped per hour on the PC, reported as a rolling window, because Beam keeps only a
// PC's latest report (a "since the last report" list would be lost whenever the hub missed one): the last 24 hours,
// or 14 days (`first`) for the first day, so the hub can learn what's usual.
//   health.logons { since, until (ISO UTC), first, ok: [{ user, type, ip, workstation, via, process, n, first, last }],
//                   failed: [... + status, subStatus], other: [{ id, at, user, member?, member_sid?, by? }], more? }
// Left out as the hub's probe does: logon type 5 (services), machine accounts (…$), SYSTEM, LOCAL SERVICE, NETWORK SERVICE,
// ANONYMOUS LOGON, DWM-*, UMFD-*, and the NT SERVICE, NT VIRTUAL MACHINE, IIS APPPOOL, Font Driver Host and Window
// Manager domains. 200 groups a list at most (the newest), `more` says how many were cut.
using System;
using System.Collections.Generic;
using System.Diagnostics.Eventing.Reader;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;

namespace BeamWork
{
    static class Logons
    {
        static readonly object gate = new object();
        const long Hour = 3600000, Day = 24 * Hour, FirstWindow = 14 * Day;
        const int ReadMax = 30000, ListMax = 200, GroupsKept = 3000;
        static readonly HashSet<string> said = new HashSet<string>();

        sealed class Ev { public int Id; public long At, Record; public string[] V; }
        sealed class Group { public string Kind; public Dictionary<string, object> Fields; public Dictionary<long, long[]> Buckets = new Dictionary<long, long[]>(); public long[] Older; }
        sealed class LState
        {
            public long Cursor, FirstAt;
            public Dictionary<string, Group> Groups = new Dictionary<string, Group>(StringComparer.OrdinalIgnoreCase);
            public List<Dictionary<string, object>> Other = new List<Dictionary<string, object>>();
        }

        // The values read from each event, by name (EvtRender's property paths); 1102's subject is in UserData (from its XML).
        static readonly string[] Names = { "TargetUserName", "TargetDomainName", "LogonType", "IpAddress", "WorkstationName", "LogonProcessName", "ProcessName",
            "Status", "SubStatus", "MemberName", "MemberSid", "SubjectUserName", "SubjectDomainName" };
        const int TUser = 0, TDomain = 1, LType = 2, Ip = 3, Ws = 4, Via = 5, Proc = 6, Status = 7, SubStatus = 8, Member = 9, MemberSid = 10, SUser = 11, SDomain = 12;

        static long NowMs() { return (long)(DateTime.UtcNow - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds; }
        static string Iso(long ms) { return new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc).AddMilliseconds(ms).ToString("yyyy-MM-dd'T'HH:mm:ss'Z'", CultureInfo.InvariantCulture); }
        static string FilePath { get { return Path.Combine(Config.Dir, "logons.json"); } }

        public static Dictionary<string, object> Read(bool save)
        {
            lock (gate)
            {
                string test = Agent.TestMode ? Environment.GetEnvironmentVariable("BEAMWORK_TEST_LOGONS") : null;
                string log = Agent.TestMode && !string.IsNullOrEmpty(Environment.GetEnvironmentVariable("BEAMWORK_TEST_LOGONS_LOG")) ? Environment.GetEnvironmentVariable("BEAMWORK_TEST_LOGONS_LOG") : "Security";
                if (string.IsNullOrEmpty(test) && log == "Security" && !Administrator()) return null; // (the Windows app: the Security log isn't for it)
                var st = Load();
                long t = NowMs();
                if (st.FirstAt == 0) st.FirstAt = t;
                var evs = string.IsNullOrEmpty(test) ? FromLog(log, st) : FromFile(test, st);
                foreach (var e in evs) Add(st, e);
                bool first = t - st.FirstAt < Day;
                Prune(st, t, first);
                if (save) Save(st);
                return Report(st, t, first);
            }
        }

        static bool Administrator()
        {
            try { using (var id = WindowsIdentity.GetCurrent()) return id.IsSystem || new WindowsPrincipal(id).IsInRole(WindowsBuiltInRole.Administrator); }
            catch { return false; }
        }

        // ---- reading

        static List<Ev> FromLog(string log, LState st)
        {
            var list = new List<Ev>();
            string ids = "(EventID=4624 or EventID=4625 or EventID=4740 or EventID=4720 or EventID=4728 or EventID=4732 or EventID=4756 or EventID=1102)";
            string when = st.Cursor > 0 ? " and EventRecordID &gt; " + st.Cursor.ToString(CultureInfo.InvariantCulture) : " and TimeCreated[timediff(@SystemTime) &lt;= " + FirstWindow.ToString(CultureInfo.InvariantCulture) + "]";
            Func<string, string> suppress = x => "<Suppress Path=\"" + log + "\">*[System[EventID=4624] and EventData[Data[@Name='" + x + "]]</Suppress>";
            string xml = "<QueryList><Query Id=\"0\" Path=\"" + log + "\"><Select Path=\"" + log + "\">*[System[" + ids + when + "]]</Select>"
                + suppress("LogonType']='5'") + suppress("TargetUserSid']='S-1-5-18'") + suppress("TargetUserSid']='S-1-5-19'") + suppress("TargetUserSid']='S-1-5-20'")
                + "</Query></QueryList>";
            var selector = new EventLogPropertySelector(Names.Select(n => "Event/EventData/Data[@Name='" + n + "']"));
            using (var reader = new EventLogReader(new EventLogQuery(log, PathType.LogName, xml)))
            {
                for (EventRecord r = reader.ReadEvent(); r != null; r = reader.ReadEvent())
                    using (r)
                    {
                        var e = new Ev { Id = r.Id, Record = r.RecordId ?? 0, At = r.TimeCreated.HasValue ? (long)(r.TimeCreated.Value.ToUniversalTime() - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds : NowMs() };
                        IList<object> v = null;
                        try { v = ((EventLogRecord)r).GetPropertyValues(selector); } catch { }
                        // (1.7.1) one value that won't read is left empty: never the whole read
                        e.V = Names.Select((n, i) => { try { return Str(v != null && i < v.Count ? v[i] : null, i); } catch { return ""; } }).ToArray();
                        if (e.Id == 1102)
                            try
                            {
                                string x = r.ToXml();
                                e.V[SUser] = Match(x, "SubjectUserName");
                                e.V[SDomain] = Match(x, "SubjectDomainName");
                            }
                            catch { }
                        list.Add(e);
                        if (e.Record > st.Cursor) st.Cursor = e.Record;
                        if (list.Count >= ReadMax) break;
                    }
            }
            // (the log cleared and numbered from 1 again: read from its start next time)
            if (list.Count == 0 && st.Cursor > 0)
                try
                {
                    using (var back = new EventLogReader(new EventLogQuery(log, PathType.LogName) { ReverseDirection = true }))
                    using (var newest = back.ReadEvent())
                        if (newest != null && (newest.RecordId ?? 0) < st.Cursor) { Log.Write("Sign-ins: the " + log + " log starts again from record " + newest.RecordId + ": reading it from its start"); st.Cursor = 0; }
                }
                catch { }
            return list;
        }

        static string Match(string xml, string element)
        {
            var m = Regex.Match(xml, "<" + element + ">([^<]*)</" + element + ">");
            return m.Success ? m.Groups[1].Value : "";
        }

        static string Str(object v, int index)
        {
            if (v == null) return "";
            var sid = v as SecurityIdentifier;
            if (sid != null) return sid.Value;
            // (1.7.1) an NTSTATUS such as 0xC000006D: Windows gives it as Int32 on some PCs (negative: Convert.ToUInt32
            // threw, and the whole read with it, on three of the four work PCs), UInt32 on others; JSON as a long
            if (index == Status || index == SubStatus)
            {
                if (v is int) return "0x" + unchecked((uint)(int)v).ToString("x8", CultureInfo.InvariantCulture);
                if (v is uint) return "0x" + ((uint)v).ToString("x8", CultureInfo.InvariantCulture);
                if (v is long) return "0x" + unchecked((uint)(long)v).ToString("x8", CultureInfo.InvariantCulture);
            }
            string s = (Convert.ToString(v, CultureInfo.InvariantCulture) ?? "").Trim();
            return s == "-" ? "" : s;
        }

        // (tests) the events from a JSON file: [{ id, at (ms), data: { TargetUserName, … } }]; each one's record is its place
        // in the file (1, 2, …), so a second read takes only what was added after.
        static List<Ev> FromFile(string file, LState st)
        {
            var list = new List<Ev>();
            var all = Json.Parse(File.ReadAllText(file, Encoding.UTF8)) as object[] ?? new object[0];
            for (int i = (int)st.Cursor; i < all.Length && list.Count < ReadMax; i++)
            {
                var o = Json.Obj(all[i]);
                var data = Json.Obj(Json.Get(o, "data")) ?? new Dictionary<string, object>();
                list.Add(new Ev { Id = (int)Json.Long(o, "id", 0), At = Json.Long(o, "at", NowMs()), Record = i + 1, V = Names.Select((n, k) => Str(Json.Get(data, n), k)).ToArray() });
                st.Cursor = i + 1;
            }
            return list;
        }

        // ---- grouping

        static readonly HashSet<string> SkipUsers = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { "SYSTEM", "LOCAL SERVICE", "NETWORK SERVICE", "ANONYMOUS LOGON" };
        static readonly HashSet<string> SkipDomains = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { "NT SERVICE", "NT VIRTUAL MACHINE", "IIS APPPOOL", "Font Driver Host", "Window Manager" };

        static string Who(string domain, string name) { return domain.Length > 0 ? domain + "\\" + name : name; }

        static void Add(LState st, Ev e)
        {
            var v = e.V;
            if (e.Id == 4624 || e.Id == 4625)
            {
                string name = v[TUser], domain = v[TDomain];
                if (v[LType] == "5" || name.EndsWith("$", StringComparison.Ordinal) || SkipUsers.Contains(name) || SkipDomains.Contains(domain)
                    || name.StartsWith("DWM-", StringComparison.OrdinalIgnoreCase) || name.StartsWith("UMFD-", StringComparison.OrdinalIgnoreCase)) return;
                var f = new Dictionary<string, object>();
                f["user"] = Who(domain, name);
                f["type"] = v[LType];
                f["ip"] = v[Ip];
                f["workstation"] = v[Ws];
                f["via"] = v[Via];
                string proc = v[Proc];
                try { proc = proc.Length > 0 ? Path.GetFileName(proc) : ""; } catch { }
                f["process"] = proc;
                string kind = e.Id == 4624 ? "ok" : "failed";
                if (kind == "failed") { f["status"] = v[Status]; f["subStatus"] = v[SubStatus]; }
                string key = kind + "|" + string.Join("|", f.Values.Select(x => (string)x));
                Group g;
                if (!st.Groups.TryGetValue(key, out g)) st.Groups[key] = g = new Group { Kind = kind, Fields = f };
                long hour = e.At - e.At % Hour;
                long[] b;
                if (!g.Buckets.TryGetValue(hour, out b)) g.Buckets[hour] = b = new long[] { 0, e.At, e.At };
                b[0]++;
                b[1] = Math.Min(b[1], e.At);
                b[2] = Math.Max(b[2], e.At);
                return;
            }
            var o = new Dictionary<string, object>();
            o["id"] = e.Id;
            o["at"] = e.At;
            o["user"] = e.Id == 1102 ? "" : Who(v[TDomain], v[TUser]);
            if (e.Id == 4728 || e.Id == 4732 || e.Id == 4756)
            {
                if (v[Member].Length > 0) o["member"] = v[Member];
                if (v[MemberSid].Length > 0) o["member_sid"] = v[MemberSid];
            }
            string by = Who(v[SDomain], v[SUser]);
            if (by.Length > 0) o["by"] = by;
            st.Other.Add(o);
        }

        // Hours that left the window: into the group's `older` total while the 14-day first window lasts, else gone.
        static void Prune(LState st, long t, bool first)
        {
            long dayAgo = t - Day;
            foreach (var g in st.Groups.Values)
            {
                foreach (var hour in g.Buckets.Keys.Where(h => h + Hour <= dayAgo).ToList())
                {
                    var b = g.Buckets[hour];
                    if (first) g.Older = g.Older == null ? (long[])b.Clone() : new[] { g.Older[0] + b[0], Math.Min(g.Older[1], b[1]), Math.Max(g.Older[2], b[2]) };
                    g.Buckets.Remove(hour);
                }
                if (!first) g.Older = null;
            }
            foreach (var key in st.Groups.Where(kv => kv.Value.Buckets.Count == 0 && kv.Value.Older == null).Select(kv => kv.Key).ToList()) st.Groups.Remove(key);
            if (st.Groups.Count > GroupsKept)
                foreach (var key in st.Groups.OrderBy(kv => Last(kv.Value)).Take(st.Groups.Count - GroupsKept).Select(kv => kv.Key).ToList()) st.Groups.Remove(key);
            long since = first ? t - FirstWindow : dayAgo;
            st.Other = st.Other.Where(o => (long)o["at"] >= since).OrderByDescending(o => (long)o["at"]).Take(500).ToList();
        }

        static long Last(Group g) { return Math.Max(g.Buckets.Count > 0 ? g.Buckets.Values.Max(b => b[2]) : 0, g.Older != null ? g.Older[2] : 0); }

        static Dictionary<string, object> Report(LState st, long t, bool first)
        {
            var d = new Dictionary<string, object>();
            d["since"] = Iso(first ? Math.Max(t - FirstWindow, 0) : t - Day);
            d["until"] = Iso(t);
            d["first"] = first;
            var more = new Dictionary<string, object>();
            foreach (var kind in new[] { "ok", "failed" })
            {
                var groups = st.Groups.Values.Where(g => g.Kind == kind).Select(g =>
                {
                    var parts = g.Buckets.Values.ToList();
                    if (g.Older != null) parts.Add(g.Older);
                    var x = new Dictionary<string, object>(g.Fields);
                    x["n"] = parts.Sum(b => b[0]);
                    x["first"] = Iso(parts.Min(b => b[1]));
                    x["last"] = Iso(parts.Max(b => b[2]));
                    x["lastMs"] = parts.Max(b => b[2]);
                    return x;
                }).OrderByDescending(x => (long)x["lastMs"]).ToList();
                foreach (var x in groups) x.Remove("lastMs");
                d[kind] = groups.Take(ListMax).ToArray();
                if (groups.Count > ListMax) more[kind] = groups.Count - ListMax;
            }
            var other = st.Other.Take(ListMax).Select(o => { var x = new Dictionary<string, object>(o); x["at"] = Iso((long)o["at"]); return (object)x; }).ToArray();
            d["other"] = other;
            if (st.Other.Count > ListMax) more["other"] = st.Other.Count - ListMax;
            if (more.Count > 0) d["more"] = more;
            return d;
        }

        // ---- logons.json beside the agent's settings

        static LState Load()
        {
            var st = new LState();
            try
            {
                if (!File.Exists(FilePath)) return st;
                var d = Json.ParseObject(File.ReadAllText(FilePath, Encoding.UTF8));
                st.Cursor = Json.Long(d, "cursor", 0);
                st.FirstAt = Json.Long(d, "firstAt", 0);
                var groups = Json.Obj(Json.Get(d, "groups"));
                if (groups != null)
                    foreach (var kv in groups)
                    {
                        var g = Json.Obj(kv.Value);
                        if (g == null) continue;
                        var grp = new Group { Kind = Json.Str(g, "k") ?? "ok", Fields = Json.Obj(Json.Get(g, "f")) ?? new Dictionary<string, object>() };
                        var b = Json.Obj(Json.Get(g, "b"));
                        if (b != null) foreach (var x in b) { var a = Longs(x.Value); if (a != null) grp.Buckets[long.Parse(x.Key, CultureInfo.InvariantCulture)] = a; }
                        grp.Older = Longs(Json.Get(g, "o"));
                        st.Groups[kv.Key] = grp;
                    }
                var other = Json.Get(d, "other") as object[];
                if (other != null)
                    foreach (var o in other)
                    {
                        var x = Json.Obj(o);
                        if (x == null) continue;
                        var c = new Dictionary<string, object>(x);
                        c["at"] = Json.Long(x, "at", 0);
                        c["id"] = (int)Json.Long(x, "id", 0);
                        st.Other.Add(c);
                    }
            }
            catch (Exception ex) { if (said.Add("load")) Log.Write("Sign-ins: logons.json couldn't be read, starting over (" + ex.Message + ")"); }
            return st;
        }

        static long[] Longs(object v)
        {
            var a = v as object[];
            if (a == null || a.Length != 3) return null;
            return a.Select(x => Convert.ToInt64(x, CultureInfo.InvariantCulture)).ToArray();
        }

        static void Save(LState st)
        {
            try
            {
                var d = new Dictionary<string, object>();
                d["cursor"] = st.Cursor;
                d["firstAt"] = st.FirstAt;
                d["groups"] = st.Groups.ToDictionary(kv => kv.Key, kv =>
                {
                    var g = new Dictionary<string, object>();
                    g["k"] = kv.Value.Kind;
                    g["f"] = kv.Value.Fields;
                    g["b"] = kv.Value.Buckets.ToDictionary(b => b.Key.ToString(CultureInfo.InvariantCulture), b => (object)b.Value);
                    if (kv.Value.Older != null) g["o"] = kv.Value.Older;
                    return (object)g;
                });
                d["other"] = st.Other.ToArray();
                Directory.CreateDirectory(Config.Dir);
                string tmp = FilePath + ".tmp";
                File.WriteAllText(tmp, Json.Stringify(d), new UTF8Encoding(false));
                if (File.Exists(FilePath)) File.Replace(tmp, FilePath, null); else File.Move(tmp, FilePath);
            }
            catch (Exception ex) { if (said.Add("save")) Log.Write("Sign-ins: logons.json couldn't be written (" + ex.Message + ")"); }
        }
    }
}
