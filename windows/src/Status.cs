// This PC's status for the Beam server (Beam 1.3 servers, PUT /api/devices/me/status): battery (only when there is
// one), the system drive's free/total space, the Windows version, the MAC addresses of physical network adapters (so
// the server can wake this PC with Wake-on-LAN) and whether Remote Desktop is on. Nothing else is collected; the server
// never shows the MACs. Every report wakes the other devices' apps (a `devices` event), so it's sent only when
// something really changed (battery ±5 %, plugged in/out, crossing 20/15 %, the free space moving by a gigabyte or
// crossing the low-space line, another OS/adapter/Remote Desktop state), on connect when stale, and every 6 hours.
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net.Http;
using System.Net.NetworkInformation;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Win32;
using Timer = System.Windows.Forms.Timer;

namespace Beam
{
    class StatusReporter
    {
        static readonly TimeSpan CheckEvery = TimeSpan.FromMinutes(15); // look at storage & co. (and, 1.42, health) this often
        TimeSpan Check { get { return app.Cfg.CustomPath && app.Cfg.TestStatusSec > 0 ? TimeSpan.FromSeconds(app.Cfg.TestStatusSec) : CheckEvery; } }
        static readonly TimeSpan Refresh = TimeSpan.FromHours(6);    // report unchanged status this often
        readonly App app;
        readonly Timer timer;          // every minute on battery-powered PCs (battery changes), else every 15 minutes
        readonly Timer hwbSoon = new Timer(); // (1.27.1) every minute while HW Blackbox's dashboard hasn't answered yet
        DateTime hwbUntil;
        DateTime lastSent = DateTime.MinValue, lastChecked = DateTime.MinValue;
        Dictionary<string, object> last; // the last report the server took
        bool unsupported;              // the server has no status endpoint (older than 1.3): until the next connect
        bool sending, again, againForce;
        string reportedTo;             // server|serverId|device the last report went to

        public StatusReporter(App app)
        {
            this.app = app;
            timer = new Timer();
            timer.Tick += (s, e) => Tick();
            hwbSoon.Interval = 60 * 1000;
            hwbSoon.Tick += (s, e) => HwbSoon();
        }

        public void OnConnected()
        {
            unsupported = false;
            // Another server or device record (signed in again, switched, moved): it has no status from us yet.
            string to = app.Cfg.Server + "|" + app.Cfg.ServerId + "|" + app.Me;
            if (to != reportedTo) { reportedTo = to; Forget(); }
            // (1.44) every minute on every PC: who's at which screen is a cheap look, and a change goes out at once (the
            // building hub alerts when anyone but the user remotes in); the rest still every 15 minutes
            timer.Interval = (int)Math.Min(60 * 1000, Check.TotalMilliseconds);
            timer.Start();
            // A reconnect after a short blip needs no report unless something changed; after an hour it gets one.
            Report("connect", DateTime.UtcNow - lastSent > TimeSpan.FromHours(1));
            // (1.27.1) HW Blackbox's dashboard starts with the session, as Beam does: until it answers (15 minutes at most), a
            // look every minute, and its report goes out at once (after a power loss the server holds the alert for it).
            if (app.ServerHas("hw-blackbox") && !HwBlackbox.Answered)
            {
                var cfg = app.Cfg;
                Task.Run(() => HwBlackbox.Configured(cfg)).ContinueWith(t =>
                {
                    if (t.Status != TaskStatus.RanToCompletion || !t.Result) return;
                    app.Post(() =>
                    {
                        hwbUntil = DateTime.UtcNow + TimeSpan.FromMinutes(15);
                        hwbSoon.Start();
                    });
                });
            }
        }

        void HwbSoon()
        {
            if (HwBlackbox.Answered || DateTime.UtcNow > hwbUntil || app.Conn != Conn.Online || unsupported) { hwbSoon.Stop(); return; }
            Report("hw-blackbox", false); // (sent only when something changed: its findings arriving do)
        }

        public void Stop()
        {
            timer.Stop();
            hwbSoon.Stop();
            Forget(); // signed out or revoked: the next sign-in reports afresh
        }

        void Forget()
        {
            last = null;
            lastSent = DateTime.MinValue;
            lastChecked = DateTime.MinValue;
        }

