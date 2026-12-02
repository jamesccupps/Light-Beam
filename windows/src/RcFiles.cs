// Files into a remote control session (Windows 1.37, Beam-dev\plan\rc-files-1202.md; the user, controlling Desktop from
// the laptop: "i tried dragging files from file exploer on my laptop into file explorer on my desktop through screen
// connect, it showed it as copy like i could do it but then it didnt actually do it"). The viewer drops files on the
// picture, or pastes files it copied; its Windows app sends them as Beam file items to this PC (the server's route:
// resumable, checked), and names each item here as its upload starts. This PC saves them quietly into a folder of its own
// (no pop-up, not the Beam folder), then:
// - a drop: into the folder of the File Explorer window under the drop point (its tab in front), or the desktop's;
//   anything else (an app) gets them on the clipboard, and the viewer says "press Ctrl+V there";
// - a paste: onto the clipboard as Explorer's Copy puts them; the viewer's held Ctrl+V then pastes them.
// Only the verified, live viewer of a picture session (never kvm), only items from that viewer's device for this PC.
// Names are made safe, nothing is overwritten, folders (sent as .zip) are unpacked into a fresh folder. beam.log: counts,
// sizes and the target folder's name, never file names.
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading.Tasks;

namespace Beam
{
    class RcFileBatch
    {
        public long N;
        public string Op;               // "drop" or "paste"
        public bool HasPoint;
        public int M, X, Y;             // the drop's point: screen M, physical pixels within it
        public int Count;               // as the viewer announced it
        public long Bytes;
        public RcSession Session;
        public string Folder;           // where they're saved first (Config.RemoteFilesFolder\<stamp>-<n>)
        public readonly List<RcFileEntry> Items = new List<RcFileEntry>();
        public bool Ended;              // the viewer's files-end { ok: true }: every upload is done
        public bool Done;               // carried out, failed or cancelled
        public bool Working;            // a move or an unpacking is under way
    }

    class RcFileEntry
    {
        public string Id, Name;
        public long Size;
        public bool Dir;                // a folder sent as a .zip: unpacked here
        public string Path;             // saved (unpacked) here
        public string Error;
        public bool Finished { get { return Path != null || Error != null; } }
    }

    partial class RemoteControl
    {
        const int MaxBatchItems = 1000;
        static readonly Regex ItemId = new Regex("^[A-Za-z0-9_-]{8,64}$");
        RcFileBatch fileBatch;          // one at a time (UI thread)
        string testDropAt;              // tests: "clipboard" or a folder, instead of the window under the point
        bool stagingSwept;

