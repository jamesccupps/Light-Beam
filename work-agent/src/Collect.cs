// Collecting from a work PC, read only (the agent 1.4, Beam 1.50; the user, 2026-12-04: "lets just get 6 through 12
// done", 7 being log collection through the agent). Beam's own `collect` requests (the beam command, a Claude Code
// session's way to a PC's logs) answered as the Windows app answers them (its Collect.cs / CollectMore.cs), but as
// SYSTEM and without a switch at the PC: a work PC is looked after from his Beam, and its files are open to him already
// (Files). Windows' event logs (every one, Security too), the log folders found by themselves (Windows' own, and every
// folder named log or logs three folders down in ProgramData and Program Files) and every drive, the files in them and
// a file's end (filtered at the PC: a regex, a time window, from a byte offset, a .gz unpacked), a whole file in pieces,
// its processes (with their flags, never whole command lines), services, performance counters and system. Nothing is
// run or changed. The log says what kind was asked by whom, never what went back.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Diagnostics.Eventing.Reader;
using System.Globalization;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Net.Http;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.ServiceProcess;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;

namespace BeamWork
{
    sealed class CollectRefusal : Exception
    {
        public readonly string Reason;
        public CollectRefusal(string message, string reason) : base(message) { Reason = reason; }
    }

    static class Collect
    {
        const int BudgetMs = 25000; // an answer's time at most (the server waits 45 s)
        static readonly DateTime Epoch = new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc);

        public static void OnRequest(Agent agent, Dictionary<string, object> d)
        {
            string id = Json.Str(d, "id");
            if (string.IsNullOrEmpty(id)) return;
            Task.Run(async () =>
            {
                string what = Json.Str(d, "what") ?? "";
                var p = Json.Obj(Json.Get(d, "params")) ?? new Dictionary<string, object>();
                var by = Json.Obj(Json.Get(d, "by"));
                string byName = by != null ? (Json.Str(by, "name") ?? "a device") : "a device";
                var body = new Dictionary<string, object>();
                body["id"] = id;
                try
                {
                    var clock = Stopwatch.StartNew();
                    var data = Gather(what, p);
                    data["tz"] = TimeZoneObject();
                    body["data"] = data;
                    Log.Write("Collecting: " + what + " for " + byName + " (" + clock.ElapsedMilliseconds + " ms)");
                }
                catch (CollectRefusal ex)
                {
                    body["error"] = ex.Message;
                    body["reason"] = ex.Reason;
                    Log.Write("Collecting: " + Safe(what) + " for " + byName + " not given (" + ex.Reason + ")");
                }
                catch (Exception ex)
                {
                    body["error"] = "it failed here: " + ex.Message;
                    body["reason"] = "failed";
                    Log.Write("Collecting: " + Safe(what) + " for " + byName + " failed (" + ex.GetType().Name + ")");
                }
                try { await agent.Api.Call(HttpMethod.Post, "/api/devices/me/collect", body, 60, CancellationToken.None).ConfigureAwait(false); }
                catch (Exception ex) { Log.Write("Collecting: the answer didn't go (" + Agent.Describe(ex) + ")"); }
            });
        }

        static string Safe(string what) { return Regex.IsMatch(what ?? "", "^[a-z-]{1,20}$") ? what : "something"; }

        static Dictionary<string, object> Gather(string what, Dictionary<string, object> p)
        {
            switch (what)
            {
                case "events": return Events(p);
                case "folders": return Folders();
                case "files": return LogFiles(Json.Str(p, "folder"), Json.Str(p, "path"));
                case "file":
                {
                    string grep = Json.Str(p, "grep");
                    long limit = Json.Long(p, "tail", Json.Long(p, "max", grep != null ? 1000 : 200));
                    return LogRead(Json.Str(p, "folder"), Json.Str(p, "path"), (int)Clamp(limit, 1, 20000), string.IsNullOrEmpty(grep) ? null : grep,
                        (int)Clamp(Json.Long(p, "since", 0), 0, 43200), Json.Long(p, "after", -1), Json.Bool(p, "gunzip", false));
                }
                case "pull": return LogPull(Json.Str(p, "folder"), Json.Str(p, "path"), Math.Max(0, Json.Long(p, "offset", 0)), (int)Clamp(Json.Long(p, "length", 2 << 20), 1, 2 << 20));
                case "counters": return Counters(StrList(p, "paths").Take(20).ToList(), (int)Clamp(Json.Long(p, "sample", 1), 1, 10));
                case "processes": return ProcessList(Json.Str(p, "name"), (int)Clamp(Json.Long(p, "sample", 0), 0, 60));
                case "services": return Services(Json.Str(p, "name"));
                case "system": return SystemInfo();
            }
            throw new CollectRefusal("this PC's work agent doesn't know that request", "unknown");
        }

        static long Clamp(long v, long min, long max) { return Math.Max(min, Math.Min(max, v)); }
        static long Ms(DateTime t) { return (long)(t.ToUniversalTime() - Epoch).TotalMilliseconds; }
        static List<string> StrList(Dictionary<string, object> d, string k) { var a = Json.Get(d, k) as object[]; return a == null ? new List<string>() : a.OfType<string>().ToList(); }

        static Dictionary<string, object> TimeZoneObject()
        {
            var d = new Dictionary<string, object>();
            d["name"] = TimeZoneInfo.Local.Id;
            d["offset"] = (int)TimeZoneInfo.Local.GetUtcOffset(DateTime.Now).TotalMinutes;
            return d;
        }

        // ------------------------------------------------------------------ Windows' event logs

        static readonly Dictionary<string, string> LevelQuery = new Dictionary<string, string>
        {
            { "critical", "Level=1" },
            { "error", "(Level=1 or Level=2)" },
            { "warning", "(Level=1 or Level=2 or Level=3)" },
            { "info", "(Level=0 or Level=1 or Level=2 or Level=3 or Level=4)" },
            { "all", null },
        };

