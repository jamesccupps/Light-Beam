// Apps on a work PC (the agent 1.4, Beam 1.50; the user, 2026-12-04: app installs through the agent). Beam's Apps page
// installs the user's apps on the PCs he picks; a work PC's agent installs them for every user, as SYSTEM, without
// asking anyone there (it's looked after from his Beam): an .msi with msiexec /qn (ALLUSERS=1), a setup program with the
// switches the app has in Beam (a setup without them would wait invisibly for clicks: refused), a program or a .zip into
// Program Files\Beam Apps\<name> with a Start menu shortcut for everyone, winget with --scope machine. The file is
// Beam's (GET /api/apps/{id}/file) and must have the SHA-256 the server lists. What it installed is kept in
// %ProgramData%\BeamWork\apps.json and told to Beam at each connect. Test mode (BEAMWORK_TEST=1): nothing is run, a
// program or .zip goes into the test folder.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Net.Http;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;

namespace BeamWork
{
    static class Apps
    {
        static readonly object gate = new object();
        static readonly HashSet<string> busy = new HashSet<string>();
        static string ListPath { get { return Path.Combine(Config.Dir, "apps.json"); } }
        static string Downloads { get { return Path.Combine(Config.Dir, "app-downloads"); } }
        static string ProgramsRoot
        {
            get
            {
                return Agent.TestMode ? Path.Combine(Config.Dir, "Programs")
                    : Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "Beam Apps");
            }
        }
        static string StartMenu { get { return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonPrograms), "Beam Apps"); } }

        static bool ValidId(string id) { return id != null && id.Length == 8 && id.All(c => (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')); }

        // ---- what's installed (apps.json: [{ id, name, kind, version, sha256, dir, exe, shortcut, productCode, winget }])

        static List<Dictionary<string, object>> Installed()
        {
            lock (gate)
            {
                try
                {
                    if (!File.Exists(ListPath)) return new List<Dictionary<string, object>>();
                    var a = Json.Parse(File.ReadAllText(ListPath, Encoding.UTF8)) as object[];
                    return a == null ? new List<Dictionary<string, object>>() : a.Select(Json.Obj).Where(x => x != null && ValidId(Json.Str(x, "id"))).ToList();
                }
                catch { return new List<Dictionary<string, object>>(); }
            }
        }

        static void SaveInstalled(List<Dictionary<string, object>> list)
        {
            lock (gate)
            {
                Directory.CreateDirectory(Config.Dir);
                string tmp = ListPath + ".tmp";
                File.WriteAllText(tmp, Json.Stringify(list.ToArray()), new UTF8Encoding(false));
                if (File.Exists(ListPath)) File.Replace(tmp, ListPath, null); else File.Move(tmp, ListPath);
            }
        }

        static bool Present(Dictionary<string, object> a)
        {
            string kind = Json.Str(a, "kind");
            if (kind == "exe" || kind == "zip") { string exe = Json.Str(a, "exe"), dir = Json.Str(a, "dir"); return exe != null ? File.Exists(exe) : dir != null && Directory.Exists(dir); }
            return true; // (msi, setup, winget: Windows keeps them; removed there by hand, Beam hears of it when it's asked to update)
        }

        // At each connect: what Beam installed here and is still here.
        public static void ReportInstalled(Agent agent)
        {
            Task.Run(async () =>
            {
                try
                {
                    var list = Installed().Where(Present).Select(a =>
                    {
                        var x = new Dictionary<string, object>();
                        x["id"] = Json.Str(a, "id");
                        x["version"] = Json.Str(a, "version");
                        return (object)x;
                    }).ToArray();
                    var body = new Dictionary<string, object>();
                    body["apps"] = list;
                    await agent.Api.Call(HttpMethod.Put, "/api/devices/me/apps", body, 30, CancellationToken.None).ConfigureAwait(false);
                }
                catch (Exception ex) { Log.Write("Apps: couldn't tell Beam what's installed (" + Agent.Describe(ex) + ")"); }
            });
        }

        static async Task Report(Agent agent, string id, string state, string version, string error)
        {
            var body = new Dictionary<string, object>();
            body["id"] = id;
            body["state"] = state;
            if (version != null) body["version"] = version;
            if (error != null) body["error"] = error.Length > 300 ? error.Substring(0, 300) : error;
            try { await agent.Api.Call(HttpMethod.Post, "/api/devices/me/apps", body, 30, CancellationToken.None).ConfigureAwait(false); }
            catch (Exception ex) { Log.Write("Apps: couldn't tell Beam (" + Agent.Describe(ex) + ")"); }
        }

        // ---- `app-install { id }` / `app-uninstall { id }`

        public static void OnEvent(Agent agent, string ev, Dictionary<string, object> d)
        {
            string id = Json.Str(d, "id");
            if (!ValidId(id)) return;
            lock (busy) { if (!busy.Add(id)) return; }
            Task.Run(async () =>
            {
                try { if (ev == "app-install") await Install(agent, id).ConfigureAwait(false); else await Uninstall(agent, id).ConfigureAwait(false); }
                catch (Exception ex) { Log.Write("Apps: " + ex.GetType().Name + ": " + ex.Message); }
                finally { lock (busy) busy.Remove(id); }
            });
        }

        static async Task<Dictionary<string, object>> Catalog(Agent agent, string id)
        {
            var d = Json.ParseObject(await agent.Api.Call(HttpMethod.Get, "/api/apps", null, 30, CancellationToken.None).ConfigureAwait(false));
            var list = Json.Get(d, "apps") as object[];
            return list == null ? null : list.Select(Json.Obj).FirstOrDefault(a => a != null && Json.Str(a, "id") == id);
        }

        static async Task Install(Agent agent, string id)
        {
            var info = await Catalog(agent, id).ConfigureAwait(false);
            if (info == null) { Log.Write("Apps: asked to install an app Beam doesn't have any more"); return; }
            string name = Json.Str(info, "name") ?? "an app";
            string kind = Json.Str(info, "kind");
            var file = Json.Obj(Json.Get(info, "file"));
            string sha = file != null ? Json.Str(file, "sha256") : null;
            var have = Installed().FirstOrDefault(a => Json.Str(a, "id") == id);
            if (have != null && Present(have) && ((kind == "winget" && Json.Str(have, "kind") == "winget") || (sha != null && string.Equals(Json.Str(have, "sha256"), sha, StringComparison.OrdinalIgnoreCase))))
            {
                Log.Write("Apps: " + name + " is here already");
                await Report(agent, id, "installed", Json.Str(have, "version"), null).ConfigureAwait(false);
                return;
            }
            await Report(agent, id, "installing", null, null).ConfigureAwait(false);
            Log.Write("Apps: installing " + name + (Json.Str(info, "version") != null ? " " + Json.Str(info, "version") : ""));
            Dictionary<string, object> done = null;
            string failed = null;
            try
            {
                done = kind == "winget" ? await Winget(info).ConfigureAwait(false) : await FromFile(agent, info, have).ConfigureAwait(false);
            }
            catch (Exception ex)
            {
                failed = ex is IOException || ex is InvalidDataException || ex is UnauthorizedAccessException || ex is InvalidOperationException ? ex.Message : Agent.Describe(ex);
            }
            if (failed != null)
            {
                Log.Write("Apps: couldn't install " + name + ": " + failed);
                await Report(agent, id, "failed", null, failed).ConfigureAwait(false);
                return;
            }
            done["id"] = id;
            done["name"] = name;
            if (Json.Str(done, "version") == null) done["version"] = Json.Str(info, "version");
            var list = Installed();
            list.RemoveAll(a => Json.Str(a, "id") == id);
            list.Add(done);
            SaveInstalled(list);
            Log.Write("Apps: " + name + " " + (Json.Str(done, "version") ?? "") + " installed (" + Json.Str(done, "kind") + ")");
            await Report(agent, id, "installed", Json.Str(done, "version"), null).ConfigureAwait(false);
        }

        static async Task<Dictionary<string, object>> FromFile(Agent agent, Dictionary<string, object> info, Dictionary<string, object> before)
        {
            string id = Json.Str(info, "id"), name = Json.Str(info, "name") ?? "App";
            var file = Json.Obj(Json.Get(info, "file"));
            if (file == null) throw new InvalidDataException(name + " has no file on Beam yet");
            string fileName = SafeName(Json.Str(file, "name")), type = Json.Str(file, "type"), sha = Json.Str(file, "sha256");
            long size = Json.Long(file, "size", -1);
            if (fileName == null || sha == null || sha.Length != 64) throw new InvalidDataException(name + "'s file isn't described properly");
            string args = Json.Str(info, "args");
            string got = await Download(agent, id, fileName, sha, size).ConfigureAwait(false);
            try
            {
                var a = new Dictionary<string, object>();
                a["sha256"] = sha;
                if (type == "msi")
                {
                    a["kind"] = "msi";
                    string code = MsiProperty(got, "ProductCode");
                    if (code != null && Regex.IsMatch(code, @"^\{[0-9A-Fa-f-]{36}\}$")) a["productCode"] = code;
                    string v = MsiProperty(got, "ProductVersion");
                    if (v != null) a["version"] = v.Length > 40 ? v.Substring(0, 40) : v;
                    string why = await RunMsi("/i \"" + got + "\" /qn /norestart ALLUSERS=1" + (string.IsNullOrEmpty(args) ? "" : " " + args)).ConfigureAwait(false);
                    if (why != null) throw new InvalidOperationException(why);
                    return a;
                }
                if (type == "exe" && (!string.IsNullOrEmpty(args) || IsSetupName(fileName)))
                {
                    if (string.IsNullOrEmpty(args)) throw new InvalidOperationException(fileName + " is a setup program: on a work PC it needs its silent switches (like /S or /quiet) as the app's switches in Beam's Apps page, or it would wait for clicks no one sees");
                    a["kind"] = "setup";
                    string why = await RunSetup(got, args).ConfigureAwait(false);
                    if (why != null) throw new InvalidOperationException(why);
                    return a;
                }
                string setup = type == "zip" ? SetupIn(got, Json.Str(info, "run")) : null;
                if (setup != null)
                {
                    if (string.IsNullOrEmpty(args)) throw new InvalidOperationException(name + "'s .zip holds a setup program (" + Path.GetFileName(setup) + "): on a work PC it needs its silent switches as the app's switches in Beam's Apps page");
                    a["kind"] = "setup";
                    string unpacked = Path.Combine(Downloads, id + "-setup");
                    try
                    {
                        if (Directory.Exists(unpacked)) Directory.Delete(unpacked, true);
                        Unzip(got, unpacked);
                        string why = await RunSetup(Path.Combine(unpacked, setup), args).ConfigureAwait(false);
                        if (why != null) throw new InvalidOperationException(why);
                        return a;
                    }
                    finally { try { Directory.Delete(unpacked, true); } catch { } }
                }
                // a program, or a .zip of one: Program Files\Beam Apps\<name>, a shortcut for everyone
                string dir = before != null && Json.Str(before, "dir") != null ? Json.Str(before, "dir") : Path.Combine(ProgramsRoot, FolderName(name));
                Directory.CreateDirectory(dir);
                string exe;
                if (type == "zip")
                {
                    a["kind"] = "zip";
                    Unzip(got, dir);
                    exe = ZipProgram(dir, Json.Str(info, "run"), name);
                }
                else
                {
                    a["kind"] = "exe";
                    exe = Path.Combine(dir, fileName);
                    if (File.Exists(exe)) { string aside = exe + ".old-" + Guid.NewGuid().ToString("N").Substring(0, 6); try { File.Delete(exe); } catch { File.Move(exe, aside); } }
                    File.Copy(got, exe);
                }
                a["dir"] = dir;
                if (exe != null)
                {
                    a["exe"] = exe;
                    try { var fv = FileVersionInfo.GetVersionInfo(exe); string v = (fv.ProductVersion ?? fv.FileVersion ?? "").Trim(); if (v.Length > 0) a["version"] = v.Length > 40 ? v.Substring(0, 40) : v; } catch { }
                    if (!Agent.TestMode)
                    {
                        string lnk = Path.Combine(StartMenu, FolderName(name) + ".lnk");
                        try { Shortcut(lnk, exe, name); a["shortcut"] = lnk; }
                        catch (Exception ex) { Log.Write("Apps: no Start menu shortcut for " + name + " (" + ex.Message + ")"); }
                    }
                }
                return a;
            }
            finally { try { File.Delete(got); } catch { } }
        }

        static async Task<Dictionary<string, object>> Winget(Dictionary<string, object> info)
        {
            string name = Json.Str(info, "name") ?? "App", pkg = Json.Str(info, "source");
            if (pkg == null || !Regex.IsMatch(pkg, @"^[A-Za-z0-9][A-Za-z0-9+_-]*(\.[A-Za-z0-9+_-]+)+$")) throw new InvalidDataException(name + " has no winget id Beam can use");
            const string common = " --exact --source winget --silent --accept-package-agreements --accept-source-agreements --disable-interactivity";
            string why = await RunWinget("install --id " + pkg + common + " --scope machine", true).ConfigureAwait(false);
            if (why == NoMachineScope) why = await RunWinget("install --id " + pkg + common, true).ConfigureAwait(false);
            if (why != null) throw new InvalidOperationException(why);
            var a = new Dictionary<string, object>();
            a["kind"] = "winget";
            a["winget"] = pkg;
            return a;
        }

        static async Task Uninstall(Agent agent, string id)
        {
            var list = Installed();
            var a = list.FirstOrDefault(x => Json.Str(x, "id") == id);
            if (a == null) { await Report(agent, id, "removed", null, null).ConfigureAwait(false); return; }
            string name = Json.Str(a, "name") ?? "the app", kind = Json.Str(a, "kind"), why = null;
            try
            {
                if (kind == "msi")
                {
                    string code = Json.Str(a, "productCode");
                    why = code == null ? name + "'s product code isn't known: remove it in Windows' Installed apps" : await RunMsi("/x " + code + " /qn /norestart").ConfigureAwait(false);
                }
                else if (kind == "winget") why = await RunWinget("uninstall --id " + Json.Str(a, "winget") + " --exact --silent --disable-interactivity --accept-source-agreements", false).ConfigureAwait(false);
                else if (kind == "setup") why = name + " was installed by its own setup program: remove it in Windows' Installed apps there (or run its uninstaller as a command)";
                else
                {
                    string dir = Json.Str(a, "dir"), lnk = Json.Str(a, "shortcut");
                    if (lnk != null) { try { File.Delete(lnk); } catch { } }
                    if (dir != null && Directory.Exists(dir) && dir.StartsWith(ProgramsRoot + "\\", StringComparison.OrdinalIgnoreCase))
                    {
                        try { Directory.Delete(dir, true); }
                        catch (Exception ex) { why = name + " is in use there (close it, then uninstall again): " + ex.Message; }
                    }
                }
            }
            catch (Exception ex) { why = ex.Message; }
            if (why != null)
            {
                Log.Write("Apps: couldn't uninstall " + name + ": " + why);
                await Report(agent, id, "failed", null, why).ConfigureAwait(false);
                return;
            }
            list.RemoveAll(x => Json.Str(x, "id") == id);
            SaveInstalled(list);
            Log.Write("Apps: " + name + " uninstalled");
            await Report(agent, id, "removed", null, null).ConfigureAwait(false);
        }

        // ---- the parts

        static async Task<string> Download(Agent agent, string id, string fileName, string sha, long size)
        {
            Directory.CreateDirectory(Downloads);
            string final = Path.Combine(Downloads, id + "-" + fileName);
            string part = final + ".part";
            using (var res = await agent.Api.Open("/api/apps/" + id + "/file", CancellationToken.None).ConfigureAwait(false))
            {
                if (!res.IsSuccessStatusCode) throw new IOException("Beam didn't give the file (" + (int)res.StatusCode + ")");
                using (var hash = SHA256.Create())
                using (var input = await res.Content.ReadAsStreamAsync().ConfigureAwait(false))
                using (var output = new FileStream(part, FileMode.Create, FileAccess.Write, FileShare.None))
                {
                    var buf = new byte[1 << 20];
                    int n;
                    while ((n = await input.ReadAsync(buf, 0, buf.Length).ConfigureAwait(false)) > 0)
                    {
                        hash.TransformBlock(buf, 0, n, null, 0);
                        await output.WriteAsync(buf, 0, n).ConfigureAwait(false);
                    }
                    hash.TransformFinalBlock(new byte[0], 0, 0);
                    if (size >= 0 && output.Length != size) throw new IOException("the download wasn't whole");
                    if (!string.Equals(Config.Hex(hash.Hash), sha, StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("the file's SHA-256 isn't the one Beam lists: not installed");
                }
            }
            if (File.Exists(final)) File.Delete(final);
            File.Move(part, final);
            return final;
        }

        static async Task<string> RunMsi(string args)
        {
            if (Agent.TestMode) { Log.Write("Apps: (test mode) msiexec not run"); return null; }
            int code = await Run(Path.Combine(Environment.SystemDirectory, "msiexec.exe"), args, null).ConfigureAwait(false);
            if (code == 0 || code == 3010 || code == 1641 || code == 1605) return null; // (3010, 1641: a restart finishes it; 1605: not there)
            if (code == -2) return "the installer didn't finish within 30 minutes";
            return "Windows Installer answered " + code;
        }

        static async Task<string> RunSetup(string exe, string args)
        {
            if (Agent.TestMode) { Log.Write("Apps: (test mode) " + Path.GetFileName(exe) + " not run"); return null; }
            int code = await Run(exe, args ?? "", null).ConfigureAwait(false);
            if (code == 0 || code == 3010) return null;
            if (code == -2) return "its setup program didn't finish within 30 minutes";
            return "its setup program answered " + code;
        }

        const string NoMachineScope = "(no installer for the whole machine)";

        // winget for SYSTEM: Windows' App Installer's own winget.exe (the newest x64 one in WindowsApps).
        static string WingetExe()
        {
            try
            {
                string apps = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "WindowsApps");
                return Directory.GetDirectories(apps, "Microsoft.DesktopAppInstaller_*_x64__8wekyb3d8bbwe")
                    .Select(dir => Path.Combine(dir, "winget.exe")).Where(File.Exists).OrderByDescending(p => p, StringComparer.OrdinalIgnoreCase).FirstOrDefault();
            }
            catch { return null; }
        }

        static async Task<string> RunWinget(string args, bool install)
        {
            if (Agent.TestMode) { Log.Write("Apps: (test mode) winget not run"); return null; }
            string exe = WingetExe();
            if (exe == null) return "winget isn't on this PC (Windows' App Installer adds it; Windows Server 2019 doesn't have it)";
            var output = new StringBuilder();
            int code = await Run(exe, args, output).ConfigureAwait(false);
            Log.Write("Apps: winget " + args.Split(' ')[0] + " answered " + code);
            if (code == 0) return null;
            string text = output.ToString();
            if (code == unchecked((int)0x8A150010) || text.IndexOf("No applicable installer", StringComparison.OrdinalIgnoreCase) >= 0) return NoMachineScope;
            if (install && (code == unchecked((int)0x8A15002B) || text.IndexOf("already installed", StringComparison.OrdinalIgnoreCase) >= 0)) return null;
            if (!install && (code == unchecked((int)0x8A150014) || text.IndexOf("No installed package", StringComparison.OrdinalIgnoreCase) >= 0)) return null;
            if (code == -2) return "winget didn't finish within 30 minutes";
            string last = text.Split('\n').Select(l => l.Trim()).Where(l => l.Length > 3 && l.Any(char.IsLetter)).LastOrDefault();
            return "winget answered 0x" + code.ToString("X8") + (last != null ? ": " + (last.Length > 160 ? last.Substring(0, 160) : last) : "");
        }

        // A program as SYSTEM, hidden, waited for (-2: still running after 30 minutes: ended).
        static Task<int> Run(string exe, string args, StringBuilder output)
        {
            return Task.Run(() =>
            {
                var psi = new ProcessStartInfo(exe, args) { UseShellExecute = false, CreateNoWindow = true, WorkingDirectory = Path.GetDirectoryName(exe) };
                if (output != null) { psi.RedirectStandardOutput = true; psi.RedirectStandardError = true; psi.StandardOutputEncoding = Encoding.UTF8; }
                using (var p = Process.Start(psi))
                {
                    if (output != null)
                    {
                        p.OutputDataReceived += (s, e) => { if (e.Data != null) lock (output) { if (output.Length < 65536) output.AppendLine(e.Data); } };
                        p.ErrorDataReceived += (s, e) => { if (e.Data != null) lock (output) { if (output.Length < 65536) output.AppendLine(e.Data); } };
                        p.BeginOutputReadLine();
                        p.BeginErrorReadLine();
                    }
                    if (!p.WaitForExit(30 * 60 * 1000)) { try { p.Kill(); } catch { } return -2; }
                    p.WaitForExit();
                    return p.ExitCode;
                }
            });
        }

        static string MsiProperty(string msi, string property)
        {
            try
            {
                Type t = Type.GetTypeFromProgID("WindowsInstaller.Installer");
                object installer = Activator.CreateInstance(t);
                object db = t.InvokeMember("OpenDatabase", BindingFlags.InvokeMethod, null, installer, new object[] { msi, 0 });
                object view = db.GetType().InvokeMember("OpenView", BindingFlags.InvokeMethod, null, db, new object[] { "SELECT `Value` FROM `Property` WHERE `Property`='" + property + "'" });
                view.GetType().InvokeMember("Execute", BindingFlags.InvokeMethod, null, view, null);
                object rec = view.GetType().InvokeMember("Fetch", BindingFlags.InvokeMethod, null, view, null);
                string v = rec != null ? (string)rec.GetType().InvokeMember("StringData", BindingFlags.GetProperty, null, rec, new object[] { 1 }) : null;
                view.GetType().InvokeMember("Close", BindingFlags.InvokeMethod, null, view, null);
                return string.IsNullOrEmpty(v) ? null : v;
            }
            catch { return null; }
        }

        // Every entry inside `dir` (one that would land outside it refused before anything is written).
        static void Unzip(string zip, string dir)
        {
            string root = Path.GetFullPath(dir).TrimEnd('\\') + "\\";
            using (var archive = ZipFile.OpenRead(zip))
            {
                foreach (var e in archive.Entries)
                    if (!Path.GetFullPath(Path.Combine(root, e.FullName)).StartsWith(root, StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("the .zip has a file that would go outside its folder (" + e.FullName + ")");
                foreach (var e in archive.Entries)
                {
                    string target = Path.GetFullPath(Path.Combine(root, e.FullName));
                    if (e.FullName.EndsWith("/") || e.FullName.EndsWith("\\")) { Directory.CreateDirectory(target); continue; }
                    Directory.CreateDirectory(Path.GetDirectoryName(target));
                    if (File.Exists(target)) { try { File.Delete(target); } catch { File.Move(target, target + ".old-" + Guid.NewGuid().ToString("N").Substring(0, 6)); } }
                    e.ExtractToFile(target, false);
                }
            }
        }

        static bool IsSetupName(string name) { return name.IndexOf("setup", StringComparison.OrdinalIgnoreCase) >= 0 || name.IndexOf("install", StringComparison.OrdinalIgnoreCase) >= 0; }

        // The setup program a .zip carries (as the Windows app: `run` when it's named like one, else its only top .exe).
        static string SetupIn(string zip, string run)
        {
            using (var archive = ZipFile.OpenRead(zip))
            {
                var files = archive.Entries.Select(e => e.FullName.Replace('\\', '/')).Where(n => n.Length > 0 && !n.EndsWith("/")).ToList();
                Func<string, bool> isSetup = n => IsSetupName(n) && n.IndexOf("uninst", StringComparison.OrdinalIgnoreCase) < 0;
                if (!string.IsNullOrEmpty(run))
                {
                    string hit = files.FirstOrDefault(n => string.Equals(n, run.Replace('\\', '/'), StringComparison.OrdinalIgnoreCase));
                    return hit != null && isSetup(Path.GetFileName(hit)) ? hit.Replace('/', '\\') : null;
                }
                var tops = files.Select(n => n.Split('/')[0]).Distinct(StringComparer.OrdinalIgnoreCase).ToList();
                string prefix = tops.Count == 1 && files.All(n => n.Contains("/")) ? tops[0] + "/" : "";
                var exes = files.Where(n => n.StartsWith(prefix, StringComparison.OrdinalIgnoreCase) && n.IndexOf('/', prefix.Length) < 0 && n.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)).ToList();
                return exes.Count == 1 && isSetup(Path.GetFileName(exes[0])) ? exes[0].Replace('/', '\\') : null;
            }
        }

        static string ZipProgram(string dir, string run, string name)
        {
            if (!string.IsNullOrEmpty(run))
            {
                string p = Path.GetFullPath(Path.Combine(dir, run.Replace('/', '\\')));
                if (p.StartsWith(Path.GetFullPath(dir).TrimEnd('\\') + "\\", StringComparison.OrdinalIgnoreCase) && File.Exists(p)) return p;
            }
            var exes = Directory.GetFiles(dir, "*.exe", SearchOption.AllDirectories).Where(f => f.IndexOf(".old-", StringComparison.OrdinalIgnoreCase) < 0).ToList();
            if (exes.Count == 1) return exes[0];
            string want = FolderName(name).Replace(" ", "").ToLowerInvariant();
            return exes.FirstOrDefault(f => Path.GetFileNameWithoutExtension(f).Replace(" ", "").ToLowerInvariant() == want);
        }

        static string SafeName(string name)
        {
            if (name == null) return null;
            var sb = new StringBuilder();
            foreach (char c in name) if ((char.IsLetterOrDigit(c) && c < 128) || " ._-()+".IndexOf(c) >= 0) sb.Append(c);
            string s = sb.ToString().Trim(' ', '.');
            return s.Length == 0 || s.Length > 100 ? null : s;
        }

        static string FolderName(string name)
        {
            var bad = Path.GetInvalidFileNameChars();
            string s = new string((name ?? "App").Where(c => !bad.Contains(c)).ToArray()).Trim(' ', '.');
            if (s.Length > 60) s = s.Substring(0, 60).Trim();
            return s.Length == 0 ? "App" : s;
        }

        static void Shortcut(string path, string target, string description)
        {
            Directory.CreateDirectory(Path.GetDirectoryName(path));
            Type t = Type.GetTypeFromProgID("WScript.Shell");
            object shell = Activator.CreateInstance(t);
            try
            {
                object link = t.InvokeMember("CreateShortcut", BindingFlags.InvokeMethod, null, shell, new object[] { path });
                try
                {
                    Type lt = link.GetType();
                    lt.InvokeMember("TargetPath", BindingFlags.SetProperty, null, link, new object[] { target });
                    lt.InvokeMember("Description", BindingFlags.SetProperty, null, link, new object[] { description });
                    lt.InvokeMember("IconLocation", BindingFlags.SetProperty, null, link, new object[] { target + ",0" });
                    lt.InvokeMember("WorkingDirectory", BindingFlags.SetProperty, null, link, new object[] { Path.GetDirectoryName(target) });
                    lt.InvokeMember("Save", BindingFlags.InvokeMethod, null, link, null);
                }
                finally { Marshal.FinalReleaseComObject(link); }
            }
            finally { Marshal.FinalReleaseComObject(shell); }
        }
    }
}