        // The viewer's files messages (UI thread, from OnViewerCtl).
        void OnViewerFiles(RcSession s, string t, Dictionary<string, object> m)
        {
            if (s.Kvm || !s.Verified || s != current || s.State != RcState.Live) return;
            long n = Json.Long(m, "n", 0);
            if (n <= 0) return;
            var b = fileBatch;
            switch (t)
            {
                case "files":
                {
                    string op = Json.Str(m, "op");
                    if (op != "drop" && op != "paste" && op != "send") return; // (send: the viewer's "Send files to the PC", onto the clipboard)
                    if (b != null && !b.Done) FinishBatch(b, false, "a new one started", null);
                    SweepStaging();
                    b = new RcFileBatch();
                    b.N = n;
                    b.Op = op;
                    b.Session = s;
                    b.Count = (int)Math.Max(0, Math.Min(MaxBatchItems, Json.Long(m, "count", 0)));
                    b.Bytes = Math.Max(0, Json.Long(m, "bytes", 0));
                    var at = Json.Obj(Json.Get(m, "at"));
                    if (op == "drop" && at != null)
                    {
                        b.HasPoint = true;
                        b.M = (int)Json.Long(at, "m", s.Screen);
                        b.X = (int)Json.Long(at, "x", 0);
                        b.Y = (int)Json.Long(at, "y", 0);
                    }
                    b.Folder = Path.Combine(app.Cfg.RemoteFilesFolder, DateTime.Now.ToString("yyyyMMdd-HHmmss", CultureInfo.InvariantCulture) + "-" + n.ToString(CultureInfo.InvariantCulture));
                    try { Directory.CreateDirectory(b.Folder); }
                    catch (Exception ex) { Log.Error("Remote control: a folder for the viewer's files", ex); FinishBatch(b, false, "this PC couldn't make a folder for them", null); return; }
                    fileBatch = b;
                    Log.Write("Remote control: " + s.ViewerName + " is sending " + Plural(b.Count, "file") + " (" + Fmt.Size(b.Bytes) + ") to " +
                        (op == "drop" ? "drop on this PC's screen" : op == "paste" ? "paste here" : "put on this PC's clipboard"));
                    break;
                }
                case "file":
                {
                    if (b == null || b.Done || b.N != n || b.Ended) return;
                    string id = Json.Str(m, "id");
                    if (id == null || !ItemId.IsMatch(id) || b.Items.Count >= MaxBatchItems || b.Items.Any(e => e.Id == id)) return;
                    var entry = new RcFileEntry();
                    entry.Id = id;
                    entry.Name = FileUtil.SafeName(Json.Str(m, "name") ?? "file");
                    entry.Size = Math.Max(0, Json.Long(m, "size", 0));
                    entry.Dir = Json.Bool(m, "dir", false);
                    b.Items.Add(entry);
                    app.ClaimRemoteFile(id, s.ViewerId, b.Folder, (path, error) => OnRemoteFileSaved(b, entry, path, error));
                    break;
                }
                case "files-end":
                {
                    if (b == null || b.Done || b.N != n) return;
                    if (!Json.Bool(m, "ok", false)) { FinishBatch(b, false, "the viewer stopped sending them", null); return; }
                    b.Ended = true;
                    app.ReleaseParkedFiles(s.ViewerId); // (every one of the batch was named before this, in order)
                    TryFinishBatch(b);
                    break;
                }
            }
        }

        // One item saved here (or not), on the UI thread. A folder's .zip is unpacked first.
        void OnRemoteFileSaved(RcFileBatch b, RcFileEntry entry, string path, string error)
        {
            if (b.Done) { if (path != null && b.Op == "drop") TryDeleteStaged(path, b.Folder); return; }
            if (path == null) { entry.Error = error ?? "it didn't arrive"; TryFinishBatch(b); return; }
            if (!entry.Dir) { entry.Path = path; TryFinishBatch(b); return; }
            b.Working = true;
            string folder = b.Folder;
            Task.Run(() =>
            {
                string unpacked = null, err = null;
                try
                {
                    string name = entry.Name.EndsWith(".zip", StringComparison.OrdinalIgnoreCase) ? entry.Name.Substring(0, entry.Name.Length - 4) : entry.Name;
                    unpacked = FileUtil.UniquePath(folder, FileUtil.SafeName(name));
                    Directory.CreateDirectory(unpacked);
                    ZipFile.ExtractToDirectory(path, unpacked); // (it refuses an entry that would land outside)
                    if (IsUnder(path, folder)) FileUtil.TryDelete(path);
                }
                catch (Exception ex)
                {
                    err = "its folder couldn't be unpacked here";
                    Log.Error("Remote control: unpacking a folder from the viewer", ex);
                    try { if (unpacked != null && IsUnder(unpacked, folder) && Directory.Exists(unpacked)) Directory.Delete(unpacked, true); } catch { } // (what got out before it stopped)
                    unpacked = null;
                }
                app.Post(() =>
                {
                    b.Working = false;
                    if (unpacked != null) entry.Path = unpacked; else entry.Error = err;
                    TryFinishBatch(b);
                });
            });
        }

