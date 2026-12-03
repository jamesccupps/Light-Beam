// A work PC's health (the work agent 1.3; Beam 1.49): the user, "we should implement more detailed monitoring too into
// beam for work, like the hwblackbox does, but i dont want to have to install that app on all them, just one easy to
// install app". Read as SYSTEM with every status report (5 minutes): processor load, memory, every fixed drive, each
// physical disk (Windows' storage health, SMART's failure prediction, its reliability counters: temperature, wear,
// hours, errors), a laptop battery's wear, the antivirus Security Center knows (not on Windows Server), a restart
// waiting; every 30 minutes, 7 days of the System log's hardware (WHEA), disk and service-crash records. Then the
// findings (`checks`: bad, warn, info), most serious first. Read only: nothing is changed; a part that can't be read is
// left out (a log line once).
using System;
using System.Collections.Generic;
using System.Diagnostics.Eventing.Reader;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Management;
using System.Runtime.InteropServices;
using Microsoft.Win32;

namespace BeamWork
{
    static class Health
    {
        static readonly object gate = new object();
        static ulong lastIdle, lastKernel, lastUser;
        static Dictionary<string, object> events;
        static DateTime eventsAt = DateTime.MinValue;
        static readonly HashSet<string> said = new HashSet<string>();

        public static Dictionary<string, object> Read()
        {
            lock (gate)
            {
                var h = new Dictionary<string, object>();
                h["at"] = (long)(DateTime.UtcNow - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds;
                Part("cpu", () => { int? load = CpuLoad(); if (load.HasValue) { var c = new Dictionary<string, object>(); c["load"] = load.Value; h["cpu"] = c; } });
                Part("memory", () => { var m = Memory(); if (m != null) h["memory"] = m; });
                var drives = new List<Dictionary<string, object>>();
                Part("drives", () => drives.AddRange(Drives()));
                if (drives.Count > 0) h["drives"] = drives.ToArray();
                var disks = new List<Dictionary<string, object>>();
                Part("disks", () => disks.AddRange(Disks()));
                if (disks.Count > 0) h["disks"] = disks.ToArray();
                Part("battery", () => { var b = BatteryWear(); if (b != null) h["battery"] = b; });
                List<Dictionary<string, object>> av = null;
                Part("antivirus", () => { av = Antivirus(); if (av != null && av.Count > 0) h["antivirus"] = av.ToArray(); });
                Part("restart", () => { if (RestartPending()) h["restartPending"] = true; });
                Part("events", () => { var e = Events(); if (e != null) h["events"] = e; });
                h["checks"] = Checks(h, drives, disks, av).ToArray();
                return h;
            }
        }

        // One part: what fails is left out, said once in the log.
        static void Part(string name, Action read)
        {
            try { read(); }
            catch (Exception ex) { if (said.Add(name)) Log.Write("Health: couldn't read " + name + " (" + ex.GetType().Name + ": " + ex.Message + ")"); }
        }

        // ---- readings

        [StructLayout(LayoutKind.Sequential)] struct FILETIME { public uint Low, High; }
        [DllImport("kernel32.dll")] static extern bool GetSystemTimes(out FILETIME idle, out FILETIME kernel, out FILETIME user);
        [StructLayout(LayoutKind.Sequential)]
        class MEMORYSTATUSEX { public uint dwLength = (uint)Marshal.SizeOf(typeof(MEMORYSTATUSEX)); public uint dwMemoryLoad; public ulong ullTotalPhys, ullAvailPhys, ullTotalPageFile, ullAvailPageFile, ullTotalVirtual, ullAvailVirtual, ullAvailExtendedVirtual; }
        [DllImport("kernel32.dll")] static extern bool GlobalMemoryStatusEx([In, Out] MEMORYSTATUSEX m);

        static ulong U(FILETIME f) { return ((ulong)f.High << 32) | f.Low; }

        // The processor's average load since the last report (the first one: none yet).
        static int? CpuLoad()
        {
            FILETIME i, k, u;
            if (!GetSystemTimes(out i, out k, out u)) return null;
            ulong idle = U(i), kernel = U(k), user = U(u);
            int? load = null;
            if (lastKernel != 0)
            {
                ulong total = (kernel - lastKernel) + (user - lastUser), busy = total - (idle - lastIdle);
                if (total > 0) load = (int)Math.Round(100.0 * busy / total);
            }
            lastIdle = idle; lastKernel = kernel; lastUser = user;
            return load.HasValue ? Math.Max(0, Math.Min(100, load.Value)) : load;
        }

        static Dictionary<string, object> Memory()
        {
            var m = new MEMORYSTATUSEX();
            if (!GlobalMemoryStatusEx(m) || m.ullTotalPhys == 0) return null;
            var d = new Dictionary<string, object>();
            d["used"] = (long)(m.ullTotalPhys - m.ullAvailPhys);
            d["total"] = (long)m.ullTotalPhys;
            return d;
        }

        static IEnumerable<Dictionary<string, object>> Drives()
        {
            foreach (var di in DriveInfo.GetDrives())
            {
                if (di.DriveType != DriveType.Fixed || !di.IsReady) continue;
                var d = new Dictionary<string, object>();
                d["name"] = di.Name.TrimEnd('\\');
                string label = "";
                try { label = di.VolumeLabel ?? ""; } catch { }
                if (label.Length > 0) d["label"] = label.Length > 60 ? label.Substring(0, 60) : label;
                d["free"] = di.AvailableFreeSpace;
                d["total"] = di.TotalSize;
                yield return d;
            }
        }

        static ManagementObjectCollection Query(string scope, string wql)
        {
            var s = new ManagementObjectSearcher(new ManagementScope(scope), new ObjectQuery(wql));
            s.Options.Timeout = TimeSpan.FromSeconds(15);
            return s.Get();
        }

        static string Str(ManagementBaseObject o, string p) { try { return Convert.ToString(o[p], CultureInfo.InvariantCulture) ?? ""; } catch { return ""; } }
        static long? Num(ManagementBaseObject o, string p)
        {
            try { var v = o[p]; if (v == null) return null; return Convert.ToInt64(v, CultureInfo.InvariantCulture); }
            catch { return null; }
        }

        // Each physical disk: Windows' storage health (MSFT_PhysicalDisk), its reliability counters, SMART's prediction.
        static List<Dictionary<string, object>> Disks()
        {
            var list = new List<Dictionary<string, object>>();
            var counters = new Dictionary<string, ManagementBaseObject>();
            try
            {
                foreach (ManagementBaseObject c in Query(@"\\.\root\Microsoft\Windows\Storage", "SELECT DeviceId, Temperature, Wear, PowerOnHours, ReadErrorsTotal, WriteErrorsTotal FROM MSFT_StorageReliabilityCounter"))
                    counters[Str(c, "DeviceId")] = c;
            }
            catch (Exception ex) { if (said.Add("counters")) Log.Write("Health: no disk reliability counters (" + ex.Message + ")"); }
            var failingInstances = new List<string>();
            try
            {
                foreach (ManagementBaseObject p in Query(@"\\.\root\wmi", "SELECT InstanceName, PredictFailure FROM MSStorageDriver_FailurePredictStatus"))
                    if (p["PredictFailure"] is bool && (bool)p["PredictFailure"]) failingInstances.Add(Norm(Str(p, "InstanceName")));
            }
            catch { /* (no SMART through this driver: NVMe's often) */ }
            foreach (ManagementBaseObject o in Query(@"\\.\root\Microsoft\Windows\Storage", "SELECT DeviceId, FriendlyName, MediaType, Size, HealthStatus, BusType FROM MSFT_PhysicalDisk"))
            {
                var d = new Dictionary<string, object>();
                string model = Str(o, "FriendlyName").Trim();
                d["model"] = model.Length > 80 ? model.Substring(0, 80) : (model.Length > 0 ? model : "Disk " + Str(o, "DeviceId"));
                long media = Num(o, "MediaType") ?? 0;
                d["media"] = media == 4 ? "SSD" : media == 3 ? "HDD" : "unknown";
                long size = Num(o, "Size") ?? 0;
                if (size > 0) d["size"] = size;
                long health = Num(o, "HealthStatus") ?? 5;
                d["health"] = health == 0 ? "healthy" : health == 1 ? "warning" : health == 2 ? "unhealthy" : "unknown";
                ManagementBaseObject c;
                if (counters.TryGetValue(Str(o, "DeviceId"), out c))
                {
                    long? t = Num(c, "Temperature"), w = Num(c, "Wear"), hrs = Num(c, "PowerOnHours"), re = Num(c, "ReadErrorsTotal"), we = Num(c, "WriteErrorsTotal");
                    if (t.HasValue && t.Value > 0 && t.Value < 120) d["temp"] = t.Value;
                    if (w.HasValue && w.Value > 0 && w.Value <= 100) d["wear"] = w.Value;
                    if (hrs.HasValue && hrs.Value > 0 && hrs.Value < 1000000) d["hours"] = hrs.Value;
                    if (re.HasValue && re.Value > 0) d["readErrors"] = re.Value;
                    if (we.HasValue && we.Value > 0) d["writeErrors"] = we.Value;
                }
                list.Add(d);
            }
            // (1.3.1) SMART names a disk only by its driver instance (e.g. SCSI\Disk&Ven_WDC&Prod_WD10EZEX\...): a failing
            // prediction marks the disk whose model is in it, or the only disk; one it can't place is one finding for the
            // PC (1.3.0 marked every disk Windows called healthy: the camera server's 8 alerts at once).
            smartUnplaced = 0;
            foreach (var inst in failingInstances)
            {
                var hit = list.Count == 1 ? list[0] : list.FirstOrDefault(x => { string m = Norm((string)x["model"]); return m.Length >= 6 && inst.Contains(m); });
                if (hit == null) hit = list.FirstOrDefault(x => { string m = Norm((string)x["model"]); return m.Length >= 10 && inst.Contains(m.Substring(m.Length - 10)); });
                if (hit != null) hit["failing"] = true; else smartUnplaced++;
            }
            return list;
        }

        static int smartUnplaced;
        static string Norm(string s) { return new string((s ?? "").ToUpperInvariant().Where(char.IsLetterOrDigit).ToArray()); }

        // A laptop battery's wear: what it holds when full against what it was made to hold.
        static Dictionary<string, object> BatteryWear()
        {
            long design = 0, full = 0, cycles = -1;
            foreach (ManagementBaseObject o in Query(@"\\.\root\wmi", "SELECT DesignedCapacity FROM BatteryStaticData")) design = Math.Max(design, Num(o, "DesignedCapacity") ?? 0);
            if (design <= 0) return null;
            foreach (ManagementBaseObject o in Query(@"\\.\root\wmi", "SELECT FullChargedCapacity FROM BatteryFullChargedCapacity")) full = Math.Max(full, Num(o, "FullChargedCapacity") ?? 0);
            if (full <= 0) return null;
            try { foreach (ManagementBaseObject o in Query(@"\\.\root\wmi", "SELECT CycleCount FROM BatteryCycleCount")) cycles = Math.Max(cycles, Num(o, "CycleCount") ?? -1); } catch { }
            var b = new Dictionary<string, object>();
            b["health"] = (int)Math.Max(1, Math.Min(100, Math.Round(100.0 * full / design)));
            if (cycles > 0) b["cycles"] = cycles;
            return b;
        }

        // The antivirus Security Center knows (workstations only; ESET registers there). productState's bits: 0x1000 on,
        // 0x10 out of date.
        static List<Dictionary<string, object>> Antivirus()
        {
            var list = new List<Dictionary<string, object>>();
            try
            {
                foreach (ManagementBaseObject o in Query(@"\\.\root\SecurityCenter2", "SELECT displayName, productState FROM AntiVirusProduct"))
                {
                    long state = Num(o, "productState") ?? 0;
                    var a = new Dictionary<string, object>();
                    string name = Str(o, "displayName").Trim();
                    a["name"] = name.Length > 60 ? name.Substring(0, 60) : name;
                    a["on"] = (state & 0x1000) != 0;
                    a["current"] = (state & 0x10) == 0;
                    list.Add(a);
                }
            }
            catch (ManagementException) { return null; } // (Windows Server: no Security Center)
            return list;
        }

        static bool RestartPending()
        {
            using (var k = Registry.LocalMachine.OpenSubKey(@"SOFTWARE\Microsoft\Windows\CurrentVersion\WindowsUpdate\Auto Update\RebootRequired")) if (k != null) return true;
            using (var k = Registry.LocalMachine.OpenSubKey(@"SOFTWARE\Microsoft\Windows\CurrentVersion\Component Based Servicing\RebootPending")) if (k != null) return true;
            return false;
        }

        // ---- 7 days of the System log, every 30 minutes

        static string Kind(string provider, params int[] ids)
        {
            return "(Provider[@Name='" + provider + "'] and (" + string.Join(" or ", ids.Select(i => "EventID=" + i.ToString(CultureInfo.InvariantCulture))) + "))";
        }

        static Dictionary<string, object> Events()
        {
            if (events != null && DateTime.UtcNow - eventsAt < TimeSpan.FromMinutes(30)) return events;
            int hardware = 0, hardwareFatal = 0, badBlocks = 0, resets = 0, corruption = 0, unexpected = 0, services = 0;
            string since = DateTime.UtcNow.AddDays(-7).ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture);
            string xpath = "*[System[(" + string.Join(" or ", new[] {
                Kind("Microsoft-Windows-WHEA-Logger", 1, 17, 18, 19, 20, 46, 47),
                Kind("disk", 7, 11, 51, 153), Kind("Disk", 7, 11, 51, 153),
                Kind("storahci", 129), Kind("stornvme", 129), Kind("iaStorAC", 129), Kind("iaStorA", 129),
                Kind("Ntfs", 55, 98), Kind("Microsoft-Windows-Ntfs", 55, 98),
                Kind("Microsoft-Windows-Kernel-Power", 41),
                Kind("Service Control Manager", 7031, 7034) }) + ") and TimeCreated[@SystemTime>='" + since + "']]]";
            using (var reader = new EventLogReader(new EventLogQuery("System", PathType.LogName, xpath)))
            {
                int n = 0;
                for (EventRecord e = reader.ReadEvent(); e != null && n < 20000; e = reader.ReadEvent(), n++)
                    using (e)
                    {
                        if (e.Level.HasValue && e.Level.Value >= 4) continue; // (1.3.1) information (Ntfs 98: "this volume is healthy") isn't a problem
                        string p = e.ProviderName ?? "";
                        int id = e.Id;
                        if (p == "Microsoft-Windows-WHEA-Logger") { hardware++; if (id == 18 || id == 1 || id == 20 || id == 46) hardwareFatal++; }
                        else if (string.Equals(p, "disk", StringComparison.OrdinalIgnoreCase)) { if (id == 7 || id == 51) badBlocks++; else resets++; }
                        else if (id == 129) resets++;
                        else if (p.EndsWith("Ntfs", StringComparison.Ordinal)) corruption++;
                        else if (p == "Microsoft-Windows-Kernel-Power") unexpected++;
                        else if (p == "Service Control Manager") services++;
                    }
            }
            var d = new Dictionary<string, object>();
            d["days"] = 7;
            d["hardware"] = hardware;
            d["hardwareFatal"] = hardwareFatal;
            d["disk"] = badBlocks + resets + corruption;
            d["badBlocks"] = badBlocks;
            d["diskResets"] = resets;
            d["corruption"] = corruption;
            d["unexpected"] = unexpected;
            d["serviceCrashes"] = services;
            events = d;
            eventsAt = DateTime.UtcNow;
            return d;
        }