        // At once (the remote control switch or the lock changed): the server decides who may connect from it.
        public void Now(string why)
        {
            if (unsupported || app.Api == null || app.Conn != Conn.Online) return;
            Report(why, true);
        }

        // Plugged in or out, battery level notifications (SystemEvents), and the minute timer.
        public void CheckBattery()
        {
            if (unsupported || app.Api == null || app.Conn != Conn.Online) return;
            if (BatteryChanged(Battery())) Report("battery", true);
        }

        void Tick()
        {
            if (app.Conn != Conn.Online) return;
            CheckUps();
            if (DateTime.UtcNow - lastChecked >= Check - TimeSpan.FromSeconds(30)) Report("check", DateTime.UtcNow - lastSent >= Refresh);
            else { CheckBattery(); CheckScreens(); }
        }

        // (1.46, Beam 1.58) Where HW Blackbox reads a UPS: its part read again every minute (HwBlackbox.RefreshUps), and
        // the report sent at once when what it says changed: on battery, back on wall power, not answering, a warning,
        // the wall voltage out of its range (HwBlackbox.UpsSignature). Its numbers go with the 15-minute check (UpsMoved).
        bool upsBusy;
        void CheckUps()
        {
            if (unsupported || app.Api == null || upsBusy || !app.ServerHas("hw-blackbox") || !HwBlackbox.HasUps) return;
            upsBusy = true;
            var cfg = app.Cfg;
            Task.Run(() => HwBlackbox.RefreshUps(cfg)).ContinueWith(t => app.Post(() =>
            {
                upsBusy = false;
                if (t.Status != TaskStatus.RanToCompletion || t.Result == null || app.Conn != Conn.Online) return;
                var sent = Json.Obj(Json.Get(Part(last, "hwBlackbox"), "ups"));
                if (HwBlackbox.UpsSignature(t.Result) != HwBlackbox.UpsSignature(sent)) Report("ups", false);
            }));
        }

        // (1.44, Beam 1.56) someone signing in or out, a Remote Desktop session coming, going or reconnecting from another
        // computer: reported now (Changed compares them too)
        void CheckScreens()
        {
            if (unsupported || app.Api == null || app.Conn != Conn.Online || !app.ServerHas("work-screens") || sending) return;
            string now;
            try { now = BeamWork.Sessions.Signature(BeamWork.Sessions.Screens()); } catch { return; }
            if (now != BeamWork.Sessions.Signature(ScreensOf(last))) Report("screens", false);
        }

        static List<object> ScreensOf(Dictionary<string, object> d)
        {
            var a = Val(d, "screens") as object[];
            return a == null ? new List<object>() : a.ToList();
        }

        static Dictionary<string, object> Part(Dictionary<string, object> d, string key)
        {
            object v;
            return d != null && d.TryGetValue(key, out v) ? v as Dictionary<string, object> : null;
        }

        static object Val(Dictionary<string, object> d, string key)
        {
            object v;
            return d != null && d.TryGetValue(key, out v) ? v : null;
        }

        // A real change: ±5 %, charging flips, or crossing 20 % / 15 % (the server's low-battery alert).
        bool BatteryChanged(Dictionary<string, object> b)
        {
            var a = Part(last, "battery");
            if (a == null || b == null) return a != b;
            int level = (int)b["level"], lastLevel = (int)a["level"];
            if ((bool)b["charging"] != (bool)a["charging"] || Math.Abs(level - lastLevel) >= 5) return true;
            return (level <= 20) != (lastLevel <= 20) || (level <= 15) != (lastLevel <= 15);
        }

        // Free space moved by a gigabyte (or 2 %), or crossed the server's low-space line (or its re-arm line).
        static bool StorageChanged(Dictionary<string, object> a, Dictionary<string, object> b)
        {
            if (a == null || b == null) return a != b;
            long freeA = Convert.ToInt64(a["free"]), freeB = Convert.ToInt64(b["free"]), total = Convert.ToInt64(b["total"]);
            if (total != Convert.ToInt64(a["total"])) return true;
            long low = Math.Max(2L << 30, total / 20), rearm = low + low / 5;
            if ((freeA < low) != (freeB < low) || (freeA < rearm) != (freeB < rearm)) return true;
            return Math.Abs(freeA - freeB) >= Math.Max(1L << 30, total / 50);
        }

