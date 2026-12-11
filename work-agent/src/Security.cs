// (1.6.0, Beam 1.54) What the building's hub checks on its own server, read here for every work PC (its chat, 2026-12-09:
// the same checks on every PC as on the server it runs on): remote-access tools installed or running, services and
// scheduled tasks that are new since the agent's first look, Windows Update (updates waiting, since when, the last
// install, a restart for them) and BitLocker on each fixed drive. Data only: the hub judges it and alerts (no findings
// here, so the user doesn't get both). Read only, as SYSTEM: nothing is changed. A command's arguments are never sent
// or kept (they can hold passwords): only its program's path and flags worked out from them here.
//   health.remoteTools  [{ name, version?, running }]
//   health.services     { total, added: [{ name, display?, start?, run, flags?, account?, at }], more? }
//   health.tasks        { total, added: [{ name (its path), start?, run, flags?, account?, at }], more? }
//   health.updates      { pending, pendingSince?, lastInstalled?, rebootRequired, checkedAt, searchedAt? }
//   health.bitlocker    [{ drive, protection: on|off|suspended|unknown, encrypted }]
// The first look is the baseline (%ProgramData%\BeamWork\security.json): what is new after it is listed for 30 days,
// 20 at most (the ones that look wrong first, then the newest).
// (1.6.1, Windows app 1.42) Compiled into the Windows app too (windows\src\WorkHealth.cs gives it Log, Json, Config.Dir,
// Agent.TestMode), where it runs as the signed-in user: scheduled tasks then come from Task Scheduler's own list and
// BitLocker from the drive property Explorer shows. Keep it free of anything only the agent has.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Management;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.ServiceProcess;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Xml;
using Microsoft.Win32;

namespace BeamWork
{
    static partial class Security
    {
        static readonly object gate = new object();
        static readonly TimeSpan ScanEvery = TimeSpan.FromMinutes(15), BitLockerEvery = TimeSpan.FromMinutes(30), UpdatesEvery = TimeSpan.FromHours(6);
        const long KeepNewMs = 30L * 86400000;
        const int ListMax = 20;
        static DateTime scannedAt = DateTime.MinValue, bitlockerAt = DateTime.MinValue;
        static List<Svc> services;
        static List<TaskInfo> tasks;
        static List<Installed> installed;
        static List<Dictionary<string, object>> bitlocker;
        static Dictionary<string, object> updates;
        static Thread updatesThread;
        static readonly HashSet<string> said = new HashSet<string>();

        sealed class Svc { public string Name, Display, Start, Run, Account, Image, Exe; public string[] Flags; }
        sealed class TaskInfo { public string Name, Start, Run, Account; public string[] Flags; }
        sealed class Installed { public string Name, Version, Publisher, Date; public bool Hidden; }