        void TryFinishBatch(RcFileBatch b)
        {
            if (b.Done || !b.Ended || b.Working || b.Items.Any(e => !e.Finished)) return;
            var saved = b.Items.Where(e => e.Path != null).ToList();
            if (saved.Count == 0) { FinishBatch(b, false, b.Items.Count == 0 ? "nothing came" : b.Items[0].Error, null); return; }
            if (b.Op == "paste") { ToClipboard(b, saved, null); return; }
            if (b.Op == "send") { ToClipboard(b, saved, "sent"); return; }
            string kind, folder = DropFolder(b, out kind);
            if (folder == null) { ToClipboard(b, saved, "app"); return; }
            b.Working = true;
            Task.Run(() =>
            {
                var moved = new List<KeyValuePair<RcFileEntry, string>>();
                string err = null;
                foreach (var e in saved)
                {
                    try { moved.Add(new KeyValuePair<RcFileEntry, string>(e, MoveInto(e.Path, folder))); }
                    catch (Exception ex) { err = ex is UnauthorizedAccessException ? "this PC doesn't let Beam write there" : "it couldn't be put there"; Log.Error("Remote control: a dropped file into its folder", ex); break; }
                }
                app.Post(() =>
                {
                    b.Working = false;
                    foreach (var kv in moved) if (!kv.Key.Dir) app.St.SetLocalPath(kv.Key.Id, kv.Value);
                    if (err != null && moved.Count == 0) { ToClipboard(b, saved, "failed"); return; }
                    TryDeleteFolder(b.Folder);
                    var where = new Dictionary<string, object>();
                    string shown = Path.GetFileName(folder.TrimEnd('\\'));
                    where["where"] = kind;
                    where["folder"] = kind == "desktop" ? "Desktop" : shown.Length > 0 ? shown : folder;
                    if (err != null) where["error"] = (saved.Count - moved.Count) + " of them: " + err;
                    Log.Write("Remote control: " + b.Session.ViewerName + "'s " + Plural(moved.Count, "file") + " went into " + (kind == "desktop" ? "the desktop" : "the folder " + where["folder"]) +
                        (err != null ? " (" + (saved.Count - moved.Count) + " couldn't)" : ""));
                    FinishBatch(b, true, null, where, moved.Count);
                });
            });
        }

        // On this PC's clipboard as Explorer's Copy puts them (a paste, or a drop on an app). Not announced back to the
        // viewer as a copy of this PC's own (clipOwn).
        void ToClipboard(RcFileBatch b, List<RcFileEntry> saved, string why)
        {
            bool ok = ClipPayload.SetFiles(saved.Select(e => e.Path).ToList());
            if (!ok) { FinishBatch(b, false, "this PC's clipboard was busy", null); return; }
            clipOwn = ClipPayload.ShareSequence();
            var where = new Dictionary<string, object>();
            where["where"] = "clipboard";
            if (why != null) where["why"] = why; // "app": dropped on an app (or a place that isn't a folder); "failed": the folder refused them
            Log.Write("Remote control: " + b.Session.ViewerName + "'s " + Plural(saved.Count, "file") + " are on this PC's clipboard" +
                (b.Op == "drop" ? (why == "failed" ? " (the folder under the drop refused them)" : " (dropped on an app, or a place that isn't a folder)") : ""));
            FinishBatch(b, true, null, where, saved.Count);
        }

        // A file item from this device should wait for the viewer to name it: a batch of its is still being sent (App).
        public bool ExpectsFilesFrom(string device)
        {
            var b = fileBatch;
            return b != null && !b.Done && !b.Ended && b.Session != null && device != null && b.Session.ViewerId == device;
        }