        bool Changed(Dictionary<string, object> body)
        {
            if (last == null) return true;
            if (BatteryChanged(Part(body, "battery"))) return true;
            if (StorageChanged(Part(last, "storage"), Part(body, "storage"))) return true;
            if (!Equals(Val(last, "os"), Val(body, "os")) || !Equals(Val(last, "remoteDesktop"), Val(body, "remoteDesktop"))) return true;
            if (!Equals(Val(last, "remoteControl"), Val(body, "remoteControl")) || !Equals(Val(last, "locked"), Val(body, "locked"))) return true;
            if (!Equals(Val(last, "commands"), Val(body, "commands"))) return true; // (1.25)
            if (!Equals(Val(last, "collect"), Val(body, "collect"))) return true; // (1.32)
            if (!Equals(Val(last, "startsWithWindows"), Val(body, "startsWithWindows")) || !Equals(Val(last, "startWanted"), Val(body, "startWanted"))) return true;
            if (SiteFinder.Signature(Val(last, "sites")) != SiteFinder.Signature(Val(body, "sites"))) return true; // (1.24)
            if (HwBlackbox.Signature(Part(last, "hwBlackbox")) != HwBlackbox.Signature(Part(body, "hwBlackbox"))) return true; // (1.27)
            if (HwBlackbox.UpsMoved(Part(last, "hwBlackbox"), Part(body, "hwBlackbox"))) return true; // (1.46) the UPS's numbers
            if (RdpSignature(Part(last, "rdpGraphics")) != RdpSignature(Part(body, "rdpGraphics"))) return true; // (1.30)
            if (WorkHealth.Signature(Part(last, "health")) != WorkHealth.Signature(Part(body, "health"))) return true; // (1.42)
            if (BeamWork.Sessions.Signature(ScreensOf(last)) != BeamWork.Sessions.Signature(ScreensOf(body))) return true; // (1.44)
            return string.Join(",", (string[])last["macs"]) != string.Join(",", (string[])body["macs"]);
        }

