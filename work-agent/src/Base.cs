// The work agent's basics: its version, its log, JSON, and its settings file (%ProgramData%\BeamWork: only SYSTEM and
// administrators may read it; the sign-in and the device key are DPAPI-protected for this machine on top).
using System;
using System.Collections.Generic;
using System.IO;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Web.Script.Serialization;

namespace BeamWork
{
#if !SIGNIN
    static class Version { public const string Text = "1.8.1"; }
#endif

    static class Machine
    {
        // (1.0.1) The PC's whole name: Environment.MachineName is the NetBIOS one, 15 characters at most.
        public static string Name
        {
            get
            {
                try { string n = System.Net.Dns.GetHostName(); if (!string.IsNullOrEmpty(n)) return n; } catch { }
                return Environment.MachineName;
            }
        }
    }

    static class Log
    {
        static readonly object Gate = new object();
        const long MaxBytes = 2 * 1024 * 1024;
#if SIGNIN
        public static string FilePath { get { return Path.Combine(Config.Dir, "logs", "signin.log"); } }
#else
        public static string FilePath { get { return Path.Combine(Config.Dir, "logs", "agent.log"); } }
#endif

        public static void Write(string text)
        {
            try
            {
                lock (Gate)
                {
                    string file = FilePath;
                    Directory.CreateDirectory(Path.GetDirectoryName(file));
                    var info = new FileInfo(file);
                    if (info.Exists && info.Length > MaxBytes)
                    {
                        string old = file + ".1";
                        if (File.Exists(old)) File.Delete(old);
                        File.Move(file, old);
                    }
                    File.AppendAllText(file, DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + "  " + text.Replace("\r", " ").Replace("\n", " ") + "\r\n", Encoding.UTF8);
                }
            }
            catch { }
            if (Agent.Foreground) Console.WriteLine(text);
        }

        public static void Error(string where, Exception ex) { Write("Error (" + where + "): " + ex.GetType().Name + ": " + ex.Message); }

        // The end of the log (for Beam's "its log": a PC's log from anywhere).
        public static string Tail(int maxChars)
        {
            lock (Gate)
            {
                try
                {
                    string text = File.Exists(FilePath) ? File.ReadAllText(FilePath, Encoding.UTF8) : "";
                    return text.Length > maxChars ? text.Substring(text.Length - maxChars) : text;
                }
                catch (Exception ex) { return "(the log couldn't be read: " + ex.Message + ")"; }
            }
        }
    }

    static class Json
    {
        static readonly JavaScriptSerializer S = new JavaScriptSerializer { MaxJsonLength = 64 * 1024 * 1024, RecursionLimit = 64 };
        public static object Parse(string json) { return string.IsNullOrEmpty(json) ? null : S.DeserializeObject(json); }
        public static Dictionary<string, object> Obj(object v) { return v as Dictionary<string, object>; }
        public static Dictionary<string, object> ParseObject(string json) { return Obj(Parse(json)); }
        public static Dictionary<string, object> ParseObjectQuiet(string json) { try { return ParseObject(json); } catch { return null; } }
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
        public static bool Bool(IDictionary<string, object> d, string k, bool fallback) { object v = Get(d, k); return v is bool ? (bool)v : fallback; }
    }

    sealed class Config
    {
        public string Server, DeviceId, Name, Profile, Token, DeviceKey, EnrollKey;
#if SIGNIN
        public string User; // (the sign-in helper) the Windows account that turned it on: its Beam app may give it the list of devices
        static readonly byte[] Entropy = Encoding.UTF8.GetBytes("BeamSignIn config 1");
        const string Folder = "BeamSignIn";
#else
        static readonly byte[] Entropy = Encoding.UTF8.GetBytes("BeamWork config 1");
        const string Folder = "BeamWork";
#endif

        // %ProgramData%\BeamWork (the sign-in helper's: BeamSignIn), or BEAMWORK_DATA (tests).
        public static string Dir
        {
            get
            {
                string env = Environment.GetEnvironmentVariable("BEAMWORK_DATA");
                return !string.IsNullOrEmpty(env) ? env : Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), Folder);
            }
        }
        static string FilePath { get { return Path.Combine(Dir, "config.json"); } }

        public static Config Load()
        {
            var c = new Config();
            if (!File.Exists(FilePath)) return c;
            var d = Json.ParseObject(File.ReadAllText(FilePath, Encoding.UTF8)) ?? new Dictionary<string, object>();
            c.Server = Json.Str(d, "server");
            c.DeviceId = Json.Str(d, "deviceId");
            c.Name = Json.Str(d, "name");
            c.Profile = Json.Str(d, "profile");
            c.Token = Unseal(Json.Str(d, "token"));
            c.DeviceKey = Unseal(Json.Str(d, "deviceKey"));
            c.EnrollKey = Unseal(Json.Str(d, "enrollKey"));
#if SIGNIN
            c.User = Json.Str(d, "user");
#endif
            return c;
        }

        public void Save()
        {
            var d = new Dictionary<string, object>();
            d["server"] = Server;
            d["deviceId"] = DeviceId;
            d["name"] = Name;
            d["profile"] = Profile;
            if (!string.IsNullOrEmpty(Token)) d["token"] = Seal(Token);
            if (!string.IsNullOrEmpty(DeviceKey)) d["deviceKey"] = Seal(DeviceKey);
            if (!string.IsNullOrEmpty(EnrollKey)) d["enrollKey"] = Seal(EnrollKey);
#if SIGNIN
            if (!string.IsNullOrEmpty(User)) d["user"] = User;
#endif
            Directory.CreateDirectory(Dir);
            string tmp = FilePath + ".tmp";
            File.WriteAllText(tmp, Json.Stringify(d), new UTF8Encoding(false));
            if (File.Exists(FilePath)) File.Replace(tmp, FilePath, null);
            else File.Move(tmp, FilePath);
        }

        // DPAPI for this machine (any of its processes could unseal it: the folder's ACL is what keeps others out).
        static string Seal(string s) { return Convert.ToBase64String(ProtectedData.Protect(Encoding.UTF8.GetBytes(s), Entropy, DataProtectionScope.LocalMachine)); }
        static string Unseal(string s)
        {
            if (string.IsNullOrEmpty(s)) return null;
            try { return Encoding.UTF8.GetString(ProtectedData.Unprotect(Convert.FromBase64String(s), Entropy, DataProtectionScope.LocalMachine)); }
            catch { return null; }
        }

        // Only SYSTEM and administrators, nothing inherited (the install makes it so; a test folder is left as it is).
        public static void LockDown(string dir)
        {
            Directory.CreateDirectory(dir);
            var sec = new DirectorySecurity();
            sec.SetAccessRuleProtection(true, false);
            var inherit = InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit;
            sec.AddAccessRule(new FileSystemAccessRule(new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null), FileSystemRights.FullControl, inherit, PropagationFlags.None, AccessControlType.Allow));
            sec.AddAccessRule(new FileSystemAccessRule(new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null), FileSystemRights.FullControl, inherit, PropagationFlags.None, AccessControlType.Allow));
            Directory.SetAccessControl(dir, sec);
        }

        public static byte[] RandomBytes(int count)
        {
            var b = new byte[count];
            using (var rng = RandomNumberGenerator.Create()) rng.GetBytes(b);
            return b;
        }

        public static string Hex(byte[] b) { return BitConverter.ToString(b).Replace("-", "").ToLowerInvariant(); }
        public static string Base64Url(byte[] b) { return Convert.ToBase64String(b).TrimEnd('=').Replace('+', '-').Replace('/', '_'); }
    }
}
