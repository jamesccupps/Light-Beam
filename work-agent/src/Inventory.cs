// (1.7.0, Beam 1.55; the Windows app 1.43) The building hub's second list (its chat, 2026-12-11, the user: "All six"):
// network settings, what starts by itself, local accounts, installed programs, firewall / SMBv1 / hosts / root
// certificates. Read only. Like services and tasks: a program's path and flags, never its arguments. Compiled into the
// Windows app too (as the signed-in user: what needs an administrator is left out, a part logged once).
//   health.network   { adapters: [{ name, description, mac, dhcp, ipv4: ["a.b.c.d/nn"], gateway, dns, ssid? }], proxy: { winhttp?, users } }
//   health.autostart { total, added: [{ where, name, run, flags?, account?, at }], removed: [{ where, name, account?, at }], more? }
//   health.accounts  { users: [{ name, enabled, lastLogon?, passwordSet? }], admins, rdpUsers: [{ name, sid }], rdp: { enabled, nla }, laps }
//   health.programs  { total, hash, items?, added, removed, more? } (items: when the list changed, once a day, or always in the app)
//   health.security  { firewall: { domain, private, public }, smb1: { server, client }, hosts: { sha256, lines, tailscale? }, roots: { total, hash, added, removed, more? } }
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Management;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using Microsoft.Win32;

namespace BeamWork
{
    static partial class Security
    {
        static List<Item> autostart;
        static Dictionary<string, object> accounts;
        static Hard hardening;
        static string programsSentHash;
        static DateTime programsSentAt = DateTime.MinValue;
        // (the Windows app) its reports go only when something changed: the whole programs list with each
        public static bool FullListsEveryTime = false;

        static ManagementObjectCollection Wmi(string scope, string wql)
        {
            var s = new ManagementObjectSearcher(new ManagementScope(scope), new ObjectQuery(wql));
            s.Options.Timeout = TimeSpan.FromSeconds(15);
            return s.Get();
        }

        static string Iso(long ms) { return new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc).AddMilliseconds(ms).ToString("yyyy-MM-dd'T'HH:mm:ss'Z'", CultureInfo.InvariantCulture); }

        static string SidName(string sid)
        {
            try { return new SecurityIdentifier(sid).Translate(typeof(NTAccount)).Value; } catch { return sid; }
        }

        static string Sha256Hex(byte[] b) { using (var h = SHA256.Create()) return string.Concat(h.ComputeHash(b).Select(x => x.ToString("x2"))); }

        // ---- network: each connected adapter, the proxy

        static Dictionary<string, object> Network()
        {
            var list = new List<object>();
            foreach (var ni in NetworkInterface.GetAllNetworkInterfaces())
            {
                if (list.Count >= 16) break;
                if (ni.OperationalStatus != OperationalStatus.Up || ni.NetworkInterfaceType == NetworkInterfaceType.Loopback || ni.NetworkInterfaceType == NetworkInterfaceType.Tunnel) continue;
                var a = new Dictionary<string, object>();
                a["name"] = Cut(ni.Name, 80);
                a["description"] = Cut(ni.Description, 120);
                byte[] mac = ni.GetPhysicalAddress().GetAddressBytes();
                if (mac.Length == 6) a["mac"] = string.Join(":", mac.Select(x => x.ToString("x2")));
                IPInterfaceProperties p;
                try { p = ni.GetIPProperties(); } catch { continue; }
                bool dhcp = false;
                try { var v4 = p.GetIPv4Properties(); dhcp = v4 != null && v4.IsDhcpEnabled; } catch { }
                a["dhcp"] = dhcp;
                a["ipv4"] = p.UnicastAddresses.Where(u => u.Address.AddressFamily == AddressFamily.InterNetwork).Select(u => (object)(u.Address + "/" + u.PrefixLength)).Take(8).ToArray();
                a["gateway"] = p.GatewayAddresses.Select(g => g.Address).Where(g => g.AddressFamily == AddressFamily.InterNetwork || (g.AddressFamily == AddressFamily.InterNetworkV6 && !g.IsIPv6LinkLocal))
                    .Select(g => (object)g.ToString()).Distinct().Take(4).ToArray();
                a["dns"] = p.DnsAddresses.Where(x => !(x.AddressFamily == AddressFamily.InterNetworkV6 && x.IsIPv6SiteLocal)).Select(x => (object)x.ToString()).Distinct().Take(8).ToArray();
                if (ni.NetworkInterfaceType == NetworkInterfaceType.Wireless80211) { string ssid = Ssid(ni.Id); if (!string.IsNullOrEmpty(ssid)) a["ssid"] = Cut(ssid, 64); }
                list.Add(a);
            }
            var d = new Dictionary<string, object>();
            d["adapters"] = list.ToArray();
            var proxy = new Dictionary<string, object>();
            string winhttp = WinHttpProxy();
            if (!string.IsNullOrEmpty(winhttp)) proxy["winhttp"] = Cut(winhttp, 200);
            proxy["users"] = UserProxies().ToArray();
            d["proxy"] = proxy;
            return d;
        }

