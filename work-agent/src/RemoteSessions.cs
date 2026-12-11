// (1.8.0, Beam 1.56; the Windows app 1.44) Sessions INTO this PC through remote tools, which never show as Windows
// sign-ins: the building hub alerts when anyone but the user remotes in (its chat, 2026-12-11, the user: "All three").
// From each tool's own record, read only, the last 24 hours (formats checked on the user's PCs on 2026-12-11):
//   AnyDesk                connection_trace.txt (UTF-16): "Incoming  2025-01-13, 15:53  Passwd  <remote id>  <id>" (UTC)
//                          in %ProgramData%\AnyDesk(\ad_*) and each profile's AppData\Roaming\AnyDesk(\ad_*)
//   TeamViewer             Connections_incoming.txt, tab-separated: <remote id> <name> <start dd-MM-yyyy HH:mm:ss>
//                          <end> <local user> <type> <session id> (UTC), in Program Files (x86)\TeamViewer or Program Files
//   Chrome Remote Desktop  the Application log, source chromoting: 1 "Client connected: <account>/<jid>.", 4 "Channel IP for
//                          client: <account>/<jid> ip='<address>:<port>' ...", 2 "Client disconnected: ..."
//   Remote Utilities Host  rut_log_YYYY-MM.html (UTC; ProgramData\Remote Utilities\Logs or the Host's own Logs folder):
//                          "Access granted" with the viewer's address, "... connection ... Started" (its documented wording:
//                          no real connection was on the user's PCs to check against)
//   cRSP           connected now: its VPN adapter ("SVC-Win32 Adapter") up
//   health.remoteSessions { since, until (ISO UTC), sessions: [{ tool, at, end?, from?, who?, user?, via?, direction: "in" }],
//                           connected: [{ tool, adapter, ipv4 }] }
// Tests (test mode): BEAMWORK_TEST_REMOTE = a folder with anydesk\connection_trace.txt, teamviewer\Connections_incoming.txt,
// ru\rut_log_*.html and chromoting.json ([{ id, at (ms), message }]) instead of this PC's own.
using System;
using System.Collections.Generic;
using System.Diagnostics.Eventing.Reader;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Text;
using System.Text.RegularExpressions;
using Microsoft.Win32;

namespace BeamWork
{
    static partial class Security
    {
        const long DayMs = 86400000;

        static string TestRemote { get { return Agent.TestMode ? Environment.GetEnvironmentVariable("BEAMWORK_TEST_REMOTE") : null; } }

        static Dictionary<string, object> RemoteSessionsNow()
        {
            long t = NowMs(), since = t - DayMs;
            var sessions = new List<Dictionary<string, object>>();
            Action<string, Action> part = (name, read) => Part("remote sessions: " + name, read);
            part("AnyDesk", () => sessions.AddRange(AnyDeskSessions(since)));
            part("TeamViewer", () => sessions.AddRange(TeamViewerSessions(since)));
            part("Chrome Remote Desktop", () => sessions.AddRange(ChromotingSessions(since)));
            part("Remote Utilities", () => sessions.AddRange(RemoteUtilitiesSessions(since)));
            var connected = new List<object>();
            part("cRSP", () =>
            {
                foreach (var ni in NetworkInterface.GetAllNetworkInterfaces())
                {
                    if (ni.OperationalStatus != OperationalStatus.Up || (ni.Description ?? "").IndexOf("SVC-Win32 Adapter", StringComparison.OrdinalIgnoreCase) < 0) continue;
                    var c = new Dictionary<string, object>();
                    c["tool"] = "cRSP";
                    c["adapter"] = Cut(ni.Name, 80);
                    c["ipv4"] = ni.GetIPProperties().UnicastAddresses.Where(u => u.Address.AddressFamily == AddressFamily.InterNetwork).Select(u => (object)u.Address.ToString()).Take(4).ToArray();
                    connected.Add(c);
                }
            });
            var d = new Dictionary<string, object>();
            d["since"] = Iso(since);
            d["until"] = Iso(t);
            d["sessions"] = sessions.OrderByDescending(x => (string)x["at"], StringComparer.Ordinal).Take(100).ToArray();
            d["connected"] = connected.ToArray();
            return d;
        }