        // ---- the findings, most serious first (12 at most)

        static List<Dictionary<string, object>> Checks(Dictionary<string, object> h, List<Dictionary<string, object>> drives, List<Dictionary<string, object>> disks, List<Dictionary<string, object>> av)
        {
            var list = new List<Dictionary<string, object>>();
            Action<string, string, string, string> add = (id, level, title, summary) =>
            {
                var c = new Dictionary<string, object>();
                c["id"] = id; c["level"] = level; c["title"] = title;
                if (!string.IsNullOrEmpty(summary)) c["summary"] = summary;
                list.Add(c);
            };
            foreach (var d in disks)
            {
                string m = (string)d["model"];
                if (d.ContainsKey("failing")) add("disk-failing:" + m, "bad", "A disk is about to fail", m + ": its SMART check predicts a failure. Copy what matters off it and replace it.");
                if ((string)d["health"] == "unhealthy") add("disk-unhealthy:" + m, "bad", "A disk is unhealthy", m + ": Windows' storage check says it's unhealthy.");
                else if ((string)d["health"] == "warning") add("disk-warning:" + m, "warn", "A disk needs a look", m + ": Windows' storage check warns about it.");
                if (d.ContainsKey("temp") && Convert.ToInt64(d["temp"]) >= 60) add("disk-hot:" + m, "warn", "A disk is hot", m + " at " + d["temp"] + " °C (" + (Convert.ToInt64(d["temp"]) * 9 / 5 + 32) + " °F).");
                if (d.ContainsKey("wear") && Convert.ToInt64(d["wear"]) >= 80) add("disk-worn:" + m, "warn", "A disk is worn", m + ": " + d["wear"] + " % of its life used.");
            }
            string system = Path.GetPathRoot(Environment.SystemDirectory).TrimEnd('\\');
            foreach (var d in drives)
            {
                long free = Convert.ToInt64(d["free"]), total = Convert.ToInt64(d["total"]);
                if (total <= 0) continue;
                double pct = 100.0 * free / total;
                string name = (string)d["name"];
                bool sys = string.Equals(name, system, StringComparison.OrdinalIgnoreCase);
                string summary = name + " has " + Size(free) + " free of " + Size(total) + ".";
                if (sys)
                {
                    if (pct < 5 || free < 5L * 1024 * 1024 * 1024) add("drive-low:" + name, "bad", "The system drive is nearly full", summary);
                    else if (pct < 10) add("drive-low:" + name, "warn", "The system drive is getting full", summary);
                }
                // (1.3.1) another drive: worth a look only (a camera server's recording drives are kept full on purpose)
                else if (pct < 5) add("drive-low:" + name, "info", "A drive is nearly full", summary + " (A recording or data drive may be kept full on purpose.)");
            }
            if (smartUnplaced > 0) add("disk-failing", "bad", "A disk is about to fail", "SMART predicts a failure on " + (smartUnplaced == 1 ? "one of its disks" : smartUnplaced + " of its disks") + " (Windows doesn't say which).");
            var e = h.ContainsKey("events") ? (Dictionary<string, object>)h["events"] : null;
            if (e != null)
            {
                int hw = (int)e["hardware"], fatal = (int)e["hardwareFatal"], bb = (int)e["badBlocks"], rs = (int)e["diskResets"], co = (int)e["corruption"], un = (int)e["unexpected"], sv = (int)e["serviceCrashes"];
                if (fatal > 0) add("hardware-errors", "bad", "Hardware errors", fatal + " serious hardware error" + (fatal == 1 ? "" : "s") + " (WHEA) in 7 days: the processor, memory or a card.");
                else if (hw >= 10) add("hardware-errors", "warn", "Hardware warnings", hw + " corrected hardware errors (WHEA) in 7 days.");
                if (bb > 0 || co > 0) add("disk-errors", "bad", "Disk errors", (bb > 0 ? bb + " bad block or paging error" + (bb == 1 ? "" : "s") : "") + (bb > 0 && co > 0 ? ", " : "") + (co > 0 ? co + " file system corruption record" + (co == 1 ? "" : "s") : "") + " in 7 days.");
                else if (rs >= 5) add("disk-errors", "warn", "A disk keeps resetting", rs + " disk resets or retried reads in 7 days: a cable, the controller or the disk.");
                if (un >= 2) add("unexpected-restarts", "warn", "Unexpected restarts", un + " starts without a clean shutdown in 7 days (power, a freeze or a crash).");
                if (sv >= 3) add("service-crashes", "warn", "Services crashing", sv + " services stopped unexpectedly in 7 days.");
            }
            if (h.ContainsKey("battery"))
            {
                int b = Convert.ToInt32(((Dictionary<string, object>)h["battery"])["health"]);
                if (b < 50) add("battery-worn", "bad", "The battery is worn out", "It holds " + b + " % of what it was made to.");
                else if (b < 70) add("battery-worn", "warn", "The battery is wearing out", "It holds " + b + " % of what it was made to.");
            }
            if (av != null && av.Count > 0)
            {
                if (!av.Any(a => (bool)a["on"])) add("antivirus-off", "bad", "No antivirus is on", string.Join(", ", av.Select(a => (string)a["name"])) + ": off.");
                else if (av.Where(a => (bool)a["on"]).All(a => !(bool)a["current"])) add("antivirus-old", "warn", "The antivirus is out of date", string.Join(", ", av.Where(a => (bool)a["on"]).Select(a => (string)a["name"])) + ".");
            }
            if (h.ContainsKey("memory"))
            {
                var m = (Dictionary<string, object>)h["memory"];
                long used = Convert.ToInt64(m["used"]), total = Convert.ToInt64(m["total"]);
                if (total > 0 && used * 100 / total >= 95) add("memory-full", "warn", "Memory is nearly full", Size(used) + " of " + Size(total) + " in use.");
            }
            if (h.ContainsKey("restartPending")) add("restart-pending", "info", "A restart is waiting", "Windows Update or a servicing step finishes at the next restart.");
            var order = new Dictionary<string, int> { { "bad", 0 }, { "warn", 1 }, { "info", 2 } };
            return list.OrderBy(c => order[(string)c["level"]]).Take(12).Select(c => { var id = (string)c["id"]; if (id.Length > 80) c["id"] = id.Substring(0, 80); return c; }).ToList();
        }

        static string Size(long b)
        {
            double gb = b / 1073741824.0;
            return gb >= 100 ? gb.ToString("0", CultureInfo.InvariantCulture) + " GB" : gb >= 1 ? gb.ToString("0.#", CultureInfo.InvariantCulture) + " GB" : (b / 1048576.0).ToString("0", CultureInfo.InvariantCulture) + " MB";
        }
    }
}