        [DllImport("wlanapi.dll")] static extern int WlanOpenHandle(uint clientVersion, IntPtr reserved, out uint negotiated, out IntPtr handle);
        [DllImport("wlanapi.dll")] static extern int WlanCloseHandle(IntPtr handle, IntPtr reserved);
        [DllImport("wlanapi.dll")] static extern int WlanQueryInterface(IntPtr handle, ref Guid iface, int opCode, IntPtr reserved, out int size, out IntPtr data, IntPtr valueType);
        [DllImport("wlanapi.dll")] static extern void WlanFreeMemory(IntPtr p);

        // The Wi-Fi network an adapter is on (wlan_intf_opcode_current_connection: WLAN_CONNECTION_ATTRIBUTES, its DOT11_SSID
        // at 520: the state, the mode, the 256-character profile name before it). Nothing where there's no Wi-Fi service.
        static string Ssid(string adapterId)
        {
            Guid g;
            if (!Guid.TryParse(adapterId, out g)) return null;
            IntPtr h = IntPtr.Zero, data = IntPtr.Zero;
            try
            {
                uint v;
                if (WlanOpenHandle(2, IntPtr.Zero, out v, out h) != 0) return null;
                int size;
                if (WlanQueryInterface(h, ref g, 7, IntPtr.Zero, out size, out data, IntPtr.Zero) != 0 || size < 556) return null;
                int len = Marshal.ReadInt32(data, 520);
                if (len <= 0 || len > 32) return null;
                var b = new byte[len];
                Marshal.Copy(data + 524, b, 0, len);
                return Encoding.UTF8.GetString(b);
            }
            catch { return null; }
            finally
            {
                if (data != IntPtr.Zero) WlanFreeMemory(data);
                if (h != IntPtr.Zero) WlanCloseHandle(h, IntPtr.Zero);
            }
        }

        [StructLayout(LayoutKind.Sequential)] struct WINHTTP_PROXY_INFO { public int AccessType; public IntPtr Proxy, Bypass; }
        [DllImport("winhttp.dll", SetLastError = true)] static extern bool WinHttpGetDefaultProxyConfiguration(ref WINHTTP_PROXY_INFO info);
        [DllImport("kernel32.dll")] static extern IntPtr GlobalFree(IntPtr p);

        // netsh winhttp's proxy (machine-wide, for services): only when one is set (WINHTTP_ACCESS_TYPE_NAMED_PROXY)
        static string WinHttpProxy()
        {
            var info = new WINHTTP_PROXY_INFO();
            try
            {
                if (!WinHttpGetDefaultProxyConfiguration(ref info)) return null;
                string p = info.AccessType == 3 && info.Proxy != IntPtr.Zero ? Marshal.PtrToStringUni(info.Proxy) : null;
                string bypass = info.Bypass != IntPtr.Zero ? Marshal.PtrToStringUni(info.Bypass) : null;
                return string.IsNullOrEmpty(p) ? null : p + (string.IsNullOrEmpty(bypass) ? "" : " (bypass " + bypass + ")");
            }
            catch { return null; }
            finally
            {
                if (info.Proxy != IntPtr.Zero) GlobalFree(info.Proxy);
                if (info.Bypass != IntPtr.Zero) GlobalFree(info.Bypass);
            }
        }

