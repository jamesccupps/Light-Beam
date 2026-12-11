// (1.42, Beam 1.54.1) This PC's health and the building hub's checks, as a work PC's agent reports them: the hub's chat
// asked for every PC with the regular app ("today they send no health at all"), the user picked "the regular app reports
// it" and "include them" (his own Desktop and laptop too). The work agent's own readers (work-agent\src\Health.cs and
// Security.cs, compiled into this app by build.cmd) run here as the signed-in user, not SYSTEM: what needs an
// administrator is left out (a disk's temperature, wear and SMART prediction) or read another way (scheduled tasks
// from Task Scheduler's list, BitLocker from the drive property Explorer shows). Read off the UI thread at below-normal
// priority with each status check (15 minutes); sent only when something in it changed (Signature), like the rest of
// the status: each report wakes every other device's app. The baseline of services and tasks: security.json beside
// config.json.
using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading;
using System.Web.Script.Serialization;

namespace Beam
{
    static class WorkHealth
    {
        static readonly object gate = new object();

        public static Dictionary<string, object> Read(Config cfg)
        {
            lock (gate)
            {
                BeamWork.Config.Dir = cfg.Dir;
                BeamWork.Agent.TestMode = cfg.CustomPath;
                BeamWork.Security.FullListsEveryTime = true; // (1.43) its reports go only on a change: the programs list whole with each
                var t = Thread.CurrentThread;
                var was = t.Priority;
                try
                {
                    t.Priority = ThreadPriority.BelowNormal;
                    return BeamWork.Health.Read();
                }
                catch (Exception ex) { Log.Write("Health: " + ex.GetType().Name + ": " + ex.Message); return null; }
                finally { t.Priority = was; }
            }
        }

        // What makes a report worth sending: a finding appearing, going or changing level, a remote-access tool installed,
        // gone, started or stopped, a new service or task, updates waiting or installed, a restart for them, BitLocker.
        // Not the numbers that move every time (processor, memory, free space: their findings cover the lines that matter).
        public static string Signature(Dictionary<string, object> h)
        {
            if (h == null) return "";
            Func<string, IEnumerable<Dictionary<string, object>>> list = k =>
            {
                object v;
                var a = h.TryGetValue(k, out v) ? v as object[] : null;
                return a == null ? Enumerable.Empty<Dictionary<string, object>>() : a.OfType<Dictionary<string, object>>();
            };
            Func<Dictionary<string, object>, string, string> s = (d, k) => { object v; return d != null && d.TryGetValue(k, out v) && v != null ? Convert.ToString(v, System.Globalization.CultureInfo.InvariantCulture) : ""; };
            Func<string, Dictionary<string, object>> part = k => { object v; return h.TryGetValue(k, out v) ? v as Dictionary<string, object> : null; };
            Func<string, string> added = k =>
            {
                var p = part(k);
                object v;
                var a = p != null && p.TryGetValue("added", out v) ? v as object[] : null;
                return a == null ? "-" : string.Join(",", a.OfType<Dictionary<string, object>>().Select(x => s(x, "name"))) + "+" + s(p, "more");
            };
            var u = part("updates");
            // (1.43) the second list: removed ones too; network and security whole (nothing in them moves by itself);
            // accounts without their times (a password's age read again moves by a second; a sign-in's time goes with
            // the 6-hour report); programs by their hash
            Func<string, string> removed = k =>
            {
                var p = part(k);
                object v;
                var a = p != null && p.TryGetValue("removed", out v) ? v as object[] : null;
                return a == null ? "-" : string.Join(",", a.OfType<Dictionary<string, object>>().Select(x => s(x, "where") + s(x, "name") + s(x, "thumbprint") + s(x, "version")));
            };
            var acc = part("accounts");
            Func<string, string> names = k =>
            {
                object v;
                var a = acc != null && acc.TryGetValue(k, out v) ? v as object[] : null;
                return a == null ? "-" : string.Join(",", a.OfType<Dictionary<string, object>>().Select(x => s(x, "name") + ":" + s(x, "enabled")));
            };
            var sec = part("security");
            var roots = sec != null && sec.ContainsKey("roots") ? sec["roots"] as Dictionary<string, object> : null;
            var progs = part("programs");
            return string.Join("|", new[] {
                string.Join(",", list("checks").Select(c => s(c, "level") + ":" + (s(c, "id").Length > 0 ? s(c, "id") : s(c, "title"))).OrderBy(x => x, StringComparer.Ordinal)),
                string.Join(",", list("remoteTools").Select(x => s(x, "name") + ":" + s(x, "running"))),
                added("services"), added("tasks"), removed("services"), removed("tasks"),
                u == null ? "-" : s(u, "pending") + ":" + s(u, "pendingSince") + ":" + s(u, "lastInstalled") + ":" + s(u, "rebootRequired"),
                string.Join(",", list("bitlocker").Select(x => s(x, "drive") + ":" + s(x, "protection"))),
                Whole(part("network")), added("autostart"), removed("autostart"),
                names("users") + ";" + names("admins") + ";" + names("rdpUsers") + ";" + Whole(acc != null && acc.ContainsKey("rdp") ? acc["rdp"] : null) + ";" + s(acc, "laps"),
                s(progs, "hash"),
                sec == null ? "-" : Whole(sec.ContainsKey("firewall") ? sec["firewall"] : null) + Whole(sec.ContainsKey("smb1") ? sec["smb1"] : null) + Whole(sec.ContainsKey("hosts") ? sec["hosts"] : null) + s(roots, "hash"),
                Logons(part("logons")), // (never here but in a test: the Security log needs an administrator)
                Remote(part("remoteSessions")), // (1.44) sessions in through remote tools, a VPN connected
            });
        }