        static Dictionary<string, object> Session(string tool, long at, long end, string from, string who, string user, string via)
        {
            var x = new Dictionary<string, object>();
            x["tool"] = tool;
            x["at"] = Iso(at);
            if (end > 0) x["end"] = Iso(end);
            if (!string.IsNullOrEmpty(from)) x["from"] = Cut(from, 80);
            if (!string.IsNullOrEmpty(who)) x["who"] = Cut(who, 120);
            if (!string.IsNullOrEmpty(user)) x["user"] = Cut(user, 100);
            if (!string.IsNullOrEmpty(via)) x["via"] = Cut(via, 80);
            x["direction"] = "in";
            return x;
        }

        static long UtcMs(DateTime t) { return (long)(DateTime.SpecifyKind(t, DateTimeKind.Utc) - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds; }

        // A text file in whatever it was written in: a byte-order mark, UTF-16 without one (every other byte 0), else UTF-8.
        static string ReadText(string file)
        {
            byte[] b = File.ReadAllBytes(file);
            if (b.Length >= 2 && b[0] == 0xFF && b[1] == 0xFE) return Encoding.Unicode.GetString(b, 2, b.Length - 2);
            if (b.Length >= 3 && b[0] == 0xEF && b[1] == 0xBB && b[2] == 0xBF) return Encoding.UTF8.GetString(b, 3, b.Length - 3);
            if (b.Length >= 4 && b[1] == 0 && b[3] == 0) return Encoding.Unicode.GetString(b);
            return Encoding.UTF8.GetString(b);
        }

        // Each profile's folder (as SYSTEM: everyone's; as the user: what this account may read).
        static IEnumerable<string> ProfileDirs()
        {
            var list = new List<string>();
            try
            {
                using (var profiles = Registry.LocalMachine.OpenSubKey(@"SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList"))
                    if (profiles != null)
                        foreach (string sid in profiles.GetSubKeyNames().Where(s => s.StartsWith("S-1-5-21-", StringComparison.Ordinal)))
                            using (var p = profiles.OpenSubKey(sid))
                            {
                                string home = p == null ? null : p.GetValue("ProfileImagePath") as string;
                                if (!string.IsNullOrEmpty(home)) list.Add(home);
                            }
            }
            catch { }
            return list;
        }

        static readonly Regex AnyDeskLine = new Regex(@"^\s*Incoming\s+(\d{4}-\d{2}-\d{2}),\s*(\d{2}:\d{2})\s+(\S+)\s+(\d+)", RegexOptions.IgnoreCase);

        static IEnumerable<Dictionary<string, object>> AnyDeskSessions(long since)
        {
            var dirs = new List<string>();
            if (TestRemote != null) dirs.Add(Path.Combine(TestRemote, "anydesk"));
            else
            {
                dirs.Add(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), "AnyDesk"));
                dirs.AddRange(ProfileDirs().Select(h => Path.Combine(h, @"AppData\Roaming\AnyDesk")));
            }
            var files = new List<string>();
            foreach (var dir in dirs)
                try
                {
                    if (!Directory.Exists(dir)) continue;
                    files.Add(Path.Combine(dir, "connection_trace.txt"));
                    files.AddRange(Directory.EnumerateDirectories(dir, "ad_*").Take(8).Select(x => Path.Combine(x, "connection_trace.txt"))); // (a custom build's own folder)
                }
                catch { }
            var list = new List<Dictionary<string, object>>();
            foreach (var f in files.Where(File.Exists).Distinct(StringComparer.OrdinalIgnoreCase))
                try
                {
                    foreach (var line in ReadText(f).Split('\n'))
                    {
                        var m = AnyDeskLine.Match(line);
                        DateTime at;
                        if (!m.Success || !DateTime.TryParseExact(m.Groups[1].Value + " " + m.Groups[2].Value, "yyyy-MM-dd HH:mm", CultureInfo.InvariantCulture, DateTimeStyles.AdjustToUniversal | DateTimeStyles.AssumeUniversal, out at)) continue;
                        long ms = UtcMs(at);
                        if (ms >= since) list.Add(Session("AnyDesk", ms, 0, m.Groups[4].Value, null, null, m.Groups[3].Value));
                    }
                }
                catch { }
            return list;
        }