        // Each signed-in user's proxy (Internet Settings in their hive): on, its server, an automatic script.
        static IEnumerable<object> UserProxies()
        {
            var list = new List<object>();
            foreach (string sid in UserSids())
                try
                {
                    using (var k = Registry.Users.OpenSubKey(sid + @"\Software\Microsoft\Windows\CurrentVersion\Internet Settings"))
                    {
                        if (k == null) continue;
                        object en = k.GetValue("ProxyEnable");
                        string server = k.GetValue("ProxyServer") as string, pac = k.GetValue("AutoConfigURL") as string;
                        bool on = en is int && (int)en != 0;
                        if (!on && string.IsNullOrEmpty(pac)) continue;
                        var u = new Dictionary<string, object>();
                        u["user"] = Cut(SidName(sid), 100);
                        u["enabled"] = on;
                        if (!string.IsNullOrEmpty(server)) u["server"] = Cut(server, 200);
                        if (!string.IsNullOrEmpty(pac)) u["autoConfig"] = Cut(pac, 200);
                        list.Add(u);
                    }
                }
                catch { }
            return list;
        }

        // The loaded hives of people (S-1-5-21-…), not their _Classes halves.
        static IEnumerable<string> UserSids()
        {
            try { return Registry.Users.GetSubKeyNames().Where(s => s.StartsWith("S-1-5-21-", StringComparison.Ordinal) && !s.EndsWith("_Classes", StringComparison.OrdinalIgnoreCase)).ToList(); }
            catch { return new List<string>(); }
        }

        // ---- what starts by itself (beyond services and tasks)

        static Item Auto(string where, string name, string command, string account, string run = null, string[] extraFlags = null)
        {
            string exe, args;
            Split(command ?? "", out exe, out args);
            var it = new Item();
            it.Fields["where"] = where;
            it.Fields["name"] = Cut(name, 200);
            it.Fields["run"] = Cut(run ?? exe, 260);
            var flags = Flags((command ?? "")).Concat(extraFlags ?? new string[0]).Distinct().ToArray();
            if (flags.Length > 0) it.Fields["flags"] = flags;
            if (!string.IsNullOrEmpty(account)) it.Fields["account"] = Cut(account, 100);
            return it;
        }

        static string AutostartKey(Item a) { object acc; return (string)a.Fields["where"] + "|" + (a.Fields.TryGetValue("account", out acc) ? (string)acc : "") + "|" + (string)a.Fields["name"]; }

        static Dictionary<string, object> AutostartGone(string key)
        {
            var p = key.Split(new[] { '|' }, 3);
            var d = new Dictionary<string, object>();
            d["where"] = p[0];
            d["name"] = p.Length > 2 ? p[2] : "";
            if (p.Length > 2 && p[1].Length > 0) d["account"] = p[1];
            return d;
        }

