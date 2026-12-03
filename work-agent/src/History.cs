// A work PC's history (the work agent 1.2; Beam 1.48; the user's building monitor wants "start time, plus restart and crash
// history (to catch unexpected restarts)"): Windows' own records, as the Beam app for Windows sends them (History.cs there; the kinds
// are the server's lib/history.js WANTED, System log only: restarts and shutdowns and who asked, power losses, Windows
// starting and stopping, blue screens, sign-ins). At connecting and every hour: what's new since the server's copy
// (GET /api/devices/me/history/since), the newest 500, to POST /api/devices/me/history.
using System;
using System.Collections.Generic;
using System.Diagnostics.Eventing.Reader;
using System.Globalization;
using System.Linq;
using System.Net.Http;
using System.Threading;
using System.Threading.Tasks;

namespace BeamWork
{
    static class History
    {
        const int MaxRecords = 500;
        static int busy;
        static DateTime lastSent = DateTime.MinValue, lastTried = DateTime.MinValue;

        // An hour since the last try (sent or not: a server without it isn't asked on every line).
        public static bool Due { get { return DateTime.UtcNow - lastTried >= TimeSpan.FromHours(1) && Volatile.Read(ref busy) == 0; } }

        static string Kind(string provider, params int[] ids)
        {
            return "(Provider[@Name='" + provider + "'] and (" + string.Join(" or ", ids.Select(i => "EventID=" + i.ToString(CultureInfo.InvariantCulture))) + "))";
        }

        static readonly string Query = "*[System[(" + string.Join(" or ", new[] {
            Kind("User32", 1074), Kind("Microsoft-Windows-Kernel-Power", 41), Kind("EventLog", 6008),
            Kind("Microsoft-Windows-Kernel-General", 12, 13), Kind("Microsoft-Windows-WER-SystemErrorReporting", 1001),
            Kind("Microsoft-Windows-Winlogon", 7001) }) + ") and TimeCreated[@SystemTime>='{0}']]]";

        public static async Task Report(Agent agent, bool force)
        {
            if (!force && !Due) return;
            if (Interlocked.Exchange(ref busy, 1) == 1) return;
            lastTried = DateTime.UtcNow;
            try
            {
                var since = Json.ParseObjectQuiet(await agent.Api.Call(HttpMethod.Get, "/api/devices/me/history/since", null, 15, CancellationToken.None).ConfigureAwait(false));
                DateTime from = From(Json.Str(since, "System"));
                var records = await Task.Run(() => Read(from)).ConfigureAwait(false);
                var body = new Dictionary<string, object>();
                body["events"] = records.ToArray();
                var r = Json.ParseObjectQuiet(await agent.Api.Call(HttpMethod.Post, "/api/devices/me/history", body, 30, CancellationToken.None).ConfigureAwait(false));
                bool first = lastSent == DateTime.MinValue;
                lastSent = DateTime.UtcNow;
                long added = Json.Long(r, "added", 0);
                if (added > 0 || first) Log.Write("History: " + (added > 0 ? "sent " + added + " new record(s) of Windows' restarts, sign-ins and crashes" : "nothing new in Windows' records") + " (" + records.Count + " read)");
            }
            catch (Exception ex) { Log.Write("History: not sent (" + Agent.Describe(ex) + ")"); }
            finally { Interlocked.Exchange(ref busy, 0); }
        }

        // A minute before the server's newest record (it keeps each once); the first time, 30 days back.
        static DateTime From(string iso)
        {
            DateTime t;
            if (iso != null && DateTime.TryParse(iso, CultureInfo.InvariantCulture, DateTimeStyles.AdjustToUniversal | DateTimeStyles.AssumeUniversal, out t)) return t.AddMinutes(-1);
            return DateTime.UtcNow.AddDays(-30);
        }

        static List<object> Read(DateTime fromUtc)
        {
            var list = new List<object>();
            string xpath = string.Format(CultureInfo.InvariantCulture, Query, fromUtc.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture));
            var q = new EventLogQuery("System", PathType.LogName, xpath) { ReverseDirection = true };
            try
            {
                using (var reader = new EventLogReader(q))
                {
                    for (EventRecord e = reader.ReadEvent(); e != null; e = reader.ReadEvent())
                    {
                        using (e) list.Add(Record(e));
                        if (list.Count >= MaxRecords) break;
                    }
                }
            }
            catch (EventLogNotFoundException) { }
            catch (Exception ex) { Log.Write("History: couldn't read Windows' System log (" + ex.Message + ")"); }
            return list;
        }

        static Dictionary<string, object> Record(EventRecord e)
        {
            var d = new Dictionary<string, object>();
            d["log"] = "System";
            d["id"] = e.Id;
            d["provider"] = e.ProviderName;
            d["time"] = e.TimeCreated.HasValue ? e.TimeCreated.Value.ToUniversalTime().ToString("o", CultureInfo.InvariantCulture) : null;
            d["rec"] = e.RecordId.HasValue ? (object)e.RecordId.Value : null;
            var data = new List<object>();
            try { foreach (var p in e.Properties) data.Add(Text(p.Value)); } catch { }
            d["data"] = data.ToArray();
            return d;
        }

        static string Text(object v)
        {
            if (v == null) return "";
            if (v is DateTime) return ((DateTime)v).ToUniversalTime().ToString("o", CultureInfo.InvariantCulture);
            var bytes = v as byte[];
            if (bytes != null) return "hex:" + BitConverter.ToString(bytes).Replace("-", "").ToLowerInvariant();
            return Convert.ToString(v, CultureInfo.InvariantCulture);
        }
    }
}
