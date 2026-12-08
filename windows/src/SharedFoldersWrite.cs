// (Windows app 1.40, Beam 1.52) Files on every PC (the user, 2026-12-04: "the file browser needs to be better and previews
// need to be better, I should be able to do that feature to all my computers, not just work ones too"; who: "Remote
// control's devices"). A device that may control this PC (its request carries its Tailscale facts, checked here as a
// remote control request is: RemoteControl.Vouch) sees this PC's drives next to the folders chosen for it, and may change
// files in any of them: files sent to this PC put into a folder (never over one: "name (1).ext"; a folder's .zip unpacked
// into a new folder), a new folder or file, a new name, the Recycle Bin. Inside, the same rules as a shared folder:
// nothing hidden or system, no name starting with ".", no links or junctions (AppData, ~/.beam and Beam's own folders are
// among those). Any device that may see a file may also read it in pieces (files-range: a video played, a picture as it
// is, a whole text). beam.log says who did what where, as for copies; each change shows a notice here.
using System;
using System.Collections.Generic;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;

namespace Beam
{
    static partial class Shares
    {
        const int MaxRange = 4 * 1024 * 1024;
        static readonly Dictionary<string, long> vouched = new Dictionary<string, long>(); // device -> until when its last check holds
        static readonly Dictionary<string, string> refusedWhy = new Dictionary<string, string>(); // device -> the reason last logged
        static readonly Dictionary<string, long> changeNoticed = new Dictionary<string, long>();
        static readonly Dictionary<string, long> rangeLogged = new Dictionary<string, long>();

        class Access
        {
            public List<SharedFolder> Shares;
            public bool Full; // the drives and changes: a device that may control this PC
        }

        // What the asker may see here (the folders chosen for it; and, for a device that may control this PC, the drives).
        static async Task<Access> AccessFor(App app, Dictionary<string, object> d)
        {
            string by = Json.Str(d, "by"), byName = Json.Str(d, "byName") ?? "A device";
            var a = new Access();
            a.Shares = Visible(app, by);
            var viewer = Json.Obj(Json.Get(d, "viewer"));
            if (viewer == null || string.IsNullOrEmpty(by) || by == app.Me || app.Rc == null) return a;
            long until;
            bool fresh;
            lock (vouched) fresh = vouched.TryGetValue(by, out until) && until > Fmt.NowMs();
            if (!fresh)
            {
                string why = await app.Rc.Vouch(by, viewer);
                if (why != null)
                {
                    string last;
                    bool same;
                    lock (vouched) { same = refusedWhy.TryGetValue(by, out last) && last == why; refusedWhy[by] = why; }
                    if (!same) Log.Write("Files: " + byName + " gets only the folders chosen for it, not this PC's drives (" + why + ")");
                    return a;
                }
                lock (vouched) { vouched[by] = Fmt.NowMs() + 30000; refusedWhy.Remove(by); }
            }
            a.Full = true;
            a.Shares = a.Shares.Concat(Drives()).ToList();
            return a;
        }

        // This PC's drives (fixed and removable), as shares with the letter's code as their id ("00000043" is C:).
        static List<SharedFolder> Drives()
        {
            var list = new List<SharedFolder>();
            foreach (var drive in DriveInfo.GetDrives())
            {
                try
                {
                    if (!drive.IsReady || (drive.DriveType != DriveType.Fixed && drive.DriveType != DriveType.Removable)) continue;
                    char letter = char.ToUpperInvariant(drive.Name[0]);
                    if (letter < 'A' || letter > 'Z') continue;
                    string label = "";
                    try { label = drive.VolumeLabel ?? ""; } catch { }
                    var f = new SharedFolder();
                    f.Id = ((int)letter).ToString("x8");
                    f.Name = (label.Length > 0 ? label : drive.DriveType == DriveType.Removable ? "USB drive" : "Local Disk") + " (" + letter + ":)";
                    f.Path = letter + @":\";
                    f.Drive = true;
                    list.Add(f);
                }
                catch { }
            }
            return list;
        }

        // ------------------------------------------------------------------ changes (a device that may control this PC)