        async void Report(string why, bool force)
        {
            var api = app.Api;
            if (api == null || unsupported) return;
            if (sending) { again = true; againForce |= force; return; }
            sending = true;
            try
            {
                var body = await Task.Run(() => Collect());
                if (app.ServerHas("device-notifications")) { string host = HostName(); if (host != null) body["hostname"] = host; } // (1.38, Beam 1.48)
                lastChecked = DateTime.UtcNow;
                if (api != app.Api) return;
                // Beam 1.6: the remote control switch and the lock (only to a server that knows them: others answer 400).
                if (app.ServerHas("remote-control") && app.Rc != null)
                {
                    body["remoteControl"] = app.Cfg.AllowRemoteControl;
                    body["locked"] = app.Rc.Locked;
                }
                // (1.25, Beam 1.32) "Allow commands too": the devices that may control this PC may run commands on it
                if (app.ServerHas("commands") && app.Commands != null) body["commands"] = app.Commands.Allowed;
                // (1.32, Beam 1.41) "Let approved devices collect logs" (read only)
                if (app.ServerHas("collect") && app.Collector != null) body["collect"] = app.Collector.Allowed;
                // Beam 1.20 (app 1.14): for the setup check, whether Windows' own startup list has this app (and whether
                // its user wants it there). Only to a server that knows them: others answer 400.
                if (app.ServerHas("setup-check"))
                {
                    body["startsWithWindows"] = Autostart.IsEnabled(app.Cfg);
                    body["startWanted"] = app.Cfg.AutostartWanted != false;
                }
                // (1.23, Beam 1.30.1, the review's M28) Windows shows its prompts (UAC) on the normal screen here
                // ("Answer Windows' prompts"): any program on this PC could answer them. Device info says so.
                if (app.ServerHas("uac-status")) body["uacOnScreen"] = AdminHelper.PromptsOnScreen();
                // (1.24, Beam 1.31) the web pages this PC serves to the tailnet, for Beam's Sites list (Sites.cs)
                if (app.ServerHas("sites")) body["sites"] = await Task.Run(() => SiteFinder.Find());
                // (1.27, Beam 1.35) what HW Blackbox (the user's hardware monitor) says here, where it runs (HwBlackbox.cs)
                bool hwb = app.ServerHas("hw-blackbox");
                if (hwb)
                {
                    var cfg = app.Cfg;
                    var h = await Task.Run(() => HwBlackbox.Read(cfg));
                    if (h != null) body["hwBlackbox"] = h;
                }
                // (1.30, Beam 1.38, the 2026-11-21 audit's RD2) how Remote Desktop's picture is set up here (read only)
                bool rdp = app.ServerHas("rdp-graphics");
                if (rdp)
                {
                    var g = RdpGraphics();
                    if (g != null) body["rdpGraphics"] = g;
                }
                // (1.44, Beam 1.56) who's at which screen, a Remote Desktop session's client computer too (as the work agent's)
                if (app.ServerHas("work-screens"))
                {
                    try { body["screens"] = BeamWork.Sessions.Screens().ToArray(); } catch (Exception ex) { Log.Write("Status: no screens (" + ex.Message + ")"); }
                }
                // (1.42, Beam 1.54.1) this PC's health and the building hub's checks, as a work PC's agent reports them
                // (WorkHealth.cs; read off the UI thread, below normal; sent when something in it changed)
                if (app.ServerHas("work-health"))
                {
                    var cfg = app.Cfg;
                    var health = await Task.Run(() => WorkHealth.Read(cfg));
                    if (api != app.Api) return;
                    if (health != null) body["health"] = health;
                    else if (Part(last, "health") != null) body["health"] = Part(last, "health"); // (a read that failed: the last one stands)
                }
                if (!force && !Changed(body)) return;
                bool gone =!body.ContainsKey("battery") && Part(last, "battery") != null;
                bool rdpGone = rdp && !body.ContainsKey("rdpGraphics") && Part(last, "rdpGraphics") != null;
                if (rdpGone) body["rdpGraphics"] = null; // (Remote Desktop turned off here)
                if (gone) body["battery"] = null; // it went away (a UPS unplugged)
                bool hwbGone = hwb && !body.ContainsKey("hwBlackbox") && Part(last, "hwBlackbox") != null;
                if (hwbGone) body["hwBlackbox"] = null; // (uninstalled, or its dashboard turned off)
                await api.Call(HttpMethod.Put, "/api/devices/me/status", body, 20, CancellationToken.None);
                if (gone) body.Remove("battery");
                if (hwbGone) body.Remove("hwBlackbox");
                if (rdpGone) body.Remove("rdpGraphics");
                bool first = lastSent == DateTime.MinValue;
                lastSent = DateTime.UtcNow;
                last = body;
                if (first || why != "check") Log.Write("Status sent (" + why + ")");
            }
            catch (ApiException ex)
            {
                if (ex.Status == 404 || ex.Status == 405)
                {
                    unsupported = true;
                    Log.Write("Status: this Beam server doesn't take device status yet (older than 1.3)");
                }
                else if (ex.Status == 400)
                {
                    unsupported = true;
                    Log.Write("Status rejected by the server: " + ex.Message);
                }
                else Log.Write("Status: " + ex.Message);
            }
            catch (Exception ex) { Log.Write("Status: " + Api.Describe(ex)); }
            finally
            {
                sending = false;
                if (again)
                {
                    bool f = againForce;
                    again = againForce = false;
                    Report("changed", f);
                }
            }
        }

        // ------------------------------------------------------------------ what's reported

        // (1.38) This PC's own name, as the network knows it (a building monitor matches PCs by it); null if it isn't one.
        static string HostName()
        {
            string h;
            try { h = System.Net.Dns.GetHostName(); } catch { h = Environment.MachineName; }
            return !string.IsNullOrEmpty(h) && h.Length <= 253 && System.Text.RegularExpressions.Regex.IsMatch(h, "^[A-Za-z0-9][A-Za-z0-9._-]*$") ? h : null;
        }

        public static Dictionary<string, object> Collect()
        {
            var d = new Dictionary<string, object>();
            var battery = Battery();
            if (battery != null) d["battery"] = battery;
            var storage = SystemDrive();
            if (storage != null) d["storage"] = storage;
            string os = OsName();
            if (!string.IsNullOrEmpty(os)) d["os"] = os;
            d["macs"] = PhysicalMacs().ToArray();
            d["remoteDesktop"] = RemoteDesktopOn();
            return d;
        }