        void FinishBatch(RcFileBatch b, bool ok, string error, Dictionary<string, object> where, int count = 0)
        {
            if (b.Done) return;
            b.Done = true;
            if (fileBatch == b) fileBatch = null;
            if (b.Session != null) app.ReleaseParkedFiles(b.Session.ViewerId);
            if (!ok)
            {
                foreach (var e in b.Items) if (!e.Finished) app.UnclaimRemoteFile(e.Id);
                TryDeleteFolder(b.Folder, true);
                Log.Write("Remote control: the viewer's files weren't put anywhere (" + (error ?? "stopped") + ")");
            }
            var a = where ?? new Dictionary<string, object>();
            a["t"] = "files-done";
            a["n"] = b.N;
            a["ok"] = ok;
            a["count"] = (long)count;
            if (!ok) a["error"] = error ?? "stopped";
            if (b.Session != null && b.Session == current) SendCtl(b.Session, a);
        }

        // The session ended: a batch still coming stops (its items that arrive later are saved as any file).
        void EndFiles(RcSession s)
        {
            var b = fileBatch;
            if (b != null && b.Session == s && !b.Done) FinishBatch(b, false, "the session ended", null);
        }

        // Where a drop goes: the folder of the File Explorer window under its point, or the desktop's; null for anything
        // else. (kind: "folder" or "desktop")
        string DropFolder(RcFileBatch b, out string kind)
        {
            kind = "folder";
            if (app.Cfg.CustomPath)
            {
                if (testDropAt == null || testDropAt == "clipboard") return null;
                if (testDropAt == "desktop") { kind = "desktop"; return Path.Combine(app.Cfg.Dir, "Desktop"); }
                return testDropAt;
            }
            if (!b.HasPoint) return null;
            var sc = DesktopLayout.Current().Screen(b.M);
            if (sc == null) return null;
            int x = sc.X + Math.Max(0, Math.Min(sc.W - 1, b.X)), y = sc.Y + Math.Max(0, Math.Min(sc.H - 1, b.Y));
            bool desktop;
            string folder = RcDropTarget.FolderAt(x, y, out desktop);
            if (desktop) kind = "desktop";
            return folder;
        }

        // Moves a saved file or folder into `folder` under a free name (never over anything); across drives too.
        static string MoveInto(string path, string folder)
        {
            bool dir = Directory.Exists(path);
            string to = FileUtil.UniquePath(folder, Path.GetFileName(path.TrimEnd('\\')));
            if (!dir) { File.Move(path, to); return to; }
            if (string.Equals(Path.GetPathRoot(path), Path.GetPathRoot(to), StringComparison.OrdinalIgnoreCase)) { Directory.Move(path, to); return to; }
            CopyFolder(path, to);
            try { Directory.Delete(path, true); } catch (Exception ex) { Log.Error("Remote control: a copied folder left behind", ex); }
            return to;
        }

        static void CopyFolder(string from, string to)
        {
            Directory.CreateDirectory(to);
            foreach (var f in Directory.GetFiles(from)) File.Copy(f, Path.Combine(to, Path.GetFileName(f)));
            foreach (var d in Directory.GetDirectories(from)) CopyFolder(d, Path.Combine(to, Path.GetFileName(d)));
        }

        static bool IsUnder(string path, string folder)
        {
            try { return Path.GetFullPath(path).StartsWith(Path.GetFullPath(folder).TrimEnd('\\') + "\\", StringComparison.OrdinalIgnoreCase); }
            catch { return false; }
        }

        // A saved file that arrived after its batch was given up: only one of Beam's own, in that batch's folder.
        static void TryDeleteStaged(string path, string folder)
        {
            if (IsUnder(path, folder)) FileUtil.TryDelete(path);
        }

        // A batch's own folder (under Config.RemoteFilesFolder): empty after a drop; everything in it when it's given up.
        void TryDeleteFolder(string folder, bool all = false)
        {
            if (folder == null || !IsUnder(folder, app.Cfg.RemoteFilesFolder)) return;
            try { if (Directory.Exists(folder) && (all || !Directory.EnumerateFileSystemEntries(folder).Any())) Directory.Delete(folder, true); }
            catch (Exception ex) { Log.Error("Remote control: a folder of the viewer's files", ex); }
        }