        public static async void OnWrite(App app, string ev, Dictionary<string, object> d)
        {
            string id = Json.Str(d, "id"), by = Json.Str(d, "by"), byName = Json.Str(d, "byName") ?? "A device";
            string share = Json.Str(d, "share") ?? "", rel = Json.Str(d, "path") ?? "";
            if (app.Api == null || string.IsNullOrEmpty(id)) return;
            var answer = Start(d);
            try
            {
                var access = await AccessFor(app, d);
                var f = access.Shares.FirstOrDefault(x => x.Id == share);
                if (!access.Full) No(answer, "not-allowed", "Only a device that may control this PC changes its files");
                else if (f == null) No(answer, "not-shared", "That folder isn't one " + byName + " may see");
                else
                {
                    string norm = "";
                    string dir = await Task.Run(() => Resolve(f, rel, out norm));
                    if (dir == null) No(answer, "not-found", "That folder isn't there");
                    else if (ev == "files-put") await Put(app, d, dir, answer, by, byName);
                    else if (ev == "files-mkdir" || ev == "files-new") Make(app, dir, Json.Str(d, "name"), ev == "files-mkdir", answer, by, byName);
                    else if (ev == "files-rename") RenameOne(app, dir, Json.Str(d, "name"), Json.Str(d, "to"), answer, by, byName);
                    else if (ev == "files-delete") await DeleteSome(app, dir, Json.StrList(d, "names").Take(MaxNames).Distinct().ToList(), answer, by, byName);
                    else No(answer, "error", "This PC doesn't know that request");
                }
            }
            catch (UnauthorizedAccessException) { No(answer, "not-allowed", "Windows refused it"); }
            catch (IOException ex) { No(answer, "error", ex.Message); }
            catch (Exception ex) { No(answer, "error", "This PC couldn't do that"); Log.Error("Files", ex); }
            await Answer(app, answer);
        }

        // Files sent to this PC to be put here: each downloaded beside its place under a hidden name, then given its own
        // (never over one); a folder's .zip unpacked into a new folder of its name (nothing outside it: ExtractToDirectory).
        static async Task Put(App app, Dictionary<string, object> d, string dir, Dictionary<string, object> answer, string by, string byName)
        {
            var items = Json.StrList(d, "items").Where(Config.ValidId).Distinct().Take(MaxNames).ToList();
            var unzip = new HashSet<string>(Json.StrList(d, "unzip"));
            int saved = 0;
            var skipped = new List<object>();
            var names = new List<string>();
            foreach (var item in items)
            {
                string name = item, part = null;
                try
                {
                    var meta = Json.Obj(await app.Api.Call(HttpMethod.Get, "/api/items/" + item, null, 30, CancellationToken.None));
                    name = FileUtil.SafeName(Json.Str(meta, "name") ?? "file");
                    if (!Json.Bool(meta, "put", false)) { skipped.Add(Skip(name, "it wasn't sent to be put here")); continue; }
                    bool folder = unzip.Contains(item) && name.EndsWith(".zip", StringComparison.OrdinalIgnoreCase) && name.Length > 4;
                    part = Path.Combine(dir, ".beam-put-" + item);
                    await Download(app, item, part);
                    string placed;
                    if (folder)
                    {
                        placed = FileUtil.UniquePath(dir, name.Substring(0, name.Length - 4));
                        Directory.CreateDirectory(placed);
                        await Task.Run(() => ZipFile.ExtractToDirectory(part, placed));
                        File.Delete(part);
                    }
                    else
                    {
                        placed = FileUtil.UniquePath(dir, name);
                        File.Move(part, placed);
                    }
                    part = null;
                    saved++;
                    names.Add(Path.GetFileName(placed));
                }
                catch (Exception ex) { skipped.Add(Skip(name, Api.Describe(ex))); }
                finally { if (part != null) FileUtil.TryDelete(part); }
            }
            answer["ok"] = true;
            answer["saved"] = saved;
            answer["skipped"] = skipped.ToArray();
            if (saved > 0)
            {
                Log.Write("Files: " + byName + " put " + string.Join(", ", names) + " in " + dir);
                ChangeNotice(app, by, byName, (saved == 1 ? names[0] : saved + " files") + " put in " + Path.GetFileName(dir.TrimEnd('\\')));
            }
        }