        static IEnumerable<Dictionary<string, object>> TeamViewerSessions(long since)
        {
            var files = TestRemote != null ? new[] { Path.Combine(TestRemote, @"teamviewer\Connections_incoming.txt") }
                : new[] { Environment.GetEnvironmentVariable("ProgramFiles(x86)"), Environment.GetEnvironmentVariable("ProgramFiles"), Environment.GetEnvironmentVariable("ProgramW6432") }
                    .Where(p => !string.IsNullOrEmpty(p)).Select(p => Path.Combine(p, @"TeamViewer\Connections_incoming.txt")).Distinct(StringComparer.OrdinalIgnoreCase).ToArray();
            var list = new List<Dictionary<string, object>>();
            foreach (var f in files.Where(File.Exists))
                try
                {
                    foreach (var line in ReadText(f).Split('\n'))
                    {
                        var c = line.TrimEnd('\r').Split('\t');
                        DateTime start, end;
                        if (c.Length < 6 || !DateTime.TryParseExact(c[2].Trim(), "dd-MM-yyyy HH:mm:ss", CultureInfo.InvariantCulture, DateTimeStyles.AdjustToUniversal | DateTimeStyles.AssumeUniversal, out start)) continue;
                        long endMs = DateTime.TryParseExact(c[3].Trim(), "dd-MM-yyyy HH:mm:ss", CultureInfo.InvariantCulture, DateTimeStyles.AdjustToUniversal | DateTimeStyles.AssumeUniversal, out end) ? UtcMs(end) : 0;
                        long startMs = UtcMs(start);
                        if (Math.Max(startMs, endMs) < since) continue;
                        string user = c[4].Trim();
                        list.Add(Session("TeamViewer", startMs, endMs, c[0].Trim(), c[1].Trim(), user == "<unknown>" ? null : user, c[5].Trim()));
                    }
                }
                catch { }
            return list;
        }

        static readonly Regex CrdConnected = new Regex(@"Client connected:\s*([^/\s]+)/(\S+?)\.?\s*$", RegexOptions.IgnoreCase);
        static readonly Regex CrdIp = new Regex(@"Channel IP for client:\s*([^/\s]+)/(\S+)\s+ip='([^']*)'", RegexOptions.IgnoreCase);
        static readonly Regex CrdGone = new Regex(@"Client disconnected:\s*([^/\s]+)/(\S+?)\.?\s*$", RegexOptions.IgnoreCase);

        // Chrome Remote Desktop's host: each client's connect, its address, its disconnect, by its jid.
        static IEnumerable<Dictionary<string, object>> ChromotingSessions(long since)
        {
            var events = new List<KeyValuePair<long, string>>();
            if (TestRemote != null)
            {
                string f = Path.Combine(TestRemote, "chromoting.json");
                if (File.Exists(f))
                    foreach (var o in (Json.Parse(File.ReadAllText(f, Encoding.UTF8)) as object[]) ?? new object[0])
                    {
                        var x = Json.Obj(o);
                        if (x != null) events.Add(new KeyValuePair<long, string>(Json.Long(x, "at", 0), Json.Str(x, "message") ?? ""));
                    }
            }
            else
            {
                string xpath = "*[System[Provider[@Name='chromoting'] and (EventID=1 or EventID=2 or EventID=4) and TimeCreated[timediff(@SystemTime) <= " + DayMs.ToString(CultureInfo.InvariantCulture) + "]]]";
                using (var reader = new EventLogReader(new EventLogQuery("Application", PathType.LogName, xpath)))
                    for (EventRecord r = reader.ReadEvent(); r != null && events.Count < 2000; r = reader.ReadEvent())
                        using (r)
                        {
                            string text = null;
                            try { text = r.FormatDescription(); } catch { }
                            if (string.IsNullOrEmpty(text)) text = string.Join(" ", r.Properties.Select(p => Convert.ToString(p.Value, CultureInfo.InvariantCulture)));
                            events.Add(new KeyValuePair<long, string>(r.TimeCreated.HasValue ? UtcMs(r.TimeCreated.Value.ToUniversalTime()) : NowMs(), text ?? ""));
                        }
            }
            var open = new Dictionary<string, Dictionary<string, object>>(StringComparer.Ordinal);
            var list = new List<Dictionary<string, object>>();
            foreach (var e in events.Where(x => x.Key >= since).OrderBy(x => x.Key))
            {
                var m = CrdConnected.Match(e.Value);
                if (m.Success) { var s = Session("Chrome Remote Desktop", e.Key, 0, null, m.Groups[1].Value, null, null); open[m.Groups[2].Value] = s; list.Add(s); continue; }
                m = CrdIp.Match(e.Value);
                if (m.Success)
                {
                    Dictionary<string, object> s;
                    string ip = m.Groups[3].Value;
                    int colon = ip.LastIndexOf(':');
                    if (colon > 0 && ip.IndexOf(':') == colon) ip = ip.Substring(0, colon); // (IPv4 with its port)
                    if (open.TryGetValue(m.Groups[2].Value, out s) && ip.Length > 0 && ip != "unknown") s["from"] = Cut(ip, 80);
                    continue;
                }
                m = CrdGone.Match(e.Value);
                if (m.Success) { Dictionary<string, object> s; if (open.TryGetValue(m.Groups[2].Value, out s)) { s["end"] = Iso(e.Key); open.Remove(m.Groups[2].Value); } }
            }
            return list;
        }