        static string Remote(Dictionary<string, object> r)
        {
            if (r == null) return "-";
            object v;
            var sessions = r.TryGetValue("sessions", out v) ? v as object[] : null;
            var connected = r.TryGetValue("connected", out v) ? v as object[] : null;
            Func<Dictionary<string, object>, string, string> s = (d, k) => { object x; return d.TryGetValue(k, out x) ? Convert.ToString(x) : ""; };
            return string.Join(",", (sessions ?? new object[0]).OfType<Dictionary<string, object>>().Select(x => s(x, "tool") + s(x, "at") + s(x, "end") + s(x, "from")))
                + ";" + string.Join(",", (connected ?? new object[0]).OfType<Dictionary<string, object>>().Select(x => s(x, "tool") + s(x, "adapter")));
        }

        static string Logons(Dictionary<string, object> l)
        {
            if (l == null) return "-";
            Func<string, string> groups = k =>
            {
                object v;
                var a = l.TryGetValue(k, out v) ? v as object[] : null;
                return a == null ? "0" : a.Length + ":" + a.OfType<Dictionary<string, object>>().Sum(g => { object n; return g.TryGetValue("n", out n) ? Convert.ToInt64(n) : 0; });
            };
            return groups("ok") + ";" + groups("failed") + ";" + groups("other");
        }

        static readonly JavaScriptSerializer Ser = new JavaScriptSerializer { MaxJsonLength = 4 * 1024 * 1024 };
        static string Whole(object v) { return v == null ? "-" : Ser.Serialize(v); }
    }
}

// What the work agent's readers expect around them (in the agent: its own log, JSON, settings folder, test mode).
namespace BeamWork
{
    static class Log
    {
        public static void Write(string text) { global::Beam.Log.Write(text); }
    }

    static class Config
    {
        public static string Dir; // (this app's settings folder, set before each read)
    }

    static class Agent
    {
        public static bool TestMode; // (a test instance: --config)
    }

    static class Install
    {
        public const string ServiceName = "BeamWork"; // (the agent's own service: its updates' stops aren't crashes)
    }

    static class Json
    {
        static readonly JavaScriptSerializer S = new JavaScriptSerializer { MaxJsonLength = 16 * 1024 * 1024, RecursionLimit = 64 };
        public static object Parse(string json) { return string.IsNullOrEmpty(json) ? null : S.DeserializeObject(json); }
        public static Dictionary<string, object> Obj(object v) { return v as Dictionary<string, object>; }
        public static Dictionary<string, object> ParseObject(string json) { return Obj(Parse(json)); }
        public static string Stringify(object v) { return S.Serialize(v); }
        public static object Get(IDictionary<string, object> d, string k) { object v; return d != null && d.TryGetValue(k, out v) ? v : null; }
        public static string Str(IDictionary<string, object> d, string k) { return Get(d, k) as string; }
        public static long Long(IDictionary<string, object> d, string k, long fallback)
        {
            object v = Get(d, k);
            if (v is int) return (int)v;
            if (v is long) return (long)v;
            if (v is decimal) return (long)(decimal)v;
            if (v is double) return (long)(double)v;
            return fallback;
        }
    }
}