        // Pasted files stay in their folder (the clipboard points there) for 2 days: older batches go at the first batch
        // after Beam starts. Only folders of Beam's own naming under its own Remote files folder.
        void SweepStaging()
        {
            if (stagingSwept) return;
            stagingSwept = true;
            string root = app.Cfg.RemoteFilesFolder;
            Task.Run(() =>
            {
                try
                {
                    if (!Directory.Exists(root)) return;
                    var named = new Regex(@"^\d{8}-\d{6}-\d+$");
                    foreach (var d in Directory.GetDirectories(root))
                    {
                        try
                        {
                            if (!named.IsMatch(Path.GetFileName(d))) continue;
                            if (DateTime.Now - Directory.GetCreationTime(d) < TimeSpan.FromDays(2)) continue;
                            Directory.Delete(d, true);
                        }
                        catch (Exception ex) { Log.Error("Remote control: an old folder of a viewer's files", ex); }
                    }
                }
                catch (Exception ex) { Log.Error("Remote control: the viewer's files' folder", ex); }
            });
        }

        // (1.37) The viewer asks for the files copied on this PC (selected in File Explorer, Ctrl+C): they go to the viewer's
        // device as Beam files (folders zipped, the originals stay, no pop-up). `files-got` says at once how many (or that
        // nothing is copied), `files-sent` once they're all up. Only what the clipboard holds, only to that device.
        void SendCopiedFiles(RcSession s, long n)
        {
            if (s.Kvm || !s.Verified || s != current || s.State != RcState.Live || n <= 0) return;
            var got = new Dictionary<string, object>();
            got["t"] = "files-got";
            got["n"] = n;
            var paths = ClipPayload.ReadFiles().Take(MaxBatchItems).ToList();
            if (paths.Count == 0) { got["ok"] = false; got["error"] = "nothing copied"; SendCtl(s, got); return; }
            var jobs = new List<UploadJob>();
            int left = 0;
            bool failed = false;
            string error = null;
            Action<UploadJob> finished = job =>
            {
                if (job.State != JobState.Done) { failed = true; if (error == null) error = job.Error ?? "an upload stopped"; }
                if (--left > 0) return;
                var sent = new Dictionary<string, object>();
                sent["t"] = "files-sent";
                sent["n"] = n;
                sent["ok"] = !failed;
                if (failed) sent["error"] = error;
                Log.Write("Remote control: the files copied here " + (failed ? "didn't all reach " : "reached ") + s.ViewerName);
                if (s == current) SendCtl(s, sent);
            };
            int count = app.SendFiles(paths, new List<string> { s.ViewerId }, false, "remote control", finished, false, null, jobs);
            left = count;
            got["ok"] = count > 0;
            got["count"] = (long)count;
            long bytes = jobs.Sum(j => Math.Max(0, j.Size));
            bool folders = jobs.Any(j => j.SourceFolder != null); // (a folder's size is known once it's zipped: none said then)
            if (!folders) got["bytes"] = bytes;
            if (count == 0) got["error"] = "nothing copied";
            SendCtl(s, got);
            if (count > 0) Log.Write("Remote control: " + Plural(count, "file") + " copied here (" + (folders ? "folders among them" : Fmt.Size(bytes)) + ") on their way to " + s.ViewerName + " (it asked)");
        }

        static string Plural(int n, string what) { return n + " " + what + (n == 1 ? "" : "s"); }
    }

    // The File Explorer window (or the desktop) at a point of the virtual desktop, and the folder it shows. File Explorer's
    // tabs (Windows 11) share one window: the tab in front is its first ShellTabWindowClass, and each shell window's
    // IShellBrowser says which tab it is. A place that isn't a folder on disk (This PC, Home, a library, a .zip) is none.
    static class RcDropTarget
    {
        public static string FolderAt(int x, int y, out bool desktop)
        {
            desktop = false;
            try
            {
                var pt = new POINT { X = x, Y = y };
                IntPtr hwnd = WindowFromPoint(pt);
                if (hwnd == IntPtr.Zero) return null;
                IntPtr root = GetAncestor(hwnd, 2); // GA_ROOT
                string cls = ClassOf(root);
                if (cls == "Progman" || cls == "WorkerW")
                {
                    desktop = true;
                    return Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory);
                }
                if (cls != "CabinetWClass" && cls != "ExploreWClass") return null;
                string path = ExplorerFolder(root);
                return path != null && Directory.Exists(path) ? path : null;
            }
            catch (Exception ex) { Log.Error("Remote control: the window under a drop", ex); return null; }
        }

