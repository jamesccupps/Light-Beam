// What the agent tells Beam about its PC (Device info): Windows, the hardware, the system drive, a battery if it has one,
// its network cards (for Wake-on-LAN), whether Remote Desktop is on, when it started, that it takes commands.
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Management;
using System.Net.NetworkInformation;
using System.Runtime.InteropServices;
using Microsoft.Win32;

namespace BeamWork
{
    static class Status
    {
        static string model;
        // (1.4) Beam's version (its hello): a status field it doesn't know makes it refuse the whole report
        public static string ServerVersion;

        public static Dictionary<string, object> Read()
        {
            var d = new Dictionary<string, object>();
            d["os"] = WindowsName();
            d["hostname"] = Machine.Name; // (1.2: a building monitor matches PCs by it)
            string m = Model();
            if (!string.IsNullOrEmpty(m)) d["model"] = m;
            try
            {
                var drive = new DriveInfo(Path.GetPathRoot(Environment.SystemDirectory));
                var storage = new Dictionary<string, object>();
                storage["free"] = drive.AvailableFreeSpace;
                storage["total"] = drive.TotalSize;
                d["storage"] = storage;
            }
            catch { }
            var battery = Battery();
            if (battery != null) d["battery"] = battery;
            var macs = Macs();
            if (macs.Count > 0) d["macs"] = macs.ToArray();
            d["remoteDesktop"] = RemoteDesktopOn();
            d["bootedAt"] = (long)(DateTime.UtcNow - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds - (long)Native.GetTickCount64();
            d["commands"] = true;
            d["collect"] = true; // (1.4: Beam's collect requests, read only: always on a work PC)
            var screens = ServerVersion != null && !Update.Newer("1.50.0", ServerVersion) ? Screens() : new List<object>();
            if (screens.Count > 0) d["screens"] = screens.ToArray(); // (1.4, Beam 1.50: the console and Remote Desktop sessions)
            d["remoteControl"] = true; // (the agent's screen: always, the sign-in screen too)
            d["health"] = Health.Read(); // (1.3, Beam 1.49: disks, drives, memory, the System log's records, the findings)
            return d;
        }

        // "Windows 11 Pro 24H2 (build 26100.2605)": Windows 11 still calls itself Windows 10 in ProductName.
        public static string WindowsName()
        {
            try
            {
                using (var k = Registry.LocalMachine.OpenSubKey(@"SOFTWARE\Microsoft\Windows NT\CurrentVersion"))
                {
                    string name = (k.GetValue("ProductName") as string) ?? "Windows";
                    string build = (k.GetValue("CurrentBuild") as string) ?? "";
                    int b;
                    if (int.TryParse(build, out b) && b >= 22000 && name.StartsWith("Windows 10", StringComparison.Ordinal)) name = "Windows 11" + name.Substring(10);
                    string display = k.GetValue("DisplayVersion") as string;
                    object ubr = k.GetValue("UBR");
                    return name + (string.IsNullOrEmpty(display) ? "" : " " + display) + (build.Length > 0 ? " (build " + build + (ubr != null ? "." + ubr : "") + ")" : "");
                }
            }
            catch { return "Windows"; }
        }

        static string Model()
        {
            if (model != null) return model;
            try
            {
                using (var s = new ManagementObjectSearcher("SELECT Manufacturer, Model FROM Win32_ComputerSystem"))
                    foreach (ManagementObject o in s.Get())
                    {
                        string maker = Placeholder(Convert.ToString(o["Manufacturer"])), name = Placeholder(Convert.ToString(o["Model"]));
                        model = (name.StartsWith(maker, StringComparison.OrdinalIgnoreCase) || maker.Length == 0 ? name : maker + " " + name).Trim();
                    }
            }
            catch { model = ""; }
            return model ?? "";
        }

        // (1.0.1) What a board maker left unfilled says nothing: "To Be Filled By O.E.M.", "System manufacturer"…
        static string Placeholder(string s)
        {
            string t = (s ?? "").Trim();
            return System.Text.RegularExpressions.Regex.IsMatch(t, @"^(to be filled by o\.?e\.?m\.?|system (manufacturer|product name)|default string|o\.?e\.?m\.?|not applicable|none|unknown)$", System.Text.RegularExpressions.RegexOptions.IgnoreCase) ? "" : t;
        }

        static Dictionary<string, object> Battery()
        {
            Native.SYSTEM_POWER_STATUS p;
            if (!Native.GetSystemPowerStatus(out p) || p.BatteryFlag == 128 || p.BatteryFlag == 255 || p.BatteryLifePercent > 100) return null;
            var b = new Dictionary<string, object>();
            b["level"] = (int)p.BatteryLifePercent;
            b["charging"] = (p.BatteryFlag & 8) != 0;
            return b;
        }

        // The wired and Wi-Fi cards' addresses (Wake-on-LAN through another PC on its network).
        static List<string> Macs()
        {
            var list = new List<string>();
            try
            {
                foreach (var n in NetworkInterface.GetAllNetworkInterfaces())
                {
                    if (n.NetworkInterfaceType != NetworkInterfaceType.Ethernet && n.NetworkInterfaceType != NetworkInterfaceType.Wireless80211) continue;
                    if (n.Description.IndexOf("virtual", StringComparison.OrdinalIgnoreCase) >= 0 || n.Description.IndexOf("Tailscale", StringComparison.OrdinalIgnoreCase) >= 0) continue;
                    byte[] a = n.GetPhysicalAddress().GetAddressBytes();
                    if (a.Length != 6) continue;
                    string mac = string.Join(":", a.Select(x => x.ToString("x2")));
                    if (!list.Contains(mac)) list.Add(mac);
                    if (list.Count == 8) break;
                }
            }
            catch { }
            return list;
        }

        // (1.4) Who is at which screen (only an active Remote Desktop session can be controlled); (1.8.0) read in
        // Sessions.cs, shared with the Windows app, with each Remote Desktop session's client computer.
        public static List<object> Screens() { return Sessions.Screens(); }

        // Whether a session is active now (a Remote Desktop one to control).
        public static bool Active(int session)
        {
            foreach (Dictionary<string, object> x in Screens()) if ((int)x["id"] == session) return (string)x["state"] == "active";
            return false;
        }

        static bool RemoteDesktopOn()
        {
            try
            {
                using (var k = Registry.LocalMachine.OpenSubKey(@"SYSTEM\CurrentControlSet\Control\Terminal Server"))
                    return k != null && Convert.ToInt32(k.GetValue("fDenyTSConnections", 1)) == 0;
            }
            catch { return false; }
        }
    }
}