        static readonly Regex RuRecord = new Regex(@"<tr class=""record"">(.*?)</tr>", RegexOptions.Singleline | RegexOptions.IgnoreCase);
        static readonly Regex RuCell = new Regex(@"<td[^>]*>(.*?)</td>", RegexOptions.Singleline | RegexOptions.IgnoreCase);
        static readonly Regex RuIncoming = new Regex(@"access granted|connection.*\bstarted\b", RegexOptions.IgnoreCase);

        // Remote Utilities Host's monthly HTML log: this month's and last month's.
        static IEnumerable<Dictionary<string, object>> RemoteUtilitiesSessions(long since)
        {
            var dirs = TestRemote != null ? new[] { Path.Combine(TestRemote, "ru") }
                : new[] { Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), @"Remote Utilities\Logs"),
                    Path.Combine(Environment.GetEnvironmentVariable("ProgramFiles(x86)") ?? @"C:\Program Files (x86)", @"Remote Utilities - Host\Logs"),
                    Path.Combine(Environment.GetEnvironmentVariable("ProgramFiles") ?? @"C:\Program Files", @"Remote Utilities - Host\Logs") };
            var now = DateTime.UtcNow;
            var names = new[] { now, now.AddMonths(-1) }.Select(m => "rut_log_" + m.ToString("yyyy-MM", CultureInfo.InvariantCulture) + ".html");
            var list = new List<Dictionary<string, object>>();
            foreach (var dir in dirs.Distinct(StringComparer.OrdinalIgnoreCase))
                foreach (var name in names)
                {
                    string f = Path.Combine(dir, name);
                    try
                    {
                        if (!File.Exists(f)) continue;
                        foreach (Match rec in RuRecord.Matches(ReadText(f)))
                        {
                            var c = RuCell.Matches(rec.Groups[1].Value).Cast<Match>().Select(x => System.Net.WebUtility.HtmlDecode(Regex.Replace(x.Groups[1].Value, "<[^>]+>", "")).Replace('\u00a0', ' ').Trim()).ToList();
                            if (c.Count < 5) continue; // (an indent cell, then date, code, address, message, details)
                            DateTime at;
                            if (!DateTime.TryParseExact(c[1], "dd.MM.yyyy---HH:mm:ss:fff", CultureInfo.InvariantCulture, DateTimeStyles.AdjustToUniversal | DateTimeStyles.AssumeUniversal, out at)) continue;
                            long ms = UtcMs(at);
                            string message = c[4];
                            if (ms < since || !RuIncoming.IsMatch(message) || message.IndexOf("relay", StringComparison.OrdinalIgnoreCase) >= 0) continue;
                            list.Add(Session("Remote Utilities", ms, 0, c[3], null, null, message));
                        }
                    }
                    catch { }
                }
            return list;
        }
    }
}