        static Dictionary<string, object> Events(Dictionary<string, object> p)
        {
            string log = Json.Str(p, "log") ?? "System";
            if (!Regex.IsMatch(log, @"^[\w .\-/]{1,200}$")) throw new CollectRefusal("that isn't an event log's name", "bad");
            long since = Clamp(Json.Long(p, "since", 60), 1, 43200);
            string level = Json.Str(p, "level") ?? "warning";
            if (!LevelQuery.ContainsKey(level)) throw new CollectRefusal("that isn't a level", "bad");
            string source = Json.Str(p, "source");
            if (source != null && (source.Length > 200 || source.IndexOfAny(new[] { '\'', '"', '<', '>', '&' }) >= 0)) throw new CollectRefusal("that isn't a source's name", "bad");
            long eventId = Json.Long(p, "event", -1);
            int max = (int)Clamp(Json.Long(p, "max", 200), 1, 1000);
            var when = new List<string>();
            when.Add("TimeCreated[timediff(@SystemTime) <= " + (since * 60000L).ToString(CultureInfo.InvariantCulture) + "]");
            if (LevelQuery[level] != null) when.Add(LevelQuery[level]);
            if (!string.IsNullOrEmpty(source)) when.Add("Provider[@Name='" + source + "']");
            if (eventId >= 0 && eventId <= 65535) when.Add("EventID=" + eventId.ToString(CultureInfo.InvariantCulture));
            var q = new EventLogQuery(log, PathType.LogName, "*[System[" + string.Join(" and ", when) + "]]");
            q.ReverseDirection = true;
            var list = new List<object>();
            bool more = false, cut = false;
            var clock = Stopwatch.StartNew();
            try
            {
                using (var reader = new EventLogReader(q))
                {
                    for (EventRecord e = reader.ReadEvent(); e != null; e = reader.ReadEvent())
                    {
                        using (e)
                        {
                            if (list.Count >= max) { more = true; break; }
                            if (clock.ElapsedMilliseconds > BudgetMs) { cut = true; break; }
                            list.Add(EventOf(e));
                        }
                    }
                }
            }
            catch (EventLogNotFoundException) { throw new CollectRefusal("there's no event log named " + log + " on this PC", "not-found"); }
            catch (UnauthorizedAccessException) { throw new CollectRefusal("Windows doesn't let the agent read the " + log + " log", "denied"); }
            catch (EventLogException ex) { throw new CollectRefusal("Windows couldn't read the " + log + " log (" + ex.Message + ")", "failed"); }
            var d = new Dictionary<string, object>();
            d["log"] = log;
            d["since"] = since;
            d["level"] = level;
            if (!string.IsNullOrEmpty(source)) d["source"] = source;
            d["events"] = list.ToArray();
            d["more"] = more;
            d["cut"] = cut;
            return d;
        }

        static Dictionary<string, object> EventOf(EventRecord e)
        {
            var d = new Dictionary<string, object>();
            d["at"] = e.TimeCreated.HasValue ? (object)Ms(e.TimeCreated.Value) : null;
            int lv = e.Level.HasValue ? e.Level.Value : 4;
            d["level"] = lv == 1 ? "critical" : lv == 2 ? "error" : lv == 3 ? "warning" : lv == 5 ? "verbose" : "info";
            d["source"] = e.ProviderName;
            d["id"] = e.Id;
            string msg = null;
            try { msg = e.FormatDescription(); } catch { }
            if (string.IsNullOrEmpty(msg))
            {
                var parts = new List<string>();
                try { foreach (var v in e.Properties) parts.Add(Convert.ToString(v.Value, CultureInfo.InvariantCulture)); } catch { }
                msg = "(no description on this PC)" + (parts.Count > 0 ? " " + string.Join("; ", parts) : "");
            }
            d["message"] = msg.Length > 4000 ? msg.Substring(0, 4000) + "…" : msg.Trim();
            return d;
        }

        // ------------------------------------------------------------------ the folders: logs found by themselves, and the drives

        sealed class Folder { public string Name, Path; public bool Auto, Drive; }

        static readonly object foundLock = new object();
        static List<Folder> found;
        static DateTime foundAt;
        static readonly string[] SkipDirs = { "Packages", "Temp", "Cache", "Caches", "INetCache", "User Data", "Profiles", "node_modules", "CrashDumps", "WindowsApps", "WinSxS" };

        static List<Folder> AllFolders()
        {
            var list = new List<Folder>();
            lock (foundLock)
            {
                if (found == null || DateTime.UtcNow - foundAt > TimeSpan.FromMinutes(10)) { found = FindLogFolders(); foundAt = DateTime.UtcNow; }
                list.AddRange(found);
            }
            foreach (var drive in DriveInfo.GetDrives())
            {
                try
                {
                    if (!drive.IsReady || drive.DriveType != DriveType.Fixed) continue;
                    string name = char.ToUpperInvariant(drive.Name[0]) + ":";
                    list.Add(new Folder { Name = name, Path = name + "\\", Drive = true });
                }
                catch { }
            }
            return list;
        }