        static long NowMs() { return (long)(DateTime.UtcNow - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds; }
        static long Ms(DateTime t) { return (long)(DateTime.SpecifyKind(t, DateTimeKind.Utc) - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds; }

        static void Part(string name, Action read)
        {
            try { read(); }
            catch (Exception ex) { if (said.Add(name)) Log.Write("Security: couldn't read " + name + " (" + ex.GetType().Name + ": " + ex.Message + ")"); }
        }

        // Into the health report (Health.Read, every 5 minutes): the scans every 15 minutes, BitLocker every 30, Windows
        // Update on its own thread every 6 hours (never waited for here). save: the baseline is kept (not by a look
        // from the command line, unless in test mode).
        public static void AddTo(Dictionary<string, object> h, bool save, bool waitForUpdates)
        {
            lock (gate)
            {
                TimeSpan every = Agent.TestMode ? TimeSpan.FromSeconds(3) : ScanEvery; // (tests: a change shows at once)
                if (DateTime.UtcNow - scannedAt >= every || services == null)
                {
                    scannedAt = DateTime.UtcNow;
                    Part("services", () => services = ReadServices());
                    Part("scheduled tasks", () => tasks = ReadTasks());
                    Part("installed programs", () => installed = ReadInstalled());
                    Part("autostart", () => autostart = ReadAutostart()); // (1.7.0)
                    Part("accounts", () => accounts = ReadAccounts());
                }
                if (DateTime.UtcNow - bitlockerAt >= (Agent.TestMode ? every : BitLockerEvery))
                {
                    bitlockerAt = DateTime.UtcNow;
                    Part("BitLocker", () => bitlocker = ReadBitLocker());
                    Part("firewall, SMBv1, hosts, root certificates", () => hardening = ReadHardening()); // (1.7.0)
                }
                var state = State.Load();
                bool changed = false;
                Part("remote tools", () => h["remoteTools"] = RemoteTools().ToArray());
                if (services != null) h["services"] = Added("services", services.Select(s => new KeyValuePair<string, object>(s.Name, s)), state, ref changed);
                if (tasks != null) h["tasks"] = Added("tasks", tasks.Select(t => new KeyValuePair<string, object>(t.Name, t)), state, ref changed);
                if (bitlocker != null) h["bitlocker"] = bitlocker.ToArray();
                // (1.7.0, Beam 1.55: the hub's second list) network settings, what starts by itself, local accounts, installed
                // programs, firewall / SMBv1 / hosts / root certificates; Windows' sign-ins (Logons.cs; SYSTEM only)
                Part("network", () => h["network"] = Network());
                if (autostart != null) h["autostart"] = Added("autostart", autostart.Select(a => KV(AutostartKey(a), a)), state, ref changed, AutostartGone);
                if (accounts != null) h["accounts"] = accounts;
                if (installed != null) h["programs"] = Programs(state, ref changed);
                if (hardening != null) h["security"] = Hardening(state, ref changed);
                Part("sign-ins", () => { var l = Logons.Read(save); if (l != null) h["logons"] = l; });
                Part("remote sessions", () => h["remoteSessions"] = RemoteSessionsNow()); // (1.8.0) through remote tools, 24 h
                if (waitForUpdates) Part("Windows Update", () => updates = ReadUpdates(state, ref changed));
                else StartUpdates();
                if (updates != null) h["updates"] = updates;
                if (changed && save) state.Save();
            }
        }

        // ---- the baseline and what is new after it

        sealed class State
        {
            public Dictionary<string, Dictionary<string, long>> Seen = new Dictionary<string, Dictionary<string, long>>();
            public Dictionary<string, long> Since = new Dictionary<string, long>();
            static string FilePath { get { return Path.Combine(Config.Dir, "security.json"); } }

            public Dictionary<string, long> Of(string kind)
            {
                Dictionary<string, long> d;
                if (!Seen.TryGetValue(kind, out d)) Seen[kind] = d = new Dictionary<string, long>(StringComparer.OrdinalIgnoreCase);
                return d;
            }

            public static State Load()
            {
                var s = new State();
                try
                {
                    if (!File.Exists(FilePath)) return s;
                    var d = Json.ParseObject(File.ReadAllText(FilePath, Encoding.UTF8));
                    var since = Json.Obj(Json.Get(d, "since"));
                    if (since != null) foreach (var kv in since) s.Since[kv.Key] = Json.Long(since, kv.Key, 0);
                    var seen = Json.Obj(Json.Get(d, "seen"));
                    if (seen != null)
                        foreach (var kind in seen)
                        {
                            var m = Json.Obj(kind.Value);
                            if (m == null) continue;
                            var to = s.Of(kind.Key);
                            foreach (var kv in m) to[kv.Key] = Json.Long(m, kv.Key, 0);
                        }
                }
                catch (Exception ex) { Log.Write("Security: security.json couldn't be read, starting over (" + ex.Message + ")"); }
                return s;
            }

            public void Save()
            {
                try
                {
                    var d = new Dictionary<string, object>();
                    d["since"] = Since.ToDictionary(kv => kv.Key, kv => (object)kv.Value);
                    d["seen"] = Seen.ToDictionary(kv => kv.Key, kv => (object)kv.Value.ToDictionary(x => x.Key, x => (object)x.Value));
                    Directory.CreateDirectory(Config.Dir);
                    string file = FilePath, tmp = file + ".tmp";
                    File.WriteAllText(tmp, Json.Stringify(d), new UTF8Encoding(false));
                    if (File.Exists(file)) File.Replace(tmp, file, null); else File.Move(tmp, file);
                }
                catch (Exception ex) { if (said.Add("save")) Log.Write("Security: security.json couldn't be written (" + ex.Message + ")"); }
            }
        }

        // { total, added, removed, more? }: added = each one present now, first seen after the first look and in the last 30
        // days; (1.7.0) removed = each one gone in the last 30 days (removedOf describes it by its key: it isn't there to read).
        static Dictionary<string, object> Added(string kind, IEnumerable<KeyValuePair<string, object>> now, State state, ref bool changed, Func<string, Dictionary<string, object>> removedOf = null)
        {
            var seen = state.Of(kind);
            var gone = state.Of(kind + "-gone");
            long t = NowMs();
            bool first = !state.Since.ContainsKey(kind);
            if (first) { state.Since[kind] = t; changed = true; Log.Write("Security: the first look at its " + kind + " is the baseline"); }
            var present = new Dictionary<string, object>(StringComparer.OrdinalIgnoreCase);
            foreach (var kv in now) present[kv.Key] = kv.Value;
            var fresh = new List<string>();
            foreach (var name in present.Keys)
                if (!seen.ContainsKey(name)) { seen[name] = first ? 0 : t; changed = true; if (!first) fresh.Add(name); }
            if (fresh.Count > 0) Log.Write("Security: new " + kind + ": " + string.Join(", ", fresh.Take(10)) + (fresh.Count > 10 ? " and " + (fresh.Count - 10) + " more" : ""));
            // what came and went again more than 30 days ago is forgotten (back again: new again); the baseline's are kept
            foreach (var name in seen.Where(kv => kv.Value > 0 && t - kv.Value > KeepNewMs && !present.ContainsKey(kv.Key)).Select(kv => kv.Key).ToList()) { seen.Remove(name); changed = true; }
            // (1.7.0) what went: when it went, for 30 days (back again: no longer gone)
            foreach (var name in seen.Keys.Where(k => !present.ContainsKey(k) && !gone.ContainsKey(k)).ToList()) { gone[name] = t; changed = true; }
            foreach (var name in gone.Keys.Where(k => present.ContainsKey(k) || t - gone[k] > KeepNewMs || !seen.ContainsKey(k)).ToList()) { gone.Remove(name); changed = true; }
            var list = present.Where(kv => seen[kv.Key] > 0 && t - seen[kv.Key] <= KeepNewMs)
                .Select(kv => Describe(kv.Value, seen[kv.Key]))
                .OrderByDescending(x => LooksWrong(x)).ThenByDescending(x => (long)x["at"]).ToList();
            var d = new Dictionary<string, object>();
            d["total"] = present.Count;
            d["added"] = list.Take(ListMax).ToArray();
            d["removed"] = gone.OrderByDescending(kv => kv.Value).Take(ListMax).Select(kv =>
            {
                var r = removedOf != null ? removedOf(kv.Key) : new Dictionary<string, object> { { "name", Cut(kv.Key, 256) } };
                r["at"] = kv.Value;
                return (object)r;
            }).ToArray();
            if (list.Count > ListMax) d["more"] = list.Count - ListMax;
            return d;
        }

        // (1.7.0) An entry of the newer kinds (autostart, root certificates, programs): its fields as reported.
        sealed class Item { public Dictionary<string, object> Fields = new Dictionary<string, object>(); }

        static KeyValuePair<string, object> KV(string key, object o) { return new KeyValuePair<string, object>(key, o); }

        static Dictionary<string, object> Describe(object o, long at)
        {
            var d = new Dictionary<string, object>();
            var s = o as Svc;
            if (s != null)
            {
                d["name"] = Cut(s.Name, 256);
                string display = Display(s.Display);
                if (display.Length > 0 && display != s.Name) d["display"] = Cut(display, 100);
                if (s.Start != null) d["start"] = s.Start;
                d["run"] = Cut(s.Run, 260);
                if (s.Flags.Length > 0) d["flags"] = s.Flags;
                if (!string.IsNullOrEmpty(s.Account)) d["account"] = Cut(s.Account, 100);
            }
            var k = o as TaskInfo;
            if (k != null)
            {
                d["name"] = Cut(k.Name, 256);
                if (k.Start != null) d["start"] = k.Start;
                d["run"] = Cut(k.Run, 260);
                if (k.Flags.Length > 0) d["flags"] = k.Flags;
                if (!string.IsNullOrEmpty(k.Account)) d["account"] = Cut(k.Account, 100);
            }
            var it = o as Item;
            if (it != null) foreach (var kv in it.Fields) d[kv.Key] = kv.Value;
            d["at"] = at;
            return d;
        }

        // The hub's own rule for what it pushes: a program outside Windows and Program Files, or flagged. (Entries without
        // a program, a certificate or an installed program: by time only.)
        static bool LooksWrong(Dictionary<string, object> d)
        {
            if (!d.ContainsKey("run")) return false;
            string run = (string)d["run"];
            return d.ContainsKey("flags") || !InPlace(run);
        }

        static readonly string[] Places = new[] {
            Environment.GetFolderPath(Environment.SpecialFolder.Windows),
            Environment.GetEnvironmentVariable("ProgramFiles"), Environment.GetEnvironmentVariable("ProgramFiles(x86)"), Environment.GetEnvironmentVariable("ProgramW6432"),
        }.Where(p => !string.IsNullOrEmpty(p)).Select(p => p.TrimEnd('\\') + "\\").ToArray();

        static bool InPlace(string run) { return !string.IsNullOrEmpty(run) && Places.Any(p => run.StartsWith(p, StringComparison.OrdinalIgnoreCase)); }

        static string Cut(string s, int max) { s = s ?? ""; return s.Length > max ? s.Substring(0, max) : s; }

        // ---- a command line: its program (never its arguments) and what its arguments say

        static readonly Regex Encoded = new Regex(@"(^|\s)[-/](e|ec|en|enc\w*)(\s|$)|encodedcommand", RegexOptions.IgnoreCase);
        static readonly Regex Download = new Regex(@"https?://|download(string|file|data)\b|invoke-webrequest|(^|[\s;|&('""])iwr(\s|$)|\bcurl(\.exe)?\b|\bwget(\.exe)?\b|bitsadmin|start-bitstransfer|net\.webclient|invoke-restmethod|urlcache", RegexOptions.IgnoreCase);
        static readonly Regex Script = new Regex(@"frombase64|(^|[\s;|&('""])iex(\s|\(|$)|invoke-expression", RegexOptions.IgnoreCase);
        static readonly Regex Hidden = new Regex(@"(^|\s)[-/]w[a-z]*\s+(hidden|1)(\s|$)", RegexOptions.IgnoreCase);

        static string[] Flags(string commandLine)
        {
            string c = commandLine ?? "";
            var f = new List<string>();
            if (Encoded.IsMatch(c) && (c.IndexOf("powershell", StringComparison.OrdinalIgnoreCase) >= 0 || c.IndexOf("pwsh", StringComparison.OrdinalIgnoreCase) >= 0 || Regex.IsMatch(c, @"[-/]enc", RegexOptions.IgnoreCase))) f.Add("encoded");
            if (Download.IsMatch(c)) f.Add("download");
            if (Script.IsMatch(c)) f.Add("script");
            if (Hidden.IsMatch(c)) f.Add("hidden");
            return f.ToArray();
        }

        // "C:\Program Files\X\x.exe" -k a  /  C:\Windows\system32\svchost.exe -k netsvcs  /  \SystemRoot\...  ->  { program, arguments }
        static void Split(string line, out string exe, out string args)
        {
            string s = (line ?? "").Trim();
            if (s.StartsWith("\"", StringComparison.Ordinal))
            {
                int end = s.IndexOf('"', 1);
                exe = end > 0 ? s.Substring(1, end - 1) : s.Substring(1);
                args = end > 0 ? s.Substring(end + 1).Trim() : "";
            }
            else
            {
                var m = Regex.Match(s, @"^.*?\.(exe|com|bat|cmd)(?=\s|$)", RegexOptions.IgnoreCase);
                if (m.Success) { exe = m.Value; args = s.Substring(m.Length).Trim(); }
                else { int sp = s.IndexOf(' '); exe = sp > 0 ? s.Substring(0, sp) : s; args = sp > 0 ? s.Substring(sp + 1).Trim() : ""; }
            }
            exe = Full(exe);
        }

        static readonly string Windows = Environment.GetFolderPath(Environment.SpecialFolder.Windows), System32 = Environment.SystemDirectory;
        static readonly string[] MachineVars = { "windir", "SystemRoot", "SystemDrive", "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432", "ProgramData", "CommonProgramFiles", "CommonProgramFiles(x86)", "CommonProgramW6432", "ALLUSERSPROFILE" };

        // A program's whole path: machine-wide variables only (a user's own would expand to SYSTEM's here), \SystemRoot\,
        // \??\, a bare name found in System32 or Windows.
        static string Full(string p)
        {
            string s = (p ?? "").Trim().Trim('"');
            s = Regex.Replace(s, @"%([^%]+)%", m => { string n = m.Groups[1].Value; string v = MachineVars.Any(x => string.Equals(x, n, StringComparison.OrdinalIgnoreCase)) ? Environment.GetEnvironmentVariable(n) : null; return string.IsNullOrEmpty(v) ? m.Value : v; });
            if (s.StartsWith(@"\??\", StringComparison.Ordinal)) s = s.Substring(4);
            if (s.StartsWith(@"\SystemRoot\", StringComparison.OrdinalIgnoreCase)) s = Path.Combine(Windows, s.Substring(12));
            else if (s.StartsWith(@"System32\", StringComparison.OrdinalIgnoreCase) || s.StartsWith(@"SysWOW64\", StringComparison.OrdinalIgnoreCase)) s = Path.Combine(Windows, s);
            if (s.Length > 0 && s.IndexOf('\\') < 0 && s.IndexOf('/') < 0)
            {
                // as Windows finds it: System32, Windows, then the machine's PATH (powershell.exe)
                string machinePath = "";
                try { machinePath = Environment.GetEnvironmentVariable("PATH", EnvironmentVariableTarget.Machine) ?? ""; } catch { }
                foreach (var dir in new[] { System32, Windows }.Concat(machinePath.Split(';').Select(x => Full(x.Trim())).Where(x => x.Length > 2 && Path.IsPathRooted(x))))
                    foreach (var name in new[] { s, s + ".exe" })
                        try { if (File.Exists(Path.Combine(dir, name))) return Path.Combine(dir, name); } catch { }
            }
            return s;
        }

        // ---- services (Windows' own list in the registry: Win32 services, not drivers, not a signed-in user's copies)

        static List<Svc> ReadServices()
        {
            var list = new List<Svc>();
            using (var root = Registry.LocalMachine.OpenSubKey(@"SYSTEM\CurrentControlSet\Services"))
            {
                if (root == null) return list;
                foreach (string name in root.GetSubKeyNames())
                {
                    try
                    {
                        using (var k = root.OpenSubKey(name))
                        {
                            if (k == null) continue;
                            int type = Convert.ToInt32(k.GetValue("Type", 0), CultureInfo.InvariantCulture);
                            if ((type & 0x30) == 0 || (type & 0x80) != 0) continue; // not a Win32 service / a user's own instance
                            string image = k.GetValue("ImagePath") as string;
                            if (string.IsNullOrEmpty(image)) continue;
                            list.Add(Service(name, k.GetValue("DisplayName") as string, Convert.ToInt32(k.GetValue("Start", 3), CultureInfo.InvariantCulture),
                                Convert.ToInt32(k.GetValue("DelayedAutostart", 0), CultureInfo.InvariantCulture) == 1, image, k.GetValue("ObjectName") as string, () =>
                                {
                                    using (var p = k.OpenSubKey("Parameters")) return p == null ? null : p.GetValue("ServiceDll") as string;
                                }));
                        }
                    }
                    catch { }
                }
            }
            // (tests) more, from a file
            string extra = Agent.TestMode ? Environment.GetEnvironmentVariable("BEAMWORK_TEST_SERVICES") : null;
            if (!string.IsNullOrEmpty(extra) && File.Exists(extra))
                foreach (var o in (Json.Parse(File.ReadAllText(extra, Encoding.UTF8)) as object[]) ?? new object[0])
                {
                    var x = Json.Obj(o);
                    if (x == null || Json.Str(x, "name") == null) continue;
                    list.Add(Service(Json.Str(x, "name"), Json.Str(x, "display"), (int)Json.Long(x, "start", 3), false, Json.Str(x, "image") ?? "", Json.Str(x, "account"), () => Json.Str(x, "dll")));
                }
            return list;
        }

        static Svc Service(string name, string display, int start, bool delayed, string image, string account, Func<string> dll)
        {
            string exe, args;
            Split(image, out exe, out args);
            string run = exe;
            if (string.Equals(Path.GetFileName(exe), "svchost.exe", StringComparison.OrdinalIgnoreCase))
            {
                string d = null;
                try { d = dll(); } catch { }
                if (!string.IsNullOrEmpty(d)) run = Full(d); // what a shared service really runs
            }
            return new Svc
            {
                Name = name, Display = display ?? "", Image = image, Exe = exe, Run = run, Account = account,
                Start = start == 2 ? (delayed ? "delayed" : "auto") : start == 3 ? "manual" : start == 4 ? "disabled" : start == 0 ? "boot" : start == 1 ? "system" : null,
                Flags = Flags(exe + " " + args),
            };
        }

        [DllImport("shlwapi.dll", CharSet = CharSet.Unicode)] static extern int SHLoadIndirectString(string source, StringBuilder output, int size, IntPtr reserved);

        // "@%SystemRoot%\system32\x.dll,-100" -> its words
        static string Display(string s)
        {
            if (string.IsNullOrEmpty(s) || s[0] != '@') return s ?? "";
            try { var b = new StringBuilder(512); return SHLoadIndirectString(s, b, b.Capacity, IntPtr.Zero) == 0 ? b.ToString() : ""; }
            catch { return ""; }
        }

        // ---- scheduled tasks (their files in System32\Tasks: the hidden ones too; each read again only when it changed)

        static readonly Dictionary<string, KeyValuePair<DateTime, TaskInfo>> taskCache = new Dictionary<string, KeyValuePair<DateTime, TaskInfo>>(StringComparer.OrdinalIgnoreCase);

        static List<TaskInfo> ReadTasks()
        {
            string test = Agent.TestMode ? Environment.GetEnvironmentVariable("BEAMWORK_TEST_TASKS") : null;
            if (!string.IsNullOrEmpty(test)) return ReadTaskFiles(test);
            // (Windows app 1.42: not SYSTEM) the folder is administrators' only: Task Scheduler's own list instead, what
            // this account may see (234 of the tasks on Desktop)
            try { return ReadTaskFiles(Path.Combine(System32, "Tasks")); }
            catch (UnauthorizedAccessException) { return ReadTasksCom(); }
        }

        static List<TaskInfo> ReadTasksCom()
        {
            var list = new List<TaskInfo>();
            object svc = Activator.CreateInstance(Type.GetTypeFromProgID("Schedule.Service", true));
            Call(svc, "Connect");
            var folders = new Queue<object>();
            folders.Enqueue(Call(svc, "GetFolder", "\\"));
            while (folders.Count > 0 && list.Count < 5000)
            {
                object f = folders.Dequeue();
                try
                {
                    object ts = Call(f, "GetTasks", 1); // hidden ones too
                    int n = Convert.ToInt32(Get(ts, "Count"), CultureInfo.InvariantCulture);
                    for (int i = 1; i <= n; i++)
                        try
                        {
                            object t = Get(ts, "Item", i);
                            string path = Convert.ToString(Get(t, "Path"), CultureInfo.InvariantCulture) ?? "";
                            using (var r = XmlReader.Create(new StringReader(Convert.ToString(Get(t, "Xml"), CultureInfo.InvariantCulture) ?? ""), XmlSafe))
                            {
                                var doc = new XmlDocument { XmlResolver = null };
                                doc.Load(r);
                                list.Add(ParseTask(doc, path));
                            }
                        }
                        catch { }
                    object subs = Call(f, "GetFolders", 0);
                    int m = Convert.ToInt32(Get(subs, "Count"), CultureInfo.InvariantCulture);
                    for (int i = 1; i <= m; i++) try { folders.Enqueue(Get(subs, "Item", i)); } catch { }
                }
                catch { }
            }
            return list;
        }

        static readonly XmlReaderSettings XmlSafe = new XmlReaderSettings { DtdProcessing = DtdProcessing.Prohibit, XmlResolver = null };

        static List<TaskInfo> ReadTaskFiles(string root)
        {
            var list = new List<TaskInfo>();
            var present = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (string file in Directory.EnumerateFiles(root, "*", SearchOption.AllDirectories))
            {
                if (list.Count >= 5000) break;
                try
                {
                    DateTime mtime = File.GetLastWriteTimeUtc(file);
                    present.Add(file);
                    KeyValuePair<DateTime, TaskInfo> hit;
                    if (taskCache.TryGetValue(file, out hit) && hit.Key == mtime) { if (hit.Value != null) list.Add(hit.Value); continue; }
                    TaskInfo t = ReadTask(file, "\\" + file.Substring(root.TrimEnd('\\').Length + 1));
                    taskCache[file] = new KeyValuePair<DateTime, TaskInfo>(mtime, t);
                    if (t != null) list.Add(t);
                }
                catch { }
            }
            foreach (var gone in taskCache.Keys.Where(k => !present.Contains(k)).ToList()) taskCache.Remove(gone);
            return list;
        }

        static readonly Dictionary<string, string> TriggerWords = new Dictionary<string, string> {
            { "BootTrigger", "boot" }, { "LogonTrigger", "logon" }, { "TimeTrigger", "time" }, { "CalendarTrigger", "calendar" }, { "IdleTrigger", "idle" },
            { "EventTrigger", "event" }, { "RegistrationTrigger", "registration" }, { "SessionStateChangeTrigger", "session" }, { "WnfStateChangeTrigger", "wnf" },
        };

        static TaskInfo ReadTask(string file, string name)
        {
            var doc = new XmlDocument { XmlResolver = null };
            using (var r = XmlReader.Create(file, XmlSafe))
                doc.Load(r);
            return ParseTask(doc, name);
        }

        static TaskInfo ParseTask(XmlDocument doc, string name)
        {
            Func<string, XmlNode> one = x => doc.SelectSingleNode(x);
            XmlNode enabled = one("/*[local-name()='Task']/*[local-name()='Settings']/*[local-name()='Enabled']");
            XmlNode trigger = one("/*[local-name()='Task']/*[local-name()='Triggers']/*");
            string start = enabled != null && enabled.InnerText.Trim().Equals("false", StringComparison.OrdinalIgnoreCase) ? "disabled"
                : trigger != null && TriggerWords.ContainsKey(trigger.LocalName) ? TriggerWords[trigger.LocalName] : null;
            XmlNode user = one("/*[local-name()='Task']/*[local-name()='Principals']/*[local-name()='Principal']/*[local-name()='UserId']")
                ?? one("/*[local-name()='Task']/*[local-name()='Principals']/*[local-name()='Principal']/*[local-name()='GroupId']");
            string run = null, all = "";
            foreach (XmlNode a in doc.SelectNodes("/*[local-name()='Task']/*[local-name()='Actions']/*"))
            {
                if (a.LocalName == "Exec")
                {
                    XmlNode cmd = a.SelectSingleNode("*[local-name()='Command']"), args = a.SelectSingleNode("*[local-name()='Arguments']");
                    string exe, rest;
                    Split(cmd == null ? "" : cmd.InnerText, out exe, out rest);
                    if (run == null) run = exe;
                    all += " " + exe + " " + rest + " " + (args == null ? "" : args.InnerText);
                }
                else if (a.LocalName == "ComHandler" && run == null)
                {
                    XmlNode id = a.SelectSingleNode("*[local-name()='ClassId']");
                    run = ComServer(id == null ? "" : id.InnerText.Trim());
                }
            }
            return new TaskInfo { Name = name, Start = start, Run = run ?? "", Account = user == null ? null : Account(user.InnerText.Trim()), Flags = Flags(all) };
        }

        // A COM handler's DLL (HKLM\SOFTWARE\Classes\CLSID\{…}\InprocServer32), or "COM {…}" when it isn't there.
        static string ComServer(string clsid)
        {
            if (!Regex.IsMatch(clsid, @"^\{[0-9A-Fa-f-]{36}\}$")) return "COM " + Cut(clsid, 40);
            foreach (var view in new[] { RegistryView.Registry64, RegistryView.Registry32 })
                try
                {
                    using (var b = RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, view))
                    using (var k = b.OpenSubKey(@"SOFTWARE\Classes\CLSID\" + clsid + @"\InprocServer32"))
                    {
                        string dll = k == null ? null : k.GetValue("") as string;
                        if (!string.IsNullOrEmpty(dll)) return Full(dll);
                    }
                }
                catch { }
            return "COM " + clsid;
        }

        // S-1-5-18 -> NT AUTHORITY\SYSTEM; a name stays as it is.
        static string Account(string s)
        {
            if (!s.StartsWith("S-1-", StringComparison.OrdinalIgnoreCase)) return s;
            try { return new SecurityIdentifier(s).Translate(typeof(NTAccount)).Value; } catch { return s; }
        }

        // ---- remote-access tools: installed programs, services, programs running

        sealed class Tool { public string Name; public Regex Match; public Tool(string name, string pattern) { Name = name; Match = new Regex(pattern, RegexOptions.IgnoreCase | RegexOptions.CultureInvariant); } }

        // The hub's list and more (its chat, 2026-12-09). Chrome Remote Desktop is reported too (the user allowed it; the hub
        // knows). Matched against a program's name, a service's name, its display name and its program's file name, and a
        // running program's name.
        static readonly Tool[] Tools = {
            new Tool("TeamViewer", @"teamviewer"),
            new Tool("AnyDesk", @"anydesk"),
            new Tool("ScreenConnect", @"screenconnect|connectwise control"),
            new Tool("Splashtop", @"splashtop|^srservice$|^srmanager$"),
            new Tool("LogMeIn", @"logmein|^lmiguardian"),
            new Tool("GoTo Resolve", @"gotoassist|gotomypc|goto resolve"),
            new Tool("RustDesk server", @"^hbb[sr](\.exe)?$|rustdesk server"),
            new Tool("RustDesk", @"rustdesk(?! server)"),
            new Tool("Chrome Remote Desktop", @"chrome remote desktop|^chromoting|^remoting_host"),
            new Tool("RealVNC", @"realvnc|^vnc server|^vncserver(\.exe)?$|vnc connect"),
            new Tool("TightVNC", @"tightvnc|^tvnserver"),
            new Tool("UltraVNC", @"ultravnc|^uvnc|^winvnc"),
            new Tool("TigerVNC", @"tigervnc"),
            new Tool("Radmin", @"\bradmin|^rserver3"),
            new Tool("NetSupport", @"netsupport"),
            new Tool("BeyondTrust (Bomgar)", @"beyondtrust|bomgar"),
            new Tool("Zoho Assist", @"zoho ?assist|zohours|zoho.*unattended"),
            new Tool("Atera", @"\batera\b|ateraagent"),
            new Tool("MeshCentral", @"meshcentral|^mesh ?agent"),
            new Tool("NinjaOne", @"ninjarmm|ninjaone"),
            new Tool("Kaseya", @"kaseya"),
            new Tool("Action1", @"action1"),
            new Tool("SimpleHelp", @"simplehelp|simple-help"),
            new Tool("NoMachine", @"nomachine|^nxservice"),
            new Tool("Parsec", @"\bparsec\b"),
            new Tool("Remote Utilities", @"remote utilities|^rutserv|^rfusclient"),
            new Tool("Ammyy Admin", @"ammyy"),
            new Tool("Supremo", @"\bsupremo"),
            new Tool("DWService", @"dwservice|dwagent"),
            new Tool("Tactical RMM", @"tactical ?rmm|tacticalagent"),
            new Tool("Getscreen", @"getscreen"),
            new Tool("AeroAdmin", @"aeroadmin"),
            new Tool("RemotePC", @"\bremotepc"),
            new Tool("ShowMyPC", @"showmypc"),
            new Tool("ISL Online", @"isl online|isl light|isl ?alwayson"),
            new Tool("FixMe.it", @"fixme\.?it"),
            new Tool("Dameware", @"dameware|^dwrcs"),
            new Tool("Jump Desktop", @"jump desktop|jumpconnect"),
            new Tool("HopToDesk", @"hoptodesk"),
            new Tool("Pulseway", @"pulseway"),
            new Tool("N-able Take Control", @"\bn-able\b|beanywhere|take control agent|^basupsrvc"),
            new Tool("Datto RMM", @"centrastage|datto rmm|^aemagent"),
            new Tool("ConnectWise Automate", @"labtech|connectwise automate|^ltsvc"),
            new Tool("Syncro", @"\bsyncro\b|kabuto"),
            new Tool("Iperius Remote", @"iperius remote"),
            new Tool("UltraViewer", @"ultraviewer"),
            new Tool("ToDesk", @"\btodesk"),
            new Tool("Sunlogin", @"sunlogin|\boray\b"),
            new Tool("AweSun", @"awesun|aweray"),
            new Tool("Netop", @"\bnetop\b"),
            new Tool("pcAnywhere", @"pcanywhere"),
            new Tool("OpenSSH server", @"^sshd(\.exe)?$|openssh ssh server"),
            // (1.8.0, the hub's chat: a vendor's remote-service VPN on a work server, its account in by RDP through it)
            new Tool("cRSP", @"crsp-ssl-vpn|\bcrsp\b"),
            new Tool("SINEMA RC", @"sinema remote connect|sinema rc"),
        };

        static readonly Regex Viewer = new Regex(@"\bviewer\b|technician console", RegexOptions.IgnoreCase);

        static Tool Which(string text)
        {
            if (string.IsNullOrEmpty(text)) return null;
            foreach (var t in Tools) if (t.Match.IsMatch(text)) return t;
            return null;
        }

        // Every program in Add or remove programs: the machine's (64- and 32-bit) and each signed-in user's.
        static List<Installed> ReadInstalled()
        {
            var list = new List<Installed>();
            const string Path_ = @"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall";
            Action<RegistryKey> from = root =>
            {
                if (root == null) return;
                foreach (string sub in root.GetSubKeyNames())
                    try
                    {
                        using (var k = root.OpenSubKey(sub))
                        {
                            string name = k == null ? null : k.GetValue("DisplayName") as string;
                            if (string.IsNullOrEmpty(name)) continue;
                            // (1.7.0) hidden from Apps and features (a part of another program) or an update to one: not a program of its own
                            object sc = k.GetValue("SystemComponent");
                            string release = k.GetValue("ReleaseType") as string ?? "";
                            bool hidden = (sc is int && (int)sc == 1) || k.GetValue("ParentKeyName") != null || Regex.IsMatch(release, "update|hotfix", RegexOptions.IgnoreCase);
                            list.Add(new Installed { Name = name.Trim(), Version = (k.GetValue("DisplayVersion") as string ?? "").Trim(), Publisher = (k.GetValue("Publisher") as string ?? "").Trim(),
                                Date = (k.GetValue("InstallDate") as string ?? "").Trim(), Hidden = hidden });
                        }
                    }
                    catch { }
            };
            foreach (var view in new[] { RegistryView.Registry64, RegistryView.Registry32 })
                try { using (var b = RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, view)) using (var k = b.OpenSubKey(Path_)) from(k); } catch { }
            try
            {
                foreach (string sid in Registry.Users.GetSubKeyNames())
                {
                    if (sid.EndsWith("_Classes", StringComparison.OrdinalIgnoreCase)) continue;
                    try { using (var k = Registry.Users.OpenSubKey(sid + "\\" + Path_)) from(k); } catch { }
                }
            }
            catch { }
            return list;
        }

        static List<Dictionary<string, object>> RemoteTools()
        {
            var found = new Dictionary<string, Dictionary<string, object>>();
            Func<Tool, Dictionary<string, object>> entry = t =>
            {
                Dictionary<string, object> e;
                if (!found.TryGetValue(t.Name, out e)) { found[t.Name] = e = new Dictionary<string, object>(); e["name"] = t.Name; e["running"] = false; }
                return e;
            };
            // a viewer only reaches other PCs (RealVNC Viewer, Radmin Viewer…): not a way in; the shortest name first (its
            // version: "Parsec", not "Parsec Virtual Display Driver")
            foreach (var p in (installed ?? new List<Installed>()).Where(x => !Viewer.IsMatch(x.Name)).OrderBy(x => x.Name.Length))
            {
                var t = Which(p.Name);
                if (t == null) continue;
                var e = entry(t);
                if (!e.ContainsKey("version") && p.Version.Length > 0) e["version"] = Cut(p.Version, 40);
            }
            foreach (var s in services ?? new List<Svc>())
            {
                var t = Which(s.Name) ?? Which(Display(s.Display)) ?? Which(SafeFile(s.Exe));
                if (t == null) continue;
                var e = entry(t);
                if (!e.ContainsKey("version"))
                    try { var v = FileVersionInfo.GetVersionInfo(s.Exe); string ver = (v.ProductVersion ?? v.FileVersion ?? "").Trim(); if (ver.Length > 0) e["version"] = Cut(ver, 40); } catch { }
                if (!(bool)e["running"])
                    try { using (var c = new ServiceController(s.Name)) if (c.Status == ServiceControllerStatus.Running) e["running"] = true; } catch { }
            }
            Process[] procs = new Process[0];
            try { procs = Process.GetProcesses(); } catch { }
            foreach (var p in procs)
                using (p)
                {
                    string name;
                    try { name = p.ProcessName; } catch { continue; }
                    var t = Which(name);
                    if (t != null) entry(t)["running"] = true;
                }
            return found.Values.OrderBy(e => (string)e["name"], StringComparer.OrdinalIgnoreCase).Take(30).ToList();
        }

        // a program's file name without .exe ("" for a path Windows wouldn't take)
        static string SafeFile(string p) { try { return Path.GetFileNameWithoutExtension(p ?? ""); } catch { return ""; } }

        // ---- BitLocker on each fixed drive (Win32_EncryptableVolume: administrators only; SYSTEM here)

        static List<Dictionary<string, object>> ReadBitLocker()
        {
            var fixedDrives = DriveInfo.GetDrives().Where(d => d.DriveType == DriveType.Fixed).Select(d => d.Name.Substring(0, 2).ToUpperInvariant()).ToList();
            var list = new List<Dictionary<string, object>>();
            try
            {
                var s = new ManagementObjectSearcher(new ManagementScope(@"\\.\root\CIMV2\Security\MicrosoftVolumeEncryption"), new ObjectQuery("SELECT * FROM Win32_EncryptableVolume"));
                s.Options.Timeout = TimeSpan.FromSeconds(15);
                foreach (ManagementObject v in s.Get())
                    using (v)
                    {
                        string drive = (Convert.ToString(v["DriveLetter"], CultureInfo.InvariantCulture) ?? "").Trim().ToUpperInvariant();
                        if (!Regex.IsMatch(drive, "^[A-Z]:$") || !fixedDrives.Contains(drive)) continue;
                        int protection = Convert.ToInt32(v["ProtectionStatus"] ?? 2, CultureInfo.InvariantCulture);
                        int pct = 0, conversion = 0;
                        try
                        {
                            var o = v.InvokeMethod("GetConversionStatus", null, null);
                            if (o != null) { pct = Convert.ToInt32(o["EncryptionPercentage"] ?? 0, CultureInfo.InvariantCulture); conversion = Convert.ToInt32(o["ConversionStatus"] ?? 0, CultureInfo.InvariantCulture); }
                        }
                        catch { }
                        var d = new Dictionary<string, object>();
                        d["drive"] = drive;
                        d["protection"] = protection == 1 ? "on" : protection == 2 ? "unknown" : pct > 0 || conversion != 0 ? "suspended" : "off";
                        d["encrypted"] = Math.Max(0, Math.Min(100, pct));
                        list.Add(d);
                    }
            }
            catch (ManagementException ex)
            {
                if (ex.ErrorCode == ManagementStatus.AccessDenied) return BitLockerShell(fixedDrives); // (Windows app 1.42: not an administrator)
                if (ex.ErrorCode != ManagementStatus.InvalidNamespace) throw;
                // BitLocker isn't part of this Windows (a server without the feature): off on every drive
                foreach (var drive in fixedDrives) { var d = new Dictionary<string, object>(); d["drive"] = drive; d["protection"] = "off"; d["encrypted"] = 0; list.Add(d); }
            }
            catch (UnauthorizedAccessException) { return BitLockerShell(fixedDrives); }
            return list.OrderBy(d => (string)d["drive"]).Take(26).ToList();
        }

        // (Windows app 1.42) Without administrator rights: the drive property Explorer shows (System.Volume.BitLockerProtection;
        // the Shell wants a single-threaded apartment, so its own thread, 15 s at most). 1 on, 2 off, 3 encrypting, 4
        // decrypting, 5 suspended, 6 on and locked, 8 waiting for activation (encrypted, its key in the clear: unprotected);
        // nothing (a Windows without BitLocker): off. How far a conversion has got isn't there: 100 or 0.
        static List<Dictionary<string, object>> BitLockerShell(List<string> fixedDrives)
        {
            var list = new List<Dictionary<string, object>>();
            Exception failed = null;
            var t = new Thread(() =>
            {
                try
                {
                    object shell = Activator.CreateInstance(Type.GetTypeFromProgID("Shell.Application", true));
                    object drives = Call(shell, "NameSpace", 17); // ssfDRIVES: This PC
                    foreach (var drive in fixedDrives)
                    {
                        object item = Call(drives, "ParseName", drive + "\\");
                        if (item == null) continue;
                        object v = Call(item, "ExtendedProperty", "System.Volume.BitLockerProtection");
                        int n = v == null || v is DBNull ? 0 : Convert.ToInt32(v, CultureInfo.InvariantCulture);
                        var d = new Dictionary<string, object>();
                        d["drive"] = drive;
                        d["protection"] = n == 1 || n == 6 ? "on" : n == 5 || n == 8 ? "suspended" : n == 3 || n == 4 ? "unknown" : "off";
                        d["encrypted"] = n == 1 || n == 5 || n == 6 || n == 8 ? 100 : 0;
                        list.Add(d);
                    }
                }
                catch (Exception ex) { failed = ex; }
            }) { IsBackground = true, Name = "BitLocker" };
            t.SetApartmentState(ApartmentState.STA);
            t.Start();
            if (!t.Join(TimeSpan.FromSeconds(15))) throw new System.TimeoutException("the Shell didn't answer in 15 s");
            if (failed != null) throw failed;
            return list.OrderBy(d => (string)d["drive"]).Take(26).ToList();
        }

        // ---- Windows Update: what its own last search found (no search of ours: Online = false), its history, a restart

        static void StartUpdates()
        {
            if (updatesThread != null) return;
            updatesThread = new Thread(() =>
            {
                Thread.Sleep(Agent.TestMode ? TimeSpan.FromSeconds(2) : TimeSpan.FromMinutes(1));
                for (;;)
                {
                    try
                    {
                        lock (gate)
                        {
                            var state = State.Load();
                            bool changed = false;
                            Part("Windows Update", () => updates = ReadUpdates(state, ref changed));
                            if (changed) state.Save();
                        }
                    }
                    catch { }
                    Thread.Sleep(UpdatesEvery);
                }
            }) { IsBackground = true, Name = "Windows Update", Priority = ThreadPriority.BelowNormal };
            updatesThread.Start();
        }

        static object Com(object o, string member, BindingFlags how, params object[] args) { return o.GetType().InvokeMember(member, how, null, o, args, CultureInfo.InvariantCulture); }
        static object Get(object o, string p, params object[] args) { return Com(o, p, BindingFlags.GetProperty, args); }
        static object Call(object o, string m, params object[] args) { return Com(o, m, BindingFlags.InvokeMethod, args); }

        static bool OfCategory(object update, params string[] names)
        {
            try
            {
                object cats = Get(update, "Categories");
                int n = Convert.ToInt32(Get(cats, "Count"), CultureInfo.InvariantCulture);
                for (int i = 0; i < n; i++)
                {
                    string c = Convert.ToString(Get(Get(cats, "Item", i), "Name"), CultureInfo.InvariantCulture) ?? "";
                    if (names.Any(x => string.Equals(x, c, StringComparison.OrdinalIgnoreCase))) return true;
                }
            }
            catch { }
            return false;
        }

        // the antivirus's daily definitions, and Microsoft Store apps ("9NRZT3Q9R3DL-Microsoft.WindowsAppRuntime.2"): neither
        // is Windows being patched
        static readonly Regex Definitions = new Regex(@"security intelligence update|definition update|KB2267602|KB2461484|^9[A-Z0-9]{11}-", RegexOptions.IgnoreCase);

        // ref changed: State is a class but the flag is the caller's (a lambda can't take a ref; the caller passes its own)
        static Dictionary<string, object> ReadUpdates(State state, ref bool changed)
        {
            var d = new Dictionary<string, object>();
            object session = Activator.CreateInstance(Type.GetTypeFromProgID("Microsoft.Update.Session", true));
            try { Com(session, "ClientApplicationID", BindingFlags.SetProperty, "Beam work agent"); } catch { }
            object searcher = Call(session, "CreateUpdateSearcher");
            Com(searcher, "Online", BindingFlags.SetProperty, false);
            object result = Call(searcher, "Search", "IsInstalled=0 and IsHidden=0 and Type='Software'");
            object list = Get(result, "Updates");
            int n = Convert.ToInt32(Get(list, "Count"), CultureInfo.InvariantCulture);
            var seen = state.Of("updates");
            long t = NowMs();
            var pending = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            for (int i = 0; i < n; i++)
            {
                object u = Get(list, "Item", i);
                string title = Convert.ToString(Get(u, "Title"), CultureInfo.InvariantCulture) ?? "";
                if (Definitions.IsMatch(title) || OfCategory(u, "Definition Updates")) continue; // the antivirus's daily ones
                string id = Convert.ToString(Get(Get(u, "Identity"), "UpdateID"), CultureInfo.InvariantCulture);
                if (string.IsNullOrEmpty(id)) continue;
                pending.Add(id);
                if (!seen.ContainsKey(id)) { seen[id] = t; changed = true; }
            }
            foreach (var gone in seen.Keys.Where(k => !pending.Contains(k)).ToList()) { seen.Remove(gone); changed = true; }
            d["pending"] = pending.Count;
            if (pending.Count > 0) d["pendingSince"] = pending.Min(id => seen[id]);
            // the last install that worked (not the antivirus's definitions, not a driver)
            try
            {
                int total = Convert.ToInt32(Call(searcher, "GetTotalHistoryCount"), CultureInfo.InvariantCulture);
                if (total > 0)
                {
                    object history = Call(searcher, "QueryHistory", 0, Math.Min(total, 200));
                    int hn = Convert.ToInt32(Get(history, "Count"), CultureInfo.InvariantCulture);
                    long last = 0;
                    for (int i = 0; i < hn; i++)
                    {
                        object e = Get(history, "Item", i);
                        int op = Convert.ToInt32(Get(e, "Operation"), CultureInfo.InvariantCulture), rc = Convert.ToInt32(Get(e, "ResultCode"), CultureInfo.InvariantCulture);
                        if (op != 1 || (rc != 2 && rc != 3)) continue;
                        string title = Convert.ToString(Get(e, "Title"), CultureInfo.InvariantCulture) ?? "";
                        if (Definitions.IsMatch(title) || OfCategory(e, "Definition Updates", "Drivers")) continue;
                        object date = Get(e, "Date");
                        if (date is DateTime) last = Math.Max(last, Ms((DateTime)date));
                    }
                    if (last > 0) d["lastInstalled"] = last;
                }
            }
            catch (Exception ex) { if (said.Add("update history")) Log.Write("Security: no Windows Update history (" + ex.Message + ")"); }
            bool reboot = false;
            try { reboot = (bool)Get(Activator.CreateInstance(Type.GetTypeFromProgID("Microsoft.Update.SystemInfo", true)), "RebootRequired"); }
            catch { using (var k = Registry.LocalMachine.OpenSubKey(@"SOFTWARE\Microsoft\Windows\CurrentVersion\WindowsUpdate\Auto Update\RebootRequired")) reboot = k != null; }
            d["rebootRequired"] = reboot;
            d["checkedAt"] = t;
            // when Windows Update itself last searched (what "pending" is as of)
            try
            {
                object au = Activator.CreateInstance(Type.GetTypeFromProgID("Microsoft.Update.AutoUpdate", true));
                object when = Get(Get(au, "Results"), "LastSearchSuccessDate");
                if (when is DateTime && ((DateTime)when).Year > 2000) d["searchedAt"] = Ms((DateTime)when);
            }
            catch { }
            return d;
        }
    }
}