        static async Task Download(App app, string item, string dest)
        {
            var req = app.Api.Request(HttpMethod.Get, "/api/file/" + item);
            using (var res = await app.Api.Send(req, 6 * 3600, CancellationToken.None, HttpCompletionOption.ResponseHeadersRead))
            {
                if (!res.IsSuccessStatusCode) throw await Api.ErrorFrom(res);
                using (var src = await res.Content.ReadAsStreamAsync())
                using (var fs = new FileStream(dest, FileMode.CreateNew, FileAccess.Write, FileShare.None, 1 << 20, true))
                    await src.CopyToAsync(fs, 1 << 20);
            }
        }

        static void Make(App app, string dir, string name, bool folder, Dictionary<string, object> answer, string by, string byName)
        {
            name = (name ?? "").Trim();
            if (!NameOk(name)) { No(answer, "error", "That name can't be used here"); return; }
            string full = dir + "\\" + name;
            if (One(full) != null) { No(answer, "error", "Something there already has that name"); return; }
            if (folder) Directory.CreateDirectory(full);
            else using (new FileStream(full, FileMode.CreateNew)) { }
            answer["ok"] = true;
            Log.Write("Files: " + byName + " made the " + (folder ? "folder " : "file ") + full);
            ChangeNotice(app, by, byName, name + " made in " + Path.GetFileName(dir.TrimEnd('\\')));
        }

        static void RenameOne(App app, string dir, string name, string to, Dictionary<string, object> answer, string by, string byName)
        {
            Entry e;
            string from = (name ?? "").IndexOfAny(new[] { '/', '\\' }) >= 0 ? null : Inside(dir, name, out e);
            if (from == null) { No(answer, "not-found", "That isn't there"); return; }
            e = One(from);
            to = (to ?? "").Trim();
            if (!NameOk(to)) { No(answer, "error", "That name can't be used here"); return; }
            string dest = dir + "\\" + to;
            bool caseOnly = string.Equals(e.Name, to, StringComparison.OrdinalIgnoreCase);
            if (!caseOnly && One(dest) != null) { No(answer, "error", "Something there already has that name"); return; }
            if (e.Dir)
            {
                if (caseOnly) { string step = dir + "\\.beam-rename-" + Fmt.NowMs(); Directory.Move(from, step); Directory.Move(step, dest); }
                else Directory.Move(from, dest);
            }
            else File.Move(from, dest);
            answer["ok"] = true;
            Log.Write("Files: " + byName + " renamed " + from + " to " + to);
            ChangeNotice(app, by, byName, e.Name + " renamed to " + to);
        }

        static async Task DeleteSome(App app, string dir, List<string> names, Dictionary<string, object> answer, string by, string byName)
        {
            int done = 0;
            var skipped = new List<object>();
            var gone = new List<string>();
            bool scratch = app.Cfg.CustomPath && app.Cfg.Quiet; // (a test instance: its scratch files never go to the real Recycle Bin)
            await OnSta(() =>
            {
                foreach (var n in names)
                {
                    Entry e;
                    string full = Inside(dir, n, out e);
                    if (full == null) { skipped.Add(Skip(n, "it isn't there")); continue; }
                    string why = RecycleBin.Send(full, e.Dir, scratch);
                    if (why == null) { done++; gone.Add(e.Name); } else skipped.Add(Skip(n, why));
                }
                return true;
            });
            answer["ok"] = true;
            answer["saved"] = done;
            answer["skipped"] = skipped.ToArray();
            if (done > 0)
            {
                Log.Write("Files: " + byName + " put " + string.Join(", ", gone) + " (in " + dir + ") in the Recycle Bin");
                ChangeNotice(app, by, byName, (done == 1 ? gone[0] : done + " items") + " moved to the Recycle Bin");
            }
        }

        static void ChangeNotice(App app, string by, string byName, string what)
        {
            long now = Fmt.NowMs(), last;
            lock (changeNoticed) { if (changeNoticed.TryGetValue(by ?? "", out last) && now - last < 30000) return; changeNoticed[by ?? ""] = now; }
            app.Notify(byName + " changed files on this PC", what + " (through Beam, by a device that may control this PC)");
        }

        // ------------------------------------------------------------------ `files-range`: a piece of a file