        // { level 0-100, charging } or null when this PC has no battery (desktops) or Windows doesn't know.
        public static Dictionary<string, object> Battery()
        {
            try
            {
                var ps = SystemInformation.PowerStatus;
                if ((ps.BatteryChargeStatus & BatteryChargeStatus.NoSystemBattery) != 0 || ps.BatteryChargeStatus == BatteryChargeStatus.Unknown) return null;
                float pct = ps.BatteryLifePercent;
                if (pct < 0 || pct > 1) return null; // 255: unknown
                var b = new Dictionary<string, object>();
                b["level"] = (int)Math.Round(pct * 100);
                b["charging"] = ps.PowerLineStatus == PowerLineStatus.Online || (ps.BatteryChargeStatus & BatteryChargeStatus.Charging) != 0;
                return b;
            }
            catch { return null; }
        }

        static Dictionary<string, object> SystemDrive()
        {
            try
            {
                string root = Path.GetPathRoot(Environment.GetFolderPath(Environment.SpecialFolder.Windows));
                if (string.IsNullOrEmpty(root)) root = "C:\\";
                var drive = new DriveInfo(root);
                if (!drive.IsReady) return null;
                var s = new Dictionary<string, object>();
                s["free"] = drive.AvailableFreeSpace;
                s["total"] = drive.TotalSize;
                return s;
            }
            catch { return null; }
        }

        static RegistryKey Hklm()
        {
            return RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, Environment.Is64BitOperatingSystem ? RegistryView.Registry64 : RegistryView.Default);
        }

        static object Value(string key, string name)
        {
            try
            {
                using (var hklm = Hklm())
                using (var k = hklm.OpenSubKey(key))
                    return k != null ? k.GetValue(name) : null;
            }
            catch { return null; }
        }

        const string CurrentVersion = @"SOFTWARE\Microsoft\Windows NT\CurrentVersion";

        // "Windows 11 Pro 24H2". Windows 11 still calls itself "Windows 10" in ProductName; the build number tells.
        public static string OsName()
        {
            string product = (Value(CurrentVersion, "ProductName") as string ?? "Windows").Trim();
            string display = Value(CurrentVersion, "DisplayVersion") as string ?? Value(CurrentVersion, "ReleaseId") as string;
            int build;
            int.TryParse(Value(CurrentVersion, "CurrentBuildNumber") as string ?? "", out build);
            if (build >= 22000 && product.StartsWith("Windows 10", StringComparison.OrdinalIgnoreCase)) product = "Windows 11" + product.Substring(10);
            string s = product + (string.IsNullOrEmpty(display) ? "" : " " + display.Trim());
            return s.Length > 60 ? s.Substring(0, 60) : s;
        }

        // Remote Desktop accepts connections: not a Home edition, and fDenyTSConnections is 0 (Group Policy first).
        public static bool RemoteDesktopOn()
        {
            string edition = Value(CurrentVersion, "EditionID") as string ?? "";
            if (edition.StartsWith("Core", StringComparison.OrdinalIgnoreCase)) return false;
            object policy = Value(@"SOFTWARE\Policies\Microsoft\Windows NT\Terminal Services", "fDenyTSConnections");
            if (policy is int) return (int)policy == 0;
            object deny = Value(@"SYSTEM\CurrentControlSet\Control\Terminal Server", "fDenyTSConnections");
            return deny is int && (int)deny == 0;
        }

        // (1.30, Beam 1.38, the 2026-11-21 audit's RD2) What decides Remote Desktop's picture on this PC, read only (Beam
        // never changes these; they're the user's to set): the three Group Policy settings under Remote Desktop Session
        // Host -> Remote Session Environment (names as in Windows' TerminalServer.admx: bEnumerateHWBeforeSW "Use hardware
        // graphics adapters...", AVC444ModePreferred, AVCHardwareEncodePreferred; 1 enabled, 0 disabled, absent = not
        // configured, then left out) and DWMFRAMEINTERVAL, the frame-rate limit (15 = 60 fps, Microsoft's KB 2885213:
        // fps = value x 4; absent = Windows' 30). Null while Remote Desktop is off here.
        public static Dictionary<string, object> RdpGraphics()
        {
            if (!RemoteDesktopOn()) return null;
            const string policies = @"SOFTWARE\Policies\Microsoft\Windows NT\Terminal Services";
            var d = new Dictionary<string, object>();
            Flag(d, "gpu", Value(policies, "bEnumerateHWBeforeSW"));
            Flag(d, "avc444", Value(policies, "AVC444ModePreferred"));
            Flag(d, "hwEncode", Value(policies, "AVCHardwareEncodePreferred"));
            object interval = Value(@"SYSTEM\CurrentControlSet\Control\Terminal Server\WinStations", "DWMFRAMEINTERVAL");
            if (interval is int && (int)interval >= 1) d["fps"] = Math.Min(60, (int)interval * 4);
            return d;
        }