        static string ExplorerFolder(IntPtr window)
        {
            Type shellType = Type.GetTypeFromProgID("Shell.Application");
            if (shellType == null) return null;
            object shell = Activator.CreateInstance(shellType);
            try
            {
                object windows = Call(shell, "Windows");
                int count = Convert.ToInt32(Get(windows, "Count"), CultureInfo.InvariantCulture);
                IntPtr activeTab = FindWindowEx(window, IntPtr.Zero, "ShellTabWindowClass", null);
                var mine = new List<object>();
                for (int i = 0; i < count; i++)
                {
                    object w = null;
                    try { w = Call(windows, "Item", i); } catch { }
                    if (w == null) continue;
                    long h;
                    try { h = Convert.ToInt64(Get(w, "HWND"), CultureInfo.InvariantCulture); } catch { continue; }
                    if (h == window.ToInt64()) mine.Add(w);
                }
                object pick = null;
                if (mine.Count == 1) pick = mine[0];
                else foreach (var w in mine) if (activeTab != IntPtr.Zero && TabOf(w) == activeTab) { pick = w; break; }
                if (pick == null) return null;
                object doc = Get(pick, "Document");
                object folder = doc != null ? Get(doc, "Folder") : null;
                object self = folder != null ? Get(folder, "Self") : null;
                return self != null ? Get(self, "Path") as string : null;
            }
            finally { try { Marshal.FinalReleaseComObject(shell); } catch { } }
        }

        static IntPtr TabOf(object shellWindow)
        {
            try
            {
                var sp = shellWindow as IServiceProviderNative;
                if (sp == null) return IntPtr.Zero;
                Guid service = new Guid("4C96BE40-915C-11CF-99D3-00AA004AE837"), iid = new Guid("000214E2-0000-0000-C000-000000000046");
                object browser;
                if (sp.QueryService(ref service, ref iid, out browser) != 0 || browser == null) return IntPtr.Zero;
                var sb = browser as IShellBrowserWindow;
                IntPtr tab;
                return sb != null && sb.GetWindow(out tab) == 0 ? tab : IntPtr.Zero;
            }
            catch { return IntPtr.Zero; }
        }

        static object Call(object o, string name, params object[] args) { return o.GetType().InvokeMember(name, BindingFlags.InvokeMethod, null, o, args); }
        static object Get(object o, string name) { return o.GetType().InvokeMember(name, BindingFlags.GetProperty, null, o, null); }

        static string ClassOf(IntPtr hwnd)
        {
            var sb = new StringBuilder(256);
            return GetClassName(hwnd, sb, sb.Capacity) > 0 ? sb.ToString() : "";
        }

        [StructLayout(LayoutKind.Sequential)] struct POINT { public int X, Y; }
        [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(POINT pt);
        [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr hwnd, uint flags);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr hwnd, StringBuilder name, int max);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr FindWindowEx(IntPtr parent, IntPtr after, string cls, string title);

        [ComImport, Guid("6D5140C1-7436-11CE-8034-00AA006009FA"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface IServiceProviderNative
        {
            [PreserveSig] int QueryService(ref Guid service, ref Guid riid, [MarshalAs(UnmanagedType.IUnknown)] out object obj);
        }

        // IShellBrowser: only IOleWindow's GetWindow, its first method.
        [ComImport, Guid("000214E2-0000-0000-C000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface IShellBrowserWindow
        {
            [PreserveSig] int GetWindow(out IntPtr hwnd);
        }
    }
}