        static List<Item> ReadAutostart()
        {
            var list = new List<Item>();
            const string RunPath = @"Software\Microsoft\Windows\CurrentVersion\";
            foreach (var view in new[] { RegistryView.Registry64, RegistryView.Registry32 })
            {
                if (view == RegistryView.Registry32 && !Environment.Is64BitOperatingSystem) continue;
                foreach (var key in new[] { "Run", "RunOnce" })
                    try
                    {
                        using (var b = RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, view))
                        using (var k = b.OpenSubKey(RunPath + key))
                            if (k != null)
                                foreach (string n in k.GetValueNames())
                                    list.Add(Auto("HKLM " + key + (view == RegistryView.Registry32 ? " (32-bit)" : ""), n.Length == 0 ? "(default)" : n, Convert.ToString(k.GetValue(n), CultureInfo.InvariantCulture), null));
                    }
                    catch { }
            }
            foreach (string sid in UserSids())
                foreach (var key in new[] { "Run", "RunOnce" })
                    try
                    {
                        using (var k = Registry.Users.OpenSubKey(sid + "\\" + RunPath + key))
                            if (k != null)
                                foreach (string n in k.GetValueNames())
                                    list.Add(Auto("HKCU " + key, n.Length == 0 ? "(default)" : n, Convert.ToString(k.GetValue(n), CultureInfo.InvariantCulture), SidName(sid)));
                    }
                    catch { }
            // Winlogon's shell and Userinit, when they aren't Windows' own
            try
            {
                using (var k = Registry.LocalMachine.OpenSubKey(@"SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon"))
                    if (k != null)
                    {
                        string shell = (k.GetValue("Shell") as string ?? "").Trim(), userinit = (k.GetValue("Userinit") as string ?? "").Trim().TrimEnd(',').Trim();
                        if (shell.Length > 0 && !shell.Equals("explorer.exe", StringComparison.OrdinalIgnoreCase)) list.Add(Auto("Winlogon", "Shell", shell, null));
                        if (userinit.Length > 0 && !userinit.Equals(Path.Combine(System32, "userinit.exe"), StringComparison.OrdinalIgnoreCase) && !userinit.Equals("userinit.exe", StringComparison.OrdinalIgnoreCase))
                            list.Add(Auto("Winlogon", "Userinit", userinit, null));
                    }
            }
            catch { }
            // Startup folders: everyone's, then each profile's
            StartupFolder(list, Environment.GetFolderPath(Environment.SpecialFolder.CommonStartup), "Startup (all users)", null);
            try
            {
                using (var profiles = Registry.LocalMachine.OpenSubKey(@"SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList"))
                    if (profiles != null)
                        foreach (string sid in profiles.GetSubKeyNames().Where(s => s.StartsWith("S-1-5-21-", StringComparison.Ordinal)))
                            using (var p = profiles.OpenSubKey(sid))
                            {
                                string home = p == null ? null : p.GetValue("ProfileImagePath") as string;
                                if (!string.IsNullOrEmpty(home)) StartupFolder(list, Path.Combine(home, @"AppData\Roaming\Microsoft\Windows\Start Menu\Programs\Startup"), "Startup", SidName(sid));
                            }
            }
            catch { }
            // WMI's permanent event consumers: a program or a script Windows runs when something happens (administrators only)
            try
            {
                foreach (ManagementBaseObject o in Wmi(@"\\.\root\subscription", "SELECT Name, ExecutablePath, CommandLineTemplate FROM CommandLineEventConsumer"))
                    using (o)
                    {
                        string cmd = Convert.ToString(o["CommandLineTemplate"], CultureInfo.InvariantCulture);
                        if (string.IsNullOrEmpty(cmd)) cmd = Convert.ToString(o["ExecutablePath"], CultureInfo.InvariantCulture);
                        list.Add(Auto("WMI", Convert.ToString(o["Name"], CultureInfo.InvariantCulture) ?? "", cmd, null));
                    }
                foreach (ManagementBaseObject o in Wmi(@"\\.\root\subscription", "SELECT Name, ScriptingEngine, ScriptFileName FROM ActiveScriptEventConsumer"))
                    using (o)
                    {
                        string file = Convert.ToString(o["ScriptFileName"], CultureInfo.InvariantCulture);
                        string engine = Convert.ToString(o["ScriptingEngine"], CultureInfo.InvariantCulture) ?? "";
                        list.Add(Auto("WMI", Convert.ToString(o["Name"], CultureInfo.InvariantCulture) ?? "", "", null, string.IsNullOrEmpty(file) ? "ActiveScript (" + Cut(engine, 40) + ")" : Full(file), new[] { "script" }));
                    }
            }
            catch (Exception ex) { if (said.Add("wmi consumers")) Log.Write("Security: no WMI event consumers (" + ex.Message + ")"); }
            return list.Take(500).ToList();
        }

        static void StartupFolder(List<Item> list, string dir, string where, string account)
        {
            try
            {
                if (string.IsNullOrEmpty(dir) || !Directory.Exists(dir)) return;
                foreach (string f in Directory.EnumerateFiles(dir).Take(100))
                {
                    string name = Path.GetFileName(f);
                    if (name.Equals("desktop.ini", StringComparison.OrdinalIgnoreCase)) continue;
                    string command = f;
                    if (f.EndsWith(".lnk", StringComparison.OrdinalIgnoreCase))
                        try
                        {
                            object shell = Activator.CreateInstance(Type.GetTypeFromProgID("WScript.Shell", true));
                            object lnk = Call(shell, "CreateShortcut", f);
                            string target = Convert.ToString(Get(lnk, "TargetPath"), CultureInfo.InvariantCulture) ?? "";
                            string args = Convert.ToString(Get(lnk, "Arguments"), CultureInfo.InvariantCulture) ?? "";
                            if (target.Length > 0) command = "\"" + target + "\" " + args;
                        }
                        catch { }
                    list.Add(Auto(where, name, command, account));
                }
            }
            catch { }
        }

        // ---- local accounts, who is an administrator or may use Remote Desktop, Remote Desktop's own settings, LAPS

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        struct USER_INFO_2
        {
            public string name, password; public int passwordAge, priv; public string homeDir, comment; public int flags; public string scriptPath; public int authFlags;
            public string fullName, usrComment, parms, workstations; public int lastLogon, lastLogoff, acctExpires, maxStorage, unitsPerWeek; public IntPtr logonHours;
            public int badPwCount, numLogons; public string logonServer; public int countryCode, codePage;
        }
        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct LOCALGROUP_MEMBERS_INFO_2 { public IntPtr sid; public int sidUsage; public string domainAndName; }
        [DllImport("netapi32.dll", CharSet = CharSet.Unicode)] static extern int NetUserEnum(string server, int level, int filter, out IntPtr buf, int prefMax, out int read, out int total, ref int resume);
        [DllImport("netapi32.dll", CharSet = CharSet.Unicode)] static extern int NetLocalGroupGetMembers(string server, string group, int level, out IntPtr buf, int prefMax, out int read, out int total, IntPtr resume);
        [DllImport("netapi32.dll")] static extern int NetApiBufferFree(IntPtr buf);

        static Dictionary<string, object> ReadAccounts()
        {
            var d = new Dictionary<string, object>();
            var users = new List<object>();
            IntPtr buf;
            int read, total, resume = 0;
            long t = NowMs();
            if (NetUserEnum(null, 2, 2 /* FILTER_NORMAL_ACCOUNT */, out buf, -1, out read, out total, ref resume) == 0)
                try
                {
                    int size = Marshal.SizeOf(typeof(USER_INFO_2));
                    for (int i = 0; i < read && users.Count < 200; i++)
                    {
                        var u = (USER_INFO_2)Marshal.PtrToStructure(buf + i * size, typeof(USER_INFO_2));
                        var x = new Dictionary<string, object>();
                        x["name"] = Cut(u.name, 100);
                        x["enabled"] = (u.flags & 0x2) == 0; // UF_ACCOUNTDISABLE
                        if (u.lastLogon > 0) x["lastLogon"] = (long)(uint)u.lastLogon * 1000;
                        if (u.passwordAge >= 0) x["passwordSet"] = t - (long)(uint)u.passwordAge * 1000;
                        users.Add(x);
                    }
                }
                finally { NetApiBufferFree(buf); }
            d["users"] = users.ToArray();
            d["admins"] = Members("S-1-5-32-544").ToArray();
            d["rdpUsers"] = Members("S-1-5-32-555").ToArray();
            var rdp = new Dictionary<string, object>();
            object deny = PolicyOr(@"SOFTWARE\Policies\Microsoft\Windows NT\Terminal Services", @"SYSTEM\CurrentControlSet\Control\Terminal Server", "fDenyTSConnections");
            rdp["enabled"] = deny is int && (int)deny == 0;
            object nla = PolicyOr(@"SOFTWARE\Policies\Microsoft\Windows NT\Terminal Services", @"SYSTEM\CurrentControlSet\Control\Terminal Server\WinStations\RDP-Tcp", "UserAuthentication");
            rdp["nla"] = nla is int && (int)nla != 0;
            d["rdp"] = rdp;
            d["laps"] = Laps();
            return d;
        }

        // A built-in group's members (by its SID: the name is in this Windows' language), as DOMAIN\name and SID.
        static List<object> Members(string groupSid)
        {
            var list = new List<object>();
            string group = SidName(groupSid);
            int slash = group.IndexOf('\\');
            if (slash >= 0) group = group.Substring(slash + 1);
            IntPtr buf;
            int read, total;
            if (NetLocalGroupGetMembers(null, group, 2, out buf, -1, out read, out total, IntPtr.Zero) != 0) return list;
            try
            {
                int size = Marshal.SizeOf(typeof(LOCALGROUP_MEMBERS_INFO_2));
                for (int i = 0; i < read && list.Count < 100; i++)
                {
                    var m = (LOCALGROUP_MEMBERS_INFO_2)Marshal.PtrToStructure(buf + i * size, typeof(LOCALGROUP_MEMBERS_INFO_2));
                    var x = new Dictionary<string, object>();
                    x["name"] = Cut(m.domainAndName ?? "", 120);
                    try { x["sid"] = new SecurityIdentifier(m.sid).Value; } catch { }
                    list.Add(x);
                }
            }
            finally { NetApiBufferFree(buf); }
            return list;
        }

        static object PolicyOr(string policyKey, string key, string name)
        {
            try
            {
                using (var p = Registry.LocalMachine.OpenSubKey(policyKey)) { object v = p == null ? null : p.GetValue(name); if (v != null) return v; }
                using (var k = Registry.LocalMachine.OpenSubKey(key)) return k == null ? null : k.GetValue(name);
            }
            catch { return null; }
        }

        // Windows LAPS (its policy, from Group Policy or Intune), the older Microsoft LAPS (AdmPwd), or none.
        static string Laps()
        {
            try
            {
                foreach (var key in new[] { @"SOFTWARE\Microsoft\Policies\LAPS", @"SOFTWARE\Policies\Microsoft\Windows\LAPS" })
                    using (var k = Registry.LocalMachine.OpenSubKey(key))
                    {
                        object b = k == null ? null : k.GetValue("BackupDirectory");
                        if (b is int && (int)b != 0) return "windows";
                    }
                using (var k = Registry.LocalMachine.OpenSubKey(@"SOFTWARE\Policies\Microsoft Services\AdmPwd"))
                {
                    object e = k == null ? null : k.GetValue("AdmPwdEnabled");
                    if (e is int && (int)e != 0) return "legacy";
                }
            }
            catch { }
            return "none";
        }

        // ---- installed programs

        static Dictionary<string, object> Programs(State state, ref bool changed)
        {
            var items = (installed ?? new List<Installed>()).Where(p => !p.Hidden)
                .GroupBy(p => p.Name + "|" + p.Version, StringComparer.OrdinalIgnoreCase).Select(g => g.First())
                .OrderBy(p => p.Name, StringComparer.OrdinalIgnoreCase).Take(1000).ToList();
            Func<Installed, Item> item = p =>
            {
                var it = new Item();
                it.Fields["name"] = Cut(p.Name, 200);
                if (p.Publisher.Length > 0) it.Fields["publisher"] = Cut(p.Publisher, 120);
                if (p.Version.Length > 0) it.Fields["version"] = Cut(p.Version, 60);
                if (Regex.IsMatch(p.Date, @"^\d{8}$")) it.Fields["installed"] = p.Date.Substring(0, 4) + "-" + p.Date.Substring(4, 2) + "-" + p.Date.Substring(6, 2);
                return it;
            };
            var d = Added("programs", items.Select(p => KV(p.Name + "|" + p.Version, item(p))), state, ref changed, key =>
            {
                var parts = key.Split(new[] { '|' }, 2);
                var r = new Dictionary<string, object>();
                r["name"] = Cut(parts[0], 200);
                if (parts.Length > 1 && parts[1].Length > 0) r["version"] = Cut(parts[1], 60);
                return r;
            });
            string hash = Sha256Hex(Encoding.UTF8.GetBytes(string.Join("\n", items.Select(p => p.Name + "|" + p.Version + "|" + p.Publisher).OrderBy(x => x, StringComparer.Ordinal))));
            d["hash"] = hash;
            // the whole list: when it changed, once a day, or always where reports are rare (the Windows app)
            if (FullListsEveryTime || hash != programsSentHash || DateTime.UtcNow - programsSentAt > TimeSpan.FromHours(24))
            {
                d["items"] = items.Select(p => (object)item(p).Fields).ToArray();
                programsSentHash = hash;
                programsSentAt = DateTime.UtcNow;
            }
            return d;
        }

        // ---- firewall, SMBv1, the hosts file, trusted root certificates

        sealed class Hard { public Dictionary<string, object> Firewall, Smb1, Hosts; public List<Item> Roots; }

        static Hard ReadHardening()
        {
            var h = new Hard();
            h.Firewall = new Dictionary<string, object>();
            foreach (var p in new[] { new[] { "domain", "DomainProfile" }, new[] { "private", "StandardProfile" }, new[] { "public", "PublicProfile" } })
            {
                object v = PolicyOr(@"SOFTWARE\Policies\Microsoft\WindowsFirewall\" + p[1], @"SYSTEM\CurrentControlSet\Services\SharedAccess\Parameters\FirewallPolicy\" + p[1], "EnableFirewall");
                if (v is int) h.Firewall[p[0]] = (int)v != 0;
            }
            h.Smb1 = new Dictionary<string, object>();
            try
            {
                foreach (ManagementBaseObject o in Wmi(@"\\.\root\Microsoft\Windows\SMB", "SELECT EnableSMB1Protocol FROM MSFT_SmbServerConfiguration"))
                    using (o) { object v = o["EnableSMB1Protocol"]; if (v is bool) h.Smb1["server"] = (bool)v; }
            }
            catch
            {
                object v = PolicyOr(@"SYSTEM\CurrentControlSet\Services\LanmanServer\Parameters", @"SYSTEM\CurrentControlSet\Services\LanmanServer\Parameters", "SMB1");
                if (v is int) h.Smb1["server"] = (int)v != 0;
            }
            try
            {
                using (var k = Registry.LocalMachine.OpenSubKey(@"SYSTEM\CurrentControlSet\Services\mrxsmb10"))
                {
                    object start = k == null ? null : k.GetValue("Start");
                    h.Smb1["client"] = k != null && !(start is int && (int)start == 4);
                }
            }
            catch { }
            try
            {
                string test = Agent.TestMode ? Environment.GetEnvironmentVariable("BEAMWORK_TEST_HOSTS") : null;
                h.Hosts = Hosts(File.ReadAllBytes(string.IsNullOrEmpty(test) ? Path.Combine(System32, @"drivers\etc\hosts") : test));
            }
            catch { }
            h.Roots = new List<Item>();
            foreach (var store in new[] { "Root", "AuthRoot" })
                try
                {
                    var s = new X509Store(store, StoreLocation.LocalMachine);
                    s.Open(OpenFlags.ReadOnly | OpenFlags.OpenExistingOnly);
                    try
                    {
                        foreach (var c in s.Certificates)
                        {
                            var it = new Item();
                            it.Fields["thumbprint"] = c.Thumbprint;
                            it.Fields["subject"] = Cut(c.Subject, 200);
                            it.Fields["store"] = store;
                            h.Roots.Add(it);
                            c.Reset();
                        }
                    }
                    finally { s.Close(); }
                }
                catch { }
            return h;
        }

        // (1.8.1, Beam 1.56.1; the hub's chat, the user: "Skip Tailscale's lines only") Tailscale keeps one MagicDNS line
        // per tailnet device between "# TailscaleHostsSectionStart" and "# TailscaleHostsSectionEnd", and rewrites it on
        // every PC whenever a device joins (2026-12-12: one new device moved every PC's hash). sha256 and lines leave out the
        // markers, the section's comments and blank lines, and the entries shaped like Tailscale's own: an address in
        // 100.64.0.0/10 or fd7a:115c:a1e0::/48, a *.ts.net name, at most its short name after it. Anything else written
        // between the markers still counts. tailscale = how many entries were left out. Nothing left out: the file's
        // own hash, as before.
        internal static Dictionary<string, object> Hosts(byte[] b)
        {
            string[] all = Encoding.UTF8.GetString(b).Split('\n');
            var kept = new List<string>();
            int tailscale = 0;
            bool inside = false, skipped = false;
            foreach (string line in all)
            {
                string t = line.Trim();
                if (t == "# TailscaleHostsSectionStart" || t == "# TailscaleHostsSectionEnd")
                {
                    inside = t.EndsWith("Start", StringComparison.Ordinal);
                    skipped = true;
                    continue;
                }
                if (inside && (t.Length == 0 || t.StartsWith("#", StringComparison.Ordinal))) { skipped = true; continue; }
                if (inside && TailscaleEntry(t)) { tailscale++; skipped = true; continue; }
                kept.Add(line);
            }
            var d = new Dictionary<string, object>();
            d["sha256"] = skipped ? Sha256Hex(Encoding.UTF8.GetBytes(string.Join("\n", kept))) : Sha256Hex(b);
            d["lines"] = kept.Select(l => l.Trim()).Count(l => l.Length > 0 && !l.StartsWith("#", StringComparison.Ordinal));
            if (tailscale > 0) d["tailscale"] = tailscale;
            return d;
        }

        static readonly Regex TsName = new Regex(@"^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*\.ts\.net\.?$", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

        static bool TailscaleEntry(string t)
        {
            string[] p = t.Split(new[] { ' ', '\t' }, StringSplitOptions.RemoveEmptyEntries);
            if (p.Length < 2 || p.Length > 3 || !TsName.IsMatch(p[1])) return false;
            if (p.Length == 3 && !p[1].StartsWith(p[2] + ".", StringComparison.OrdinalIgnoreCase)) return false;
            System.Net.IPAddress ip;
            if (!System.Net.IPAddress.TryParse(p[0], out ip)) return false;
            byte[] a = ip.GetAddressBytes();
            if (ip.AddressFamily == AddressFamily.InterNetwork) return a[0] == 100 && (a[1] & 0xC0) == 64;
            return ip.AddressFamily == AddressFamily.InterNetworkV6 && ip.ScopeId == 0
                && a[0] == 0xfd && a[1] == 0x7a && a[2] == 0x11 && a[3] == 0x5c && a[4] == 0xa1 && a[5] == 0xe0;
        }

        static Dictionary<string, object> Hardening(State state, ref bool changed)
        {
            var d = new Dictionary<string, object>();
            d["firewall"] = hardening.Firewall;
            d["smb1"] = hardening.Smb1;
            if (hardening.Hosts != null) d["hosts"] = hardening.Hosts;
            if (hardening.Roots.Count > 0)
            {
                var roots = Added("roots", hardening.Roots.Select(r => KV((string)r.Fields["store"] + "|" + (string)r.Fields["thumbprint"], r)), state, ref changed, key =>
                {
                    var p = key.Split('|');
                    var r = new Dictionary<string, object>();
                    r["store"] = p[0];
                    r["thumbprint"] = p.Length > 1 ? p[1] : "";
                    return r;
                });
                roots["hash"] = Sha256Hex(Encoding.UTF8.GetBytes(string.Join("\n", hardening.Roots.Select(r => (string)r.Fields["store"] + "|" + (string)r.Fields["thumbprint"]).OrderBy(x => x, StringComparer.Ordinal))));
                d["roots"] = roots;
            }
            return d;
        }
    }
}
