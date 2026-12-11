// (1.8.0, Beam 1.56; the Windows app 1.44) Who is at which screen: the console session (someone signed in there or not)
// and every Remote Desktop session with someone in it, active or disconnected; (1.8.0) for a Remote Desktop one, the
// computer it comes from (WTSClientName, WTSClientAddress): the building hub alerts when anyone but the user remotes in
// (its chat, 2026-12-11, the user: "All three"). Moved here from Status.cs so the Windows app reads the same way: the
// WTS calls need no administrator. Keep this file free of anything only the agent has.
using System;
using System.Collections.Generic;
using System.Linq;
using System.Net;
using System.Runtime.InteropServices;

namespace BeamWork
{
    static class Sessions
    {
        [StructLayout(LayoutKind.Sequential)] struct WTS_SESSION_INFO { public int SessionId; public IntPtr WinStationName; public int State; }
        [DllImport("wtsapi32.dll", SetLastError = true)] static extern bool WTSEnumerateSessionsW(IntPtr server, int reserved, int version, out IntPtr info, out int count);
        [DllImport("wtsapi32.dll")] static extern void WTSFreeMemory(IntPtr memory);
        [DllImport("wtsapi32.dll", SetLastError = true)] static extern bool WTSQuerySessionInformationW(IntPtr server, int session, int cls, out IntPtr buffer, out int bytes);
        [DllImport("kernel32.dll")] static extern uint WTSGetActiveConsoleSessionId();

        const int WTSUserName = 5, WTSDomainName = 7, WTSClientName = 10, WTSClientAddress = 14;

        static string Text(int session, int cls)
        {
            IntPtr buf; int bytes;
            if (!WTSQuerySessionInformationW(IntPtr.Zero, session, cls, out buf, out bytes)) return null;
            try { return Marshal.PtrToStringUni(buf); } finally { WTSFreeMemory(buf); }
        }

        // WTS_CLIENT_ADDRESS: { DWORD AddressFamily; BYTE Address[20] }: IPv4 in bytes 2-5, IPv6 in 2-17.
        static string Address(int session)
        {
            IntPtr buf; int bytes;
            if (!WTSQuerySessionInformationW(IntPtr.Zero, session, WTSClientAddress, out buf, out bytes)) return null;
            try
            {
                if (bytes < 24) return null;
                int family = Marshal.ReadInt32(buf);
                var a = new byte[20];
                Marshal.Copy(buf + 4, a, 0, 20);
                if (family == 2) return new IPAddress(new[] { a[2], a[3], a[4], a[5] }).ToString();
                if (family == 23) return new IPAddress(a.Skip(2).Take(16).ToArray()).ToString();
                return null;
            }
            catch { return null; }
            finally { WTSFreeMemory(buf); }
        }

        public static List<object> Screens()
        {
            var list = new List<object>();
            IntPtr info; int count;
            try
            {
                if (!WTSEnumerateSessionsW(IntPtr.Zero, 0, 1, out info, out count)) return list;
            }
            catch { return list; }
            try
            {
                uint console = WTSGetActiveConsoleSessionId();
                int size = Marshal.SizeOf(typeof(WTS_SESSION_INFO));
                for (int i = 0; i < count && list.Count < 16; i++)
                {
                    var s = (WTS_SESSION_INFO)Marshal.PtrToStructure(info + i * size, typeof(WTS_SESSION_INFO));
                    if (s.SessionId == 0 || (s.State != 0 && s.State != 4)) continue; // WTSActive, WTSDisconnected
                    string station = Marshal.PtrToStringUni(s.WinStationName) ?? "";
                    string user = Text(s.SessionId, WTSUserName) ?? "", domain = Text(s.SessionId, WTSDomainName) ?? "";
                    bool isConsole = (uint)s.SessionId == console;
                    if (!isConsole && user.Length == 0) continue;
                    var x = new Dictionary<string, object>();
                    x["id"] = s.SessionId;
                    if (user.Length > 0) x["user"] = (domain.Length > 0 && !string.Equals(domain, Environment.MachineName, StringComparison.OrdinalIgnoreCase) ? domain + "\\" : "") + user;
                    x["state"] = s.State == 0 ? "active" : "disconnected";
                    if (isConsole) x["console"] = true;
                    else if (station.StartsWith("RDP", StringComparison.OrdinalIgnoreCase) || s.State == 4)
                    {
                        x["rdp"] = true;
                        // (1.8.0) where it comes from (a disconnected one keeps its last client)
                        string name = (Text(s.SessionId, WTSClientName) ?? "").Trim(), address = Address(s.SessionId);
                        if (name.Length > 0) x["clientName"] = name.Length > 64 ? name.Substring(0, 64) : name;
                        if (!string.IsNullOrEmpty(address)) x["clientAddress"] = address;
                    }
                    list.Add(x);
                }
            }
            catch { }
            finally { WTSFreeMemory(info); }
            return list;
        }

        // What a report is worth sending for: someone signing in or out, a Remote Desktop session coming, going or
        // reconnecting from another computer.
        public static string Signature(List<object> screens)
        {
            return string.Join(";", (screens ?? new List<object>()).OfType<Dictionary<string, object>>().Select(x =>
                string.Join(",", new[] { "id", "user", "state", "console", "rdp", "clientName", "clientAddress" }.Select(k => { object v; return x.TryGetValue(k, out v) ? Convert.ToString(v) : ""; }))));
        }
    }
}