        // Windows' own logs, then every folder named log or logs (three folders down at most) in ProgramData and Program
        // Files, each named for where it is ("exacqVision Server logs"); 20 s at most, below normal priority.
        static List<Folder> FindLogFolders()
        {
            var list = new List<Folder>();
            var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            Action<string, string> add = (name, path) =>
            {
                try
                {
                    string full = Path.GetFullPath(path).TrimEnd('\\');
                    if (!Directory.Exists(full) || list.Any(x => x.Path.Equals(full, StringComparison.OrdinalIgnoreCase))) return;
                    string unique = name;
                    for (int i = 2; names.Contains(unique); i++) unique = name + " (" + i + ")";
                    names.Add(unique);
                    list.Add(new Folder { Name = unique, Path = full, Auto = true });
                }
                catch { }
            };
            var me = Thread.CurrentThread;
            var priority = me.Priority;
            try
            {
                me.Priority = ThreadPriority.BelowNormal;
                string win = Environment.GetFolderPath(Environment.SpecialFolder.Windows);
                string data = Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData);
                add("Windows logs", Path.Combine(win, "Logs"));
                add("Windows setup logs", Path.Combine(win, "Panther"));
                add("Windows crash reports", Path.Combine(data, @"Microsoft\Windows\WER\ReportArchive"));
                add("Beam work agent logs", Path.Combine(Config.Dir, "logs"));
                var clock = Stopwatch.StartNew();
                foreach (var sf in new[] { Environment.SpecialFolder.CommonApplicationData, Environment.SpecialFolder.ProgramFiles, Environment.SpecialFolder.ProgramFilesX86 })
                {
                    string root = Environment.GetFolderPath(sf).TrimEnd('\\');
                    if (root.Length == 0) continue;
                    var hits = new List<string>();
                    Scan(root, 0, hits, clock);
                    foreach (var hit in hits.OrderBy(h => h, StringComparer.OrdinalIgnoreCase))
                    {
                        var parts = hit.Substring(root.Length).Split(new[] { '\\' }, StringSplitOptions.RemoveEmptyEntries).ToList();
                        string last = parts[parts.Count - 1];
                        parts.RemoveAt(parts.Count - 1);
                        add((parts.Count > 0 ? string.Join(" ", parts) : Path.GetFileName(root)) + " " + last.ToLowerInvariant(), hit);
                    }
                }
            }
            catch { }
            finally { try { me.Priority = priority; } catch { } }
            return list;
        }

        static void Scan(string dir, int depth, List<string> hits, Stopwatch clock)
        {
            if (depth > 3 || hits.Count >= 150 || clock.ElapsedMilliseconds > 20000) return;
            DirectoryInfo[] subs;
            try { subs = new DirectoryInfo(dir).GetDirectories(); } catch { return; }
            foreach (var s in subs)
            {
                var a = s.Attributes;
                if ((a & FileAttributes.ReparsePoint) != 0 || ((a & FileAttributes.Hidden) != 0 && (a & FileAttributes.System) != 0) || s.Name.StartsWith(".")) continue;
                if (SkipDirs.Any(x => string.Equals(x, s.Name, StringComparison.OrdinalIgnoreCase))) continue;
                if (string.Equals(s.Name, "logs", StringComparison.OrdinalIgnoreCase) || string.Equals(s.Name, "log", StringComparison.OrdinalIgnoreCase)) { hits.Add(s.FullName); continue; }
                if (depth < 3) Scan(s.FullName, depth + 1, hits, clock);
            }
        }

        static Dictionary<string, object> Folders()
        {
            var d = new Dictionary<string, object>();
            d["folders"] = AllFolders().Select(f =>
            {
                var x = new Dictionary<string, object>();
                x["name"] = f.Name;
                x["path"] = f.Path;
                if (f.Auto) x["auto"] = true;
                if (f.Drive) x["drive"] = true;
                return (object)x;
            }).ToArray();
            return d;
        }

        static Folder FolderNamed(string name)
        {
            var f = AllFolders().FirstOrDefault(x => string.Equals(x.Name, name, StringComparison.OrdinalIgnoreCase));
            if (f == null) throw new CollectRefusal("there's no folder named " + (name ?? "?") + " here (folders lists them; a drive is C:, D:…)", "not-found");
            return f;
        }

        // A path inside a folder (forward or back slashes), never outside it, no part hidden-and-system.
        static string Inside(Folder f, string rel, bool wantDir)
        {
            string root = Path.GetFullPath(f.Path);
            string rootSlash = root.EndsWith("\\") ? root : root + "\\";
            string r = (rel ?? "").Replace('/', '\\').Trim('\\');
            if (r.Split('\\').Any(x => x == ".." || x == ".")) throw new CollectRefusal("that isn't a path inside " + f.Name, "bad");
            string full = r.Length == 0 ? root : Path.GetFullPath(Path.Combine(root, r));
            if (!(full + "\\").StartsWith(rootSlash, StringComparison.OrdinalIgnoreCase)) throw new CollectRefusal("that's outside " + f.Name, "bad");
            if (wantDir ? !Directory.Exists(full) : !File.Exists(full)) throw new CollectRefusal("there's no " + (wantDir ? "folder " : "file ") + (rel ?? "") + " in " + f.Name, "not-found");
            return full;
        }

        static string NormPath(string rel) { return string.Join("/", (rel ?? "").Split(new[] { '/', '\\' }, StringSplitOptions.RemoveEmptyEntries)); }

        static Dictionary<string, object> LogFiles(string folder, string rel)
        {
            var f = FolderNamed(folder);
            string dir = Inside(f, rel, true);
            var entries = new List<FileSystemInfo>();
            try { entries.AddRange(new DirectoryInfo(dir).GetFileSystemInfos()); }
            catch (UnauthorizedAccessException) { throw new CollectRefusal("Windows doesn't let the agent read that folder", "denied"); }
            var all = entries.Where(e => { var a = e.Attributes; return !((a & FileAttributes.Hidden) != 0 && (a & FileAttributes.System) != 0); })
                .OrderByDescending(e => e.LastWriteTimeUtc).ToList();
            var d = new Dictionary<string, object>();
            d["folder"] = f.Name;
            d["path"] = NormPath(rel);
            d["entries"] = all.Take(500).Select(e =>
            {
                var x = new Dictionary<string, object>();
                bool isDir = e is DirectoryInfo;
                x["name"] = e.Name;
                x["dir"] = isDir;
                if (!isDir) x["size"] = ((FileInfo)e).Length;
                x["modified"] = Ms(e.LastWriteTimeUtc);
                return (object)x;
            }).ToArray();
            d["more"] = all.Count > 500;
            return d;
        }

        static FileStream OpenShared(string full)
        {
            try { return new FileStream(full, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete, 1 << 16); }
            catch (UnauthorizedAccessException) { throw new CollectRefusal("Windows doesn't let the agent read it", "denied"); }
            catch (IOException ex) { throw new CollectRefusal("it can't be read now (" + ex.Message + ")", "failed"); }
        }

        const int LogMaxBytes = 1024 * 1024;
        const int PullMaxChunk = 2 * 1024 * 1024;
        const long PullMaxFile = 512L * 1024 * 1024;
        const long ScanMaxBytes = 512L * 1024 * 1024;
        const long GunzipMax = 256L * 1024 * 1024;
        const int TextMaxChars = 1024 * 1024;

        // A file's last `tail` lines (from its last 1 MB at most): UTF-16 when it starts with that mark, else UTF-8.
        static Dictionary<string, object> LogTail(Folder f, string full, string rel, int tail)
        {
            var info = new FileInfo(full);
            byte[] head = new byte[3], bytes;
            long size, start;
            int headN = 0;
            using (var fs = OpenShared(full))
            {
                size = fs.Length;
                while (headN < 3) { int n = fs.Read(head, headN, 3 - headN); if (n <= 0) break; headN += n; }
                bool utf16 = headN >= 2 && ((head[0] == 0xFF && head[1] == 0xFE) || (head[0] == 0xFE && head[1] == 0xFF));
                start = Math.Max(0, size - LogMaxBytes);
                if (utf16 && start % 2 == 1) start++;
                fs.Seek(start, SeekOrigin.Begin);
                bytes = new byte[size - start];
                int got = 0;
                while (got < bytes.Length) { int n = fs.Read(bytes, got, bytes.Length - got); if (n <= 0) break; got += n; }
                if (got < bytes.Length) Array.Resize(ref bytes, got);
            }
            Encoding enc = headN >= 2 && head[0] == 0xFF && head[1] == 0xFE ? Encoding.Unicode
                : headN >= 2 && head[0] == 0xFE && head[1] == 0xFF ? Encoding.BigEndianUnicode : (Encoding)new UTF8Encoding(false);
            int skip = start == 0 ? enc.GetPreamble().Length : 0;
            if (start == 0 && enc is UTF8Encoding && headN == 3 && head[0] == 0xEF && head[1] == 0xBB && head[2] == 0xBF) skip = 3;
            string text = enc.GetString(bytes, Math.Min(skip, bytes.Length), bytes.Length - Math.Min(skip, bytes.Length));
            bool cut = start > 0;
            if (cut) { int nl = text.IndexOf('\n'); text = nl >= 0 ? text.Substring(nl + 1) : ""; }
            var lines = text.Split('\n');
            int count = lines.Length - (lines.Length > 0 && lines[lines.Length - 1] == "" ? 1 : 0);
            if (count > tail) { text = string.Join("\n", lines.Skip(count - tail)); cut = true; count = tail; }
            var d = new Dictionary<string, object>();
            d["folder"] = f.Name;
            d["path"] = NormPath(rel);
            d["size"] = size;
            d["modified"] = Ms(info.LastWriteTimeUtc);
            d["text"] = text;
            d["lines"] = count;
            d["cut"] = cut;
            return d;
        }

        static Dictionary<string, object> LogPull(string folder, string rel, long offset, int length)
        {
            var f = FolderNamed(folder);
            string full = Inside(f, rel, false);
            using (var fs = OpenShared(full))
            {
                long size = fs.Length;
                if (size > PullMaxFile) throw new CollectRefusal("it's " + (size >> 20) + " MB: 512 MB is the most a pull takes", "too-big");
                if (offset < 0 || offset > size) throw new CollectRefusal("that offset is past its end (" + size + " bytes)", "bad");
                var d = new Dictionary<string, object>();
                d["folder"] = f.Name;
                d["path"] = NormPath(rel);
                d["size"] = size;
                d["modified"] = Ms(File.GetLastWriteTimeUtc(full));
                d["offset"] = offset;
                if (offset == 0)
                {
                    using (var sha = SHA256.Create())
                    {
                        var buf = new byte[1 << 20];
                        long left = size;
                        while (left > 0)
                        {
                            int n = fs.Read(buf, 0, (int)Math.Min(buf.Length, left));
                            if (n <= 0) break;
                            sha.TransformBlock(buf, 0, n, null, 0);
                            left -= n;
                        }
                        sha.TransformFinalBlock(buf, 0, 0);
                        d["sha256"] = Config.Hex(sha.Hash);
                    }
                }
                int want = (int)Math.Min(Math.Max(1, Math.Min(length, PullMaxChunk)), size - offset);
                var data = new byte[Math.Max(0, want)];
                fs.Seek(offset, SeekOrigin.Begin);
                int got = 0;
                while (got < data.Length) { int n = fs.Read(data, got, data.Length - got); if (n <= 0) break; got += n; }
                d["data"] = Convert.ToBase64String(data, 0, got);
                d["length"] = got;
                return d;
            }
        }

        static readonly Regex IsoTime = new Regex(@"^\s*\[?(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:[.,]\d+)?\s*(Z|[+-]\d{2}:?\d{2})?", RegexOptions.CultureInvariant);
        static readonly Regex UsTime = new Regex(@"^\s*\[?(\d{1,2})/(\d{1,2})/(\d{2,4}),? (\d{1,2}):(\d{2}):(\d{2})(?:[.,]\d+)?(?: ?([AaPp][Mm]))?", RegexOptions.CultureInvariant);

        static DateTime? LineTime(string line)
        {
            try
            {
                var m = IsoTime.Match(line);
                if (m.Success)
                {
                    var t = new DateTime(int.Parse(m.Groups[1].Value), int.Parse(m.Groups[2].Value), int.Parse(m.Groups[3].Value),
                        int.Parse(m.Groups[4].Value), int.Parse(m.Groups[5].Value), int.Parse(m.Groups[6].Value));
                    string z = m.Groups[7].Value;
                    if (z == "Z") return DateTime.SpecifyKind(t, DateTimeKind.Utc);
                    if (z.Length > 0)
                    {
                        z = z.Replace(":", "");
                        int sign = z[0] == '-' ? -1 : 1, hh = int.Parse(z.Substring(1, 2)), mm = int.Parse(z.Substring(3, 2));
                        return DateTime.SpecifyKind(t.AddMinutes(-sign * (hh * 60 + mm)), DateTimeKind.Utc);
                    }
                    return DateTime.SpecifyKind(t, DateTimeKind.Local).ToUniversalTime();
                }
                m = UsTime.Match(line);
                if (m.Success)
                {
                    int year = int.Parse(m.Groups[3].Value);
                    if (year < 100) year += 2000;
                    int hour = int.Parse(m.Groups[4].Value);
                    string ap = m.Groups[7].Value.ToUpperInvariant();
                    if (ap == "PM" && hour < 12) hour += 12;
                    if (ap == "AM" && hour == 12) hour = 0;
                    var t = new DateTime(year, int.Parse(m.Groups[1].Value), int.Parse(m.Groups[2].Value), hour, int.Parse(m.Groups[5].Value), int.Parse(m.Groups[6].Value));
                    return DateTime.SpecifyKind(t, DateTimeKind.Local).ToUniversalTime();
                }
            }
            catch { }
            return null;
        }

        // The file's last lines, picked here: those matching `grep` (1 s a line at most), from the last `since` minutes,
        // from byte `after` on (`end` to go on from next time; shorter than that: started again, `rotated`); a .gz unpacked.
        static Dictionary<string, object> LogRead(string folder, string rel, int tail, string grep, int since, long after, bool gunzip)
        {
            var f = FolderNamed(folder);
            string full = Inside(f, rel, false);
            bool gz = gunzip || full.EndsWith(".gz", StringComparison.OrdinalIgnoreCase);
            if (!gz && grep == null && since <= 0 && after < 0) return LogTail(f, full, rel, tail);
            Regex re = null;
            if (grep != null)
            {
                try { re = new Regex(grep, RegexOptions.CultureInvariant, TimeSpan.FromSeconds(1)); }
                catch (ArgumentException ex) { throw new CollectRefusal("that isn't a regular expression (" + ex.Message + ")", "bad"); }
            }
            DateTime? from = since > 0 ? (DateTime?)DateTime.UtcNow.AddMinutes(-since) : null;
            var kept = new Queue<string>();
            long keptChars = 0, matched = 0, lines = 0, end = -1, scanned = 0;
            bool cut = false, rotated = false, sawTime = false, keepNext = from == null;
            var clock = Stopwatch.StartNew();
            var info = new FileInfo(full);
            using (var fs = OpenShared(full))
            {
                long size = fs.Length;
                Stream source;
                if (gz) source = new GZipStream(fs, CompressionMode.Decompress);
                else
                {
                    if (after > size) { rotated = true; after = 0; }
                    long start = Math.Max(0, after);
                    fs.Seek(start, SeekOrigin.Begin);
                    end = size;
                    source = new Limited(fs, size - start);
                }
                using (var reader = new StreamReader(source, new UTF8Encoding(false), true, 1 << 16))
                {
                    string line;
                    while ((line = reader.ReadLine()) != null)
                    {
                        scanned += line.Length + 1;
                        lines++;
                        if ((gz && scanned > GunzipMax) || scanned > ScanMaxBytes || clock.ElapsedMilliseconds > 20000) { cut = true; break; }
                        if (from != null)
                        {
                            var t = LineTime(line);
                            if (t.HasValue) { sawTime = true; keepNext = t.Value >= from.Value; }
                            if (!keepNext) continue;
                        }
                        if (re != null)
                        {
                            bool hit;
                            try { hit = re.IsMatch(line); } catch (RegexMatchTimeoutException) { hit = false; }
                            if (!hit) continue;
                        }
                        matched++;
                        kept.Enqueue(line);
                        keptChars += line.Length + 1;
                        while (kept.Count > tail || keptChars > TextMaxChars) { keptChars -= kept.Dequeue().Length + 1; cut = true; }
                    }
                }
            }
            var d = new Dictionary<string, object>();
            d["folder"] = f.Name;
            d["path"] = NormPath(rel);
            d["size"] = info.Length;
            d["modified"] = Ms(info.LastWriteTimeUtc);
            d["text"] = kept.Count > 0 ? string.Join("\n", kept) + "\n" : "";
            d["lines"] = kept.Count;
            d["matched"] = matched;
            d["read"] = lines;
            d["cut"] = cut;
            if (gz) d["gunzipped"] = true;
            if (end >= 0) d["end"] = end;
            if (rotated) d["rotated"] = true;
            if (from != null && !sawTime) d["noTimes"] = true;
            return d;
        }

        // ------------------------------------------------------------------ processes, services, counters, system

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        struct ProcessEntry32
        {
            public uint Size, Usage, ProcessId;
            public IntPtr DefaultHeapId;
            public uint ModuleId, Threads, ParentProcessId;
            public int PriClassBase;
            public uint Flags;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string ExeFile;
        }
        [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool Process32FirstW(IntPtr snap, ref ProcessEntry32 e);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool Process32NextW(IntPtr snap, ref ProcessEntry32 e);
        [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr process, int infoClass, IntPtr info, int length, out int returned);
        [DllImport("shell32.dll", SetLastError = true)] static extern IntPtr CommandLineToArgvW([MarshalAs(UnmanagedType.LPWStr)] string cmd, out int count);
        [DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr mem);
        [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool QueryFullProcessImageNameW(IntPtr process, int flags, StringBuilder name, ref int size);
        [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr h);

        static Dictionary<int, uint[]> ParentsAndThreads()
        {
            var map = new Dictionary<int, uint[]>();
            IntPtr snap = CreateToolhelp32Snapshot(0x2, 0);
            if (snap == IntPtr.Zero || snap == new IntPtr(-1)) return map;
            try
            {
                var e = new ProcessEntry32();
                e.Size = (uint)Marshal.SizeOf(typeof(ProcessEntry32));
                if (Process32FirstW(snap, ref e))
                    do { map[(int)e.ProcessId] = new[] { e.ParentProcessId, e.Threads }; } while (Process32NextW(snap, ref e));
            }
            finally { CloseHandle(snap); }
            return map;
        }

        static string ImagePath(int pid)
        {
            IntPtr h = OpenProcess(0x1000, false, pid);
            if (h == IntPtr.Zero) return null;
            try
            {
                var sb = new StringBuilder(1024);
                int n = sb.Capacity;
                return QueryFullProcessImageNameW(h, 0, sb, ref n) ? sb.ToString(0, n) : null;
            }
            finally { CloseHandle(h); }
        }

        static string CommandLineOf(int pid)
        {
            IntPtr h = OpenProcess(0x1000, false, pid);
            if (h == IntPtr.Zero) return null;
            IntPtr buf = IntPtr.Zero;
            try
            {
                int size = 8192, got;
                for (int attempt = 0; attempt < 3; attempt++)
                {
                    buf = Marshal.AllocHGlobal(size);
                    int status = NtQueryInformationProcess(h, 60, buf, size, out got);
                    if (status == 0)
                    {
                        int len = Marshal.ReadInt16(buf) & 0xffff;
                        IntPtr text = Marshal.ReadIntPtr(buf, IntPtr.Size == 8 ? 8 : 4);
                        return len > 0 && text != IntPtr.Zero ? Marshal.PtrToStringUni(text, len / 2) : null;
                    }
                    Marshal.FreeHGlobal(buf);
                    buf = IntPtr.Zero;
                    if (status != unchecked((int)0xC0000004) || got <= size || got > 1 << 20) return null;
                    size = got;
                }
                return null;
            }
            catch { return null; }
            finally
            {
                if (buf != IntPtr.Zero) Marshal.FreeHGlobal(buf);
                CloseHandle(h);
            }
        }

        // The command line's flags without their values (a password after "=" never goes), as the Windows app.
        static readonly string[] KeptValues = { "--type", "--utility-sub-type" };

        static string[] FlagsOf(string cmd)
        {
            if (string.IsNullOrEmpty(cmd)) return null;
            int n;
            IntPtr argv = CommandLineToArgvW(cmd, out n);
            if (argv == IntPtr.Zero) return null;
            var flags = new List<string>();
            try
            {
                for (int i = 1; i < n && flags.Count < 40; i++)
                {
                    string a = Marshal.PtrToStringUni(Marshal.ReadIntPtr(argv, i * IntPtr.Size)) ?? "";
                    if (!a.StartsWith("-") || a.Length < 2) continue;
                    int cut = a.IndexOfAny(new[] { '=', ':' });
                    string name = cut > 0 ? a.Substring(0, cut) : a;
                    if (cut > 0 && KeptValues.Contains(name, StringComparer.OrdinalIgnoreCase)) name = a;
                    flags.Add(name.Length > 80 ? name.Substring(0, 80) : name);
                }
            }
            finally { LocalFree(argv); }
            return flags.ToArray();
        }

        static string VersionOf(string path)
        {
            if (string.IsNullOrEmpty(path)) return null;
            try
            {
                var info = FileVersionInfo.GetVersionInfo(path);
                string v = (info.ProductVersion ?? info.FileVersion ?? "").Trim();
                return v.Length == 0 ? null : v.Length > 40 ? v.Substring(0, 40) : v;
            }
            catch { return null; }
        }

        static double? CpuSeconds(Process p) { try { return p.TotalProcessorTime.TotalSeconds; } catch { return null; } }

        static Dictionary<string, object> ProcessList(string filter, int sample)
        {
            Func<Process, bool> wanted = p => { try { return string.IsNullOrEmpty(filter) || p.ProcessName.IndexOf(filter, StringComparison.OrdinalIgnoreCase) >= 0; } catch { return false; } };
            Dictionary<int, double> before = null;
            var clock = Stopwatch.StartNew();
            if (sample > 0)
            {
                before = new Dictionary<int, double>();
                foreach (var p in Process.GetProcesses())
                    using (p) { if (wanted(p)) { var c = CpuSeconds(p); if (c.HasValue) before[p.Id] = c.Value; } }
                clock.Restart();
                Thread.Sleep(sample * 1000);
            }
            double seconds = clock.Elapsed.TotalSeconds;
            var tree = ParentsAndThreads();
            var list = new List<Dictionary<string, object>>();
            foreach (var p in Process.GetProcesses())
            {
                using (p)
                {
                    try
                    {
                        if (!wanted(p)) continue;
                        var d = new Dictionary<string, object>();
                        d["name"] = p.ProcessName;
                        d["pid"] = p.Id;
                        uint[] pt;
                        if (tree.TryGetValue(p.Id, out pt)) { d["parent"] = (int)pt[0]; d["threads"] = (int)pt[1]; }
                        long priv = 0, ws = 0;
                        try { priv = p.PrivateMemorySize64; } catch { }
                        try { ws = p.WorkingSet64; } catch { }
                        d["memory"] = priv;
                        d["workingSet"] = ws;
                        var cpu = CpuSeconds(p);
                        d["cpu"] = cpu.HasValue ? (object)Math.Round(cpu.Value, 1) : null;
                        double was;
                        if (before != null && cpu.HasValue && before.TryGetValue(p.Id, out was) && seconds > 0) d["cpuPercent"] = Math.Round((cpu.Value - was) / seconds * 100, 1);
                        try { d["started"] = Ms(p.StartTime); } catch { d["started"] = null; }
                        string path = ImagePath(p.Id);
                        d["path"] = path;
                        string version = VersionOf(path);
                        if (version != null) d["version"] = version;
                        try { d["session"] = p.SessionId; } catch { }
                        var flags = FlagsOf(CommandLineOf(p.Id));
                        if (flags != null && flags.Length > 0) d["flags"] = flags;
                        list.Add(d);
                    }
                    catch { }
                }
            }
            var o = new Dictionary<string, object>();
            o["processes"] = (before != null
                ? list.OrderByDescending(x => x.ContainsKey("cpuPercent") ? (double)x["cpuPercent"] : -1)
                : list.OrderByDescending(x => (long)x["memory"])).Cast<object>().ToArray();
            if (before != null) o["sample"] = Math.Round(seconds, 1);
            o["threads"] = Environment.ProcessorCount;
            o["commandLines"] = false;
            return o;
        }

        static string StatusName(ServiceControllerStatus s)
        {
            switch (s)
            {
                case ServiceControllerStatus.Running: return "running";
                case ServiceControllerStatus.Stopped: return "stopped";
                case ServiceControllerStatus.Paused: return "paused";
                case ServiceControllerStatus.StartPending: return "starting";
                case ServiceControllerStatus.StopPending: return "stopping";
                case ServiceControllerStatus.PausePending: return "pausing";
                case ServiceControllerStatus.ContinuePending: return "resuming";
            }
            return s.ToString().ToLowerInvariant();
        }

        static string ServiceExe(string name)
        {
            try
            {
                using (var k = Microsoft.Win32.Registry.LocalMachine.OpenSubKey(@"SYSTEM\CurrentControlSet\Services\" + name))
                {
                    string raw = k != null ? k.GetValue("ImagePath") as string : null;
                    if (string.IsNullOrEmpty(raw)) return null;
                    raw = Environment.ExpandEnvironmentVariables(raw.Trim());
                    if (raw.StartsWith("\"")) { int end = raw.IndexOf('"', 1); return end > 1 ? raw.Substring(1, end - 1) : null; }
                    int exe = raw.IndexOf(".exe", StringComparison.OrdinalIgnoreCase);
                    string path = exe > 0 ? raw.Substring(0, exe + 4) : raw;
                    if (path.StartsWith(@"\SystemRoot\", StringComparison.OrdinalIgnoreCase)) path = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Windows), path.Substring(12));
                    if (path.StartsWith(@"System32\", StringComparison.OrdinalIgnoreCase)) path = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Windows), path);
                    return path;
                }
            }
            catch { return null; }
        }

        static Dictionary<string, object> Services(string filter)
        {
            var list = new List<Dictionary<string, object>>();
            foreach (var s in ServiceController.GetServices())
            {
                using (s)
                {
                    try
                    {
                        if (!string.IsNullOrEmpty(filter) && s.ServiceName.IndexOf(filter, StringComparison.OrdinalIgnoreCase) < 0
                            && s.DisplayName.IndexOf(filter, StringComparison.OrdinalIgnoreCase) < 0) continue;
                        var d = new Dictionary<string, object>();
                        d["name"] = s.ServiceName;
                        d["display"] = s.DisplayName;
                        d["status"] = StatusName(s.Status);
                        try { d["start"] = s.StartType.ToString().ToLowerInvariant(); } catch { d["start"] = null; }
                        string exe = ServiceExe(s.ServiceName);
                        if (exe != null) { d["path"] = exe; string v = VersionOf(exe); if (v != null) d["version"] = v; }
                        list.Add(d);
                    }
                    catch { }
                }
            }
            var o = new Dictionary<string, object>();
            o["services"] = list.OrderBy(x => (string)x["name"], StringComparer.OrdinalIgnoreCase).Cast<object>().ToArray();
            return o;
        }

        static readonly Regex CounterPath = new Regex(@"^\\([^\\(]+)(?:\(([^)]*)\))?\\(.+)$");

        static Regex Wildcard(string pattern) { return new Regex("^" + Regex.Escape(pattern).Replace("\\*", ".*").Replace("\\?", ".") + "$", RegexOptions.IgnoreCase); }

        static Dictionary<string, object> Counters(List<string> paths, int sample)
        {
            var parsed = new List<KeyValuePair<string, Match>>();
            foreach (var path in paths)
            {
                var m = CounterPath.Match(path ?? "");
                if (!m.Success) throw new CollectRefusal("that isn't a counter's path: " + path + " (like \\Memory\\Available MBytes)", "bad");
                parsed.Add(new KeyValuePair<string, Match>(path, m));
            }
            var categories = parsed.Select(x => x.Value.Groups[1].Value.Trim()).Distinct(StringComparer.OrdinalIgnoreCase).ToList();
            var first = new Dictionary<string, InstanceDataCollectionCollection>(StringComparer.OrdinalIgnoreCase);
            var errors = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            foreach (var c in categories)
            {
                try { first[c] = new PerformanceCounterCategory(c).ReadCategory(); }
                catch (Exception ex) { errors[c] = ex is InvalidOperationException ? "no such counter category here" : ex.Message; }
            }
            Thread.Sleep(Math.Max(1, sample) * 1000);
            var second = new Dictionary<string, InstanceDataCollectionCollection>(StringComparer.OrdinalIgnoreCase);
            foreach (var c in first.Keys.ToList())
            {
                try { second[c] = new PerformanceCounterCategory(c).ReadCategory(); }
                catch (Exception ex) { errors[c] = ex.Message; }
            }
            var results = new List<object>();
            foreach (var item in parsed)
            {
                var r = new Dictionary<string, object>();
                r["path"] = item.Key;
                string cat = item.Value.Groups[1].Value.Trim(), inst = item.Value.Groups[2].Success ? item.Value.Groups[2].Value : null, counter = item.Value.Groups[3].Value.Trim();
                string why;
                if (errors.TryGetValue(cat, out why)) { r["error"] = why; results.Add(r); continue; }
                InstanceDataCollectionCollection a, b;
                if (!first.TryGetValue(cat, out a) || !second.TryGetValue(cat, out b)) { r["error"] = "not read"; results.Add(r); continue; }
                string key = null;
                foreach (string k in b.Keys) if (string.Equals(k, counter, StringComparison.OrdinalIgnoreCase)) { key = k; break; }
                if (key == null) { r["error"] = "no counter named " + counter + " in " + cat; results.Add(r); continue; }
                InstanceDataCollection da = a.Contains(key) ? a[key] : null, db = b[key];
                var like = inst == null ? null : Wildcard(inst);
                var values = new List<object>();
                foreach (string i in db.Keys)
                {
                    if (like != null && !like.IsMatch(i)) continue;
                    if (values.Count >= 3000) break;
                    InstanceData s1 = db[i], s0 = da != null && da.Contains(i) ? da[i] : null;
                    float v;
                    try { v = s0 != null ? CounterSample.Calculate(s0.Sample, s1.Sample) : CounterSample.Calculate(s1.Sample); } catch { continue; }
                    var x = new Dictionary<string, object>();
                    x["instance"] = i == "systemdiagnosticsperfcounterlibsingleinstance" ? "" : i;
                    x["value"] = Math.Round((double)v, 3);
                    values.Add(x);
                }
                r["values"] = values.ToArray();
                results.Add(r);
            }
            var o = new Dictionary<string, object>();
            o["counters"] = results.ToArray();
            o["sample"] = Math.Max(1, sample);
            return o;
        }

        static Dictionary<string, object> SystemInfo()
        {
            var d = new Dictionary<string, object>();
            d["computer"] = Machine.Name;
            d["user"] = "SYSTEM (Beam's work agent)";
            var os = new Dictionary<string, object>();
            os["name"] = Status.WindowsName();
            os["version"] = Environment.OSVersion.Version.ToString();
            d["os"] = os;
            d["bootedAt"] = Ms(DateTime.UtcNow.AddMilliseconds(-(double)Native.GetTickCount64()));
            var cpu = new Dictionary<string, object>();
            try
            {
                using (var k = Microsoft.Win32.Registry.LocalMachine.OpenSubKey(@"HARDWARE\DESCRIPTION\System\CentralProcessor\0"))
                    cpu["name"] = k != null ? ((k.GetValue("ProcessorNameString") as string) ?? "").Trim() : null;
            }
            catch { }
            cpu["threads"] = Environment.ProcessorCount;
            d["cpu"] = cpu;
            var h = Health.Memory();
            if (h != null)
            {
                var mem = new Dictionary<string, object>();
                long total = Convert.ToInt64(h["total"]), used = Convert.ToInt64(h["used"]);
                mem["total"] = total;
                mem["free"] = Math.Max(0, total - used);
                d["memory"] = mem;
            }
            var disks = new List<object>();
            foreach (var drive in DriveInfo.GetDrives())
            {
                try
                {
                    if (drive.DriveType != DriveType.Fixed || !drive.IsReady) continue;
                    var x = new Dictionary<string, object>();
                    x["name"] = drive.Name.TrimEnd('\\');
                    x["label"] = drive.VolumeLabel;
                    x["format"] = drive.DriveFormat;
                    x["total"] = drive.TotalSize;
                    x["free"] = drive.AvailableFreeSpace;
                    disks.Add(x);
                }
                catch { }
            }
            d["disks"] = disks.ToArray();
            d["timeZone"] = TimeZoneInfo.Local.Id;
            d["beam"] = "work agent " + Version.Text;
            return d;
        }
    }

    // A stream that ends after `left` bytes of another (a file read up to its size when opened).
    sealed class Limited : Stream
    {
        readonly Stream inner;
        long left;
        public Limited(Stream inner, long left) { this.inner = inner; this.left = Math.Max(0, left); }
        public override int Read(byte[] buffer, int offset, int count)
        {
            if (left <= 0) return 0;
            int n = inner.Read(buffer, offset, (int)Math.Min(count, left));
            left -= n;
            return n;
        }
        public override bool CanRead { get { return true; } }
        public override bool CanSeek { get { return false; } }
        public override bool CanWrite { get { return false; } }
        public override long Length { get { throw new NotSupportedException(); } }
        public override long Position { get { throw new NotSupportedException(); } set { throw new NotSupportedException(); } }
        public override void Flush() { }
        public override long Seek(long offset, SeekOrigin origin) { throw new NotSupportedException(); }
        public override void SetLength(long value) { throw new NotSupportedException(); }
        public override void Write(byte[] buffer, int offset, int count) { throw new NotSupportedException(); }
    }
}