        static void Flag(Dictionary<string, object> d, string key, object value)
        {
            if (value is int) d[key] = (int)value != 0;
        }

        static string RdpSignature(Dictionary<string, object> g)
        {
            if (g == null) return "";
            return string.Join(",", g.OrderBy(kv => kv.Key, StringComparer.Ordinal).Select(kv => kv.Key + "=" + kv.Value));
        }

        static readonly string[] VirtualWords = {
            "virtual", "hyper-v", "vethernet", "vpn", "tap-", "tap adapter", "tap-windows", "wintun", "wireguard", "tailscale",
            "zerotier", "vmware", "virtualbox", "npcap", "loopback", "bluetooth", "wi-fi direct", "miniport", "teredo",
            "isatap", "pseudo", "kernel debug", "docker", "wsl", "hamachi", "openvpn", "anyconnect", "globalprotect", "fortinet" };

        // MACs of physical Ethernet and Wi-Fi adapters (at most 8, working ones first). Virtual, VPN, Hyper-V,
        // Tailscale, Bluetooth and loopback adapters are left out.
        public static List<string> PhysicalMacs()
        {
            var list = new List<string>();
            try
            {
                var physical = PhysicalAdapterIds();
                var nics = NetworkInterface.GetAllNetworkInterfaces()
                    .OrderBy(n => n.OperationalStatus == OperationalStatus.Up ? 0 : 1)
                    .ThenBy(n => n.NetworkInterfaceType == NetworkInterfaceType.Wireless80211 ? 1 : 0);
                foreach (var ni in nics)
                {
                    var t = ni.NetworkInterfaceType;
                    if (t != NetworkInterfaceType.Ethernet && t != NetworkInterfaceType.GigabitEthernet && t != NetworkInterfaceType.FastEthernetT
                        && t != NetworkInterfaceType.FastEthernetFx && t != NetworkInterfaceType.Ethernet3Megabit && t != NetworkInterfaceType.Wireless80211) continue;
                    string text = ((ni.Description ?? "") + " " + (ni.Name ?? "")).ToLowerInvariant();
                    if (VirtualWords.Any(w => text.Contains(w))) continue;
                    if (physical != null && !physical.Contains(ni.Id)) continue;
                    var mac = ni.GetPhysicalAddress().GetAddressBytes();
                    if (mac.Length != 6 || mac.All(b => b == 0) || (mac[0] & 1) != 0) continue;
                    string s = string.Join(":", mac.Select(b => b.ToString("x2")));
                    if (!list.Contains(s)) list.Add(s);
                    if (list.Count == 8) break;
                }
            }
            catch (Exception ex) { Log.Error("Network adapters", ex); }
            return list;
        }

        // Adapter GUIDs Windows marks as physical (NCF_PHYSICAL in the network adapter class key), or null if unreadable.
        static HashSet<string> PhysicalAdapterIds()
        {
            try
            {
                var ids = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                using (var hklm = Hklm())
                using (var cls = hklm.OpenSubKey(@"SYSTEM\CurrentControlSet\Control\Class\{4d36e972-e325-11ce-bfc1-08002be10318}"))
                {
                    if (cls == null) return null;
                    foreach (string sub in cls.GetSubKeyNames())
                    {
                        try
                        {
                            using (var k = cls.OpenSubKey(sub))
                            {
                                if (k == null) continue;
                                string id = k.GetValue("NetCfgInstanceId") as string;
                                object ch = k.GetValue("Characteristics");
                                if (id != null && ch is int && ((int)ch & 0x4) != 0) ids.Add(id);
                            }
                        }
                        catch { } // e.g. "Properties": not readable, not an adapter
                    }
                }
                return ids.Count > 0 ? ids : null;
            }
            catch { return null; }
        }
    }
}