        public static async void OnRange(App app, Dictionary<string, object> d)
        {
            string id = Json.Str(d, "id"), by = Json.Str(d, "by"), byName = Json.Str(d, "byName") ?? "A device";
            string share = Json.Str(d, "share") ?? "", rel = Json.Str(d, "path") ?? "", name = Json.Str(d, "name") ?? "";
            long start = Math.Max(0, Json.Long(d, "start", 0));
            int length = (int)Math.Max(0, Math.Min(MaxRange, Json.Long(d, "length", 0)));
            if (app.Api == null || string.IsNullOrEmpty(id)) return;
            var answer = Start(d);
            try
            {
                var f = Asked((await AccessFor(app, d)).Shares, app, answer, by, byName, share);
                if (f != null)
                {
                    string norm = "", file = null;
                    Entry e = null;
                    await Task.Run(() => { string dir = Resolve(f, rel, out norm); if (dir != null) file = Inside(dir, name, out e); });
                    if (file == null || e.Dir) No(answer, "not-found", "That file isn't there");
                    else
                    {
                        byte[] data;
                        long size;
                        using (var fs = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete, 1 << 16, true))
                        {
                            size = fs.Length;
                            int n = (int)Math.Max(0, Math.Min(length, size - start));
                            data = new byte[n];
                            if (n > 0)
                            {
                                fs.Seek(start, SeekOrigin.Begin);
                                int got = 0, r;
                                while (got < n && (r = await fs.ReadAsync(data, got, n - got)) > 0) got += r;
                                if (got < n) Array.Resize(ref data, got);
                            }
                        }
                        RangeLog(by, byName, f.Name + "\\" + (norm.Length > 0 ? norm.Replace('/', '\\') + "\\" : "") + name.Replace('/', '\\'));
                        var req = app.Api.Request(HttpMethod.Post, "/api/devices/me/files/range?id=" + Uri.EscapeDataString(id));
                        req.Headers.TryAddWithoutValidation("X-Beam-Size", size.ToString());
                        req.Content = new ByteArrayContent(data);
                        req.Content.Headers.ContentType = new MediaTypeHeaderValue("application/octet-stream");
                        using (var res = await app.Api.Send(req, 120, CancellationToken.None, HttpCompletionOption.ResponseContentRead))
                            if (!res.IsSuccessStatusCode) Log.Write("Files: a piece of a file wasn't taken (" + (int)res.StatusCode + ")");
                        return;
                    }
                }
            }
            catch (Exception ex) { No(answer, "error", "This PC couldn't read that file"); Log.Error("Files", ex); }
            await Answer(app, answer);
        }

        // Once per device and file in 10 minutes (a video asks for many pieces).
        static void RangeLog(string by, string byName, string where)
        {
            string key = (by ?? "") + "|" + where;
            long now = Fmt.NowMs(), last;
            lock (rangeLogged)
            {
                if (rangeLogged.TryGetValue(key, out last) && now - last < 600000) return;
                if (rangeLogged.Count > 500) rangeLogged.Clear();
                rangeLogged[key] = now;
            }
            Log.Write("Files: " + byName + " opened " + where + " (to play it or read it whole)");
        }
    }

    // The Recycle Bin, without any window (SHFileOperation, silent, undoable). A test instance's scratch files are deleted.
    static class RecycleBin
    {
        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        struct SHFILEOPSTRUCT { public IntPtr hwnd; public uint wFunc; public string pFrom, pTo; public ushort fFlags; public bool fAnyOperationsAborted; public IntPtr hNameMappings; public string lpszProgressTitle; }
        [DllImport("shell32.dll", CharSet = CharSet.Unicode)] static extern int SHFileOperation(ref SHFILEOPSTRUCT op);
        const uint FO_DELETE = 3;
        const ushort FOF_SILENT = 0x4, FOF_NOCONFIRMATION = 0x10, FOF_ALLOWUNDO = 0x40, FOF_NOERRORUI = 0x400;

        public static string Send(string path, bool dir, bool scratch)
        {
            if (scratch) { try { if (dir) Directory.Delete(path, true); else File.Delete(path); return null; } catch (Exception ex) { return ex.Message; } }
            var op = new SHFILEOPSTRUCT { wFunc = FO_DELETE, pFrom = path + "\0\0", fFlags = FOF_SILENT | FOF_NOCONFIRMATION | FOF_ALLOWUNDO | FOF_NOERRORUI };
            int r = SHFileOperation(ref op);
            return r == 0 && !op.fAnyOperationsAborted ? null : "Windows didn't move it (" + r + ")";
        }
    }
}
