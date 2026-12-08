// A work PC's files (the work agent 1.1; Beam 1.47; the user, 2026-12-03: "we should have some way to browse files on the
// pc and either copy from or paste to the pc in that or make new files, like opening windows explorer but itd be that pcs
// files"). Shared folders' requests (Beam for Windows' protocol: files-request, files-copy, files-search, files-preview,
// files-icons, files-thumbs; answered by POST /api/devices/me/files) with the PC's drives as the roots, and a work PC's
// writes: files-put (files sent to it, saved into a folder, never over one), files-mkdir, files-new, files-rename,
// files-delete (to the Recycle Bin). As SYSTEM, inside the drive asked for; hidden + system together (the page file,
// System Volume Information) never shown. The log says what was done and how many, never a file's name.
using System;
using System.Collections.Generic;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

namespace BeamWork
{
    static class Files
    {
        const int MaxEntries = 2000, MaxResults = 300;
        const long MaxPicture = 4L << 20, MaxText = 256 << 10, MaxPdf = 10L << 20;
        static readonly HashSet<string> Seen = new HashSet<string>();

        public static void OnEvent(Agent agent, string ev, Dictionary<string, object> d)
        {
            string id = Json.Str(d, "id");
            if (string.IsNullOrEmpty(id) || id.Length > 64) return;
            lock (Seen) { if (!Seen.Add(id)) return; if (Seen.Count > 1000) Seen.Clear(); }
            Task.Run(async () =>
            {
                Dictionary<string, object> answer;
                try { answer = await Handle(agent, ev, d).ConfigureAwait(false); }
                catch (Refused r) { answer = No(r.Reason, r.Message); }
                catch (UnauthorizedAccessException) { answer = No("not-allowed", "Windows refused it"); }
                catch (FileNotFoundException) { answer = No("not-found", "It isn't there any more"); }
                catch (DirectoryNotFoundException) { answer = No("not-found", "That folder isn't there any more"); }
                catch (IOException ex) { answer = No("error", ex.Message); }
                catch (Exception ex) { Log.Error("files " + ev, ex); answer = No("error", "The work agent couldn't do that"); }
                if (answer == null) return; // (1.5: a piece is its own answer)
                answer["id"] = id;
                try { await agent.Api.Call(HttpMethod.Post, "/api/devices/me/files", answer, 60, CancellationToken.None).ConfigureAwait(false); }
                catch (Exception ex) { Log.Write("Files: couldn't answer (" + Agent.Describe(ex) + ")"); }
            });
        }

        sealed class Refused : Exception { public readonly string Reason; public Refused(string reason, string message) : base(message) { Reason = reason; } }
        static Dictionary<string, object> No(string reason, string why) { var a = new Dictionary<string, object>(); a["ok"] = false; a["reason"] = reason; a["error"] = why; return a; }
        static Dictionary<string, object> Ok() { var a = new Dictionary<string, object>(); a["ok"] = true; return a; }

        static async Task<Dictionary<string, object>> Handle(Agent agent, string ev, Dictionary<string, object> d)
        {
            string share = Json.Str(d, "share") ?? "", path = Json.Str(d, "path") ?? "";
            if (ev == "files-request" && share.Length == 0) return Shares();
            string root = RootOf(share);
            string dir = Inside(root, path);
            switch (ev)
            {
                case "files-request": return List(share, root, dir, path);
                case "files-copy": return Copy(agent, d, dir);
                case "files-search": return Search(dir, Json.Str(d, "q") ?? "");
                case "files-preview": return Preview(dir, Names(d).FirstOrDefault() ?? Json.Str(d, "name") ?? "");
                case "files-icons": { var a = Ok(); a["icons"] = new Dictionary<string, object>(); a["types"] = new Dictionary<string, object>(); return a; }
                case "files-thumbs": { var a = Ok(); a["thumbs"] = new Dictionary<string, object>(); a["none"] = Names(d).ToArray(); return a; }
                case "files-put": return await Put(agent, d, dir).ConfigureAwait(false);
                case "files-mkdir": return Make(dir, Json.Str(d, "name"), true);
                case "files-new": return Make(dir, Json.Str(d, "name"), false);
                case "files-rename": return Rename(dir, Json.Str(d, "name"), Json.Str(d, "to"));
                case "files-delete": return Delete(dir, Names(d));
                case "files-range": return await Range(agent, d, dir).ConfigureAwait(false); // (1.5)
            }
            throw new Refused("error", "The work agent doesn't know that request");
        }

        // ---- the roots: the PC's drives (an 8-hex id from the letter: "00000043" is C:)

        static Dictionary<string, object> Shares()
        {
            var list = new List<object>();
            foreach (var drive in DriveInfo.GetDrives())
            {
                if (!drive.IsReady || (drive.DriveType != DriveType.Fixed && drive.DriveType != DriveType.Removable)) continue;
                char letter = char.ToUpperInvariant(drive.Name[0]);
                var s = new Dictionary<string, object>();
                s["id"] = ((int)letter).ToString("x8");
                string label = "";
                try { label = drive.VolumeLabel; } catch { }
                s["name"] = (label.Length > 0 ? label : drive.DriveType == DriveType.Removable ? "USB drive" : "Local Disk") + " (" + letter + ":)";
                list.Add(s);
            }
            var a = Ok();
            a["shares"] = list.ToArray();
            return a;
        }

        static string RootOf(string share)
        {
            int code;
            if (share.Length != 8 || !int.TryParse(share, System.Globalization.NumberStyles.HexNumber, null, out code) || code < 'A' || code > 'Z') throw new Refused("not-shared", "That isn't one of this PC's drives");
            string root = ((char)code) + @":\";
            if (!Directory.Exists(root)) throw new Refused("not-found", "That drive isn't there any more");
            return root;
        }

        // A path inside the drive (forward slashes from the page), never outside it.
        static string Inside(string root, string path)
        {
            string rel = (path ?? "").Replace('/', '\\').Trim('\\');
            string full = Path.GetFullPath(Path.Combine(root, rel));
            if (!full.StartsWith(root, StringComparison.OrdinalIgnoreCase)) throw new Refused("not-allowed", "That's outside the drive");
            return full;
        }

        static string Child(string dir, string name)
        {
            if (string.IsNullOrEmpty(name) || name.Length > 1024) throw new Refused("not-found", "No name");
            string full = Path.GetFullPath(Path.Combine(dir, name.Replace('/', '\\')));
            if (!full.StartsWith(dir.TrimEnd('\\') + "\\", StringComparison.OrdinalIgnoreCase)) throw new Refused("not-allowed", "That's outside the folder");
            return full;
        }

        static bool Shown(FileSystemInfo f) { var a = f.Attributes; return !((a & FileAttributes.Hidden) != 0 && (a & FileAttributes.System) != 0); }
        static long Ms(DateTime t) { return (long)(t.ToUniversalTime() - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds; }
        static IEnumerable<string> Names(Dictionary<string, object> d) { var a = Json.Get(d, "names") as object[]; return a == null ? Enumerable.Empty<string>() : a.OfType<string>(); }

        // ---- reading

        static Dictionary<string, object> List(string share, string root, string dir, string path)
        {
            var info = new DirectoryInfo(dir);
            if (!info.Exists) throw new Refused("not-found", "That folder isn't there any more");
            var entries = new List<object>();
            bool more = false;
            foreach (var f in info.EnumerateFileSystemInfos().Where(Shown).OrderBy(f => f is FileInfo).ThenBy(f => f.Name, StringComparer.OrdinalIgnoreCase))
            {
                if (entries.Count >= MaxEntries) { more = true; break; }
                var e = new Dictionary<string, object>();
                e["n"] = f.Name;
                if (f is DirectoryInfo) e["dir"] = true; else e["s"] = ((FileInfo)f).Length;
                e["m"] = Ms(f.LastWriteTime);
                entries.Add(e);
            }
            var a = Ok();
            a["share"] = share;
            a["name"] = root.Substring(0, 2);
            a["path"] = (path ?? "").Replace('\\', '/').Trim('/');
            a["entries"] = entries.ToArray();
            if (more) a["more"] = true;
            return a;
        }

        static Dictionary<string, object> Search(string dir, string q)
        {
            if (q.Trim().Length == 0) throw new Refused("error", "Nothing to look for");
            var results = new List<object>();
            var until = DateTime.UtcNow.AddSeconds(10);
            var stack = new Stack<string>();
            stack.Push(dir);
            while (stack.Count > 0 && results.Count < MaxResults && DateTime.UtcNow < until)
            {
                string at = stack.Pop();
                IEnumerable<FileSystemInfo> list;
                try { list = new DirectoryInfo(at).EnumerateFileSystemInfos().Where(Shown).ToList(); } catch { continue; }
                foreach (var f in list)
                {
                    bool isDir = f is DirectoryInfo;
                    if (isDir && (f.Attributes & FileAttributes.ReparsePoint) == 0) stack.Push(f.FullName);
                    if (f.Name.IndexOf(q.Trim(), StringComparison.OrdinalIgnoreCase) < 0) continue;
                    var e = new Dictionary<string, object>();
                    string parent = Path.GetDirectoryName(f.FullName) ?? dir;
                    e["p"] = parent.Length > dir.Length ? parent.Substring(dir.TrimEnd('\\').Length + 1).Replace('\\', '/') : "";
                    e["n"] = f.Name;
                    if (isDir) e["dir"] = true; else e["s"] = ((FileInfo)f).Length;
                    e["m"] = Ms(f.LastWriteTime);
                    results.Add(e);
                    if (results.Count >= MaxResults) break;
                }
            }
            var a = Ok();
            a["results"] = results.ToArray();
            return a;
        }

        static Dictionary<string, object> Preview(string dir, string name)
        {
            var f = new FileInfo(Child(dir, name));
            if (!f.Exists) throw new Refused("not-found", "It isn't there any more");
            string ext = f.Extension.ToLowerInvariant();
            string type = null, kind = null;
            long max = 0;
            if (ext == ".jpg" || ext == ".jpeg") { type = "image/jpeg"; kind = "picture"; max = MaxPicture; }
            else if (ext == ".png") { type = "image/png"; kind = "picture"; max = MaxPicture; }
            else if (ext == ".gif") { type = "image/gif"; kind = "picture"; max = MaxPicture; }
            else if (ext == ".webp") { type = "image/webp"; kind = "picture"; max = MaxPicture; }
            else if (ext == ".pdf") { type = "application/pdf"; kind = "pdf"; max = MaxPdf; }
            else if (new[] { ".txt", ".log", ".csv", ".ini", ".cfg", ".conf", ".json", ".xml", ".md", ".ps1", ".bat", ".cmd", ".reg", ".yml", ".yaml", ".sql", ".tsv" }.Contains(ext)) { type = "text/plain"; kind = "text"; max = MaxText; }
            if (type == null) throw new Refused("no-preview", "Beam doesn't show that kind of file");
            bool cut = false;
            byte[] data;
            if (kind == "text")
            {
                using (var s = new FileStream(f.FullName, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
                {
                    int n = (int)Math.Min(s.Length, MaxText);
                    cut = s.Length > MaxText;
                    if (cut) s.Seek(-n, SeekOrigin.End); // (a log's end is what matters)
                    data = new byte[n];
                    int got = 0;
                    while (got < n) { int r = s.Read(data, got, n - got); if (r <= 0) break; got += r; }
                }
            }
            else
            {
                if (f.Length > max) throw new Refused("no-preview", "It's too big to show here: copy it instead");
                using (var s = new FileStream(f.FullName, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
                using (var ms = new MemoryStream()) { s.CopyTo(ms); data = ms.ToArray(); }
            }
            var a = Ok();
            a["data"] = Convert.ToBase64String(data);
            a["type"] = type;
            a["kind"] = kind;
            a["size"] = f.Length;
            if (cut) a["truncated"] = true;
            return a;
        }

        // ---- (1.5, Beam 1.52) a piece of a file (a video played, a whole text): raw to the server, X-Beam-Size

        static async Task<Dictionary<string, object>> Range(Agent agent, Dictionary<string, object> d, string dir)
        {
            var f = new FileInfo(Child(dir, Names(d).FirstOrDefault() ?? Json.Str(d, "name") ?? ""));
            if (!f.Exists) throw new Refused("not-found", "It isn't there any more");
            long start = Math.Max(0, Json.Long(d, "start", 0));
            int length = (int)Math.Max(0, Math.Min(4L << 20, Json.Long(d, "length", 0)));
            byte[] data;
            long size;
            using (var s = new FileStream(f.FullName, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
            {
                size = s.Length;
                int n = (int)Math.Max(0, Math.Min(length, size - start));
                data = new byte[n];
                if (n > 0) { s.Seek(start, SeekOrigin.Begin); int got = 0, r; while (got < n && (r = s.Read(data, got, n - got)) > 0) got += r; if (got < n) Array.Resize(ref data, got); }
            }
            var headers = new Dictionary<string, string>();
            headers["X-Beam-Size"] = size.ToString();
            var content = new ByteArrayContent(data);
            content.Headers.ContentType = new MediaTypeHeaderValue("application/octet-stream");
            await agent.Api.Send(HttpMethod.Post, "/api/devices/me/files/range?id=" + Uri.EscapeDataString(Json.Str(d, "id") ?? ""), content, headers).ConfigureAwait(false);
            return null; // (answered with the piece itself)
        }

        // ---- copying to the device that asked (as Beam items, as any file from this PC; a folder as a .zip)

        static Dictionary<string, object> Copy(Agent agent, Dictionary<string, object> d, string dir)
        {
            string to = Json.Str(d, "by");
            // (1.5, Beam 1.52) PC to PC: to another PC with the server's ticket (put into a folder there)
            var dest = Json.Obj(Json.Get(d, "dest"));
            string ticket = Json.Str(dest, "ticket"), destDevice = Json.Str(dest, "device");
            if (!string.IsNullOrEmpty(ticket) && ticket.Length <= 64 && !string.IsNullOrEmpty(destDevice) && destDevice.Length <= 64) to = destDevice; else ticket = null;
            var send = new List<string>();
            var skipped = new List<object>();
            foreach (string n in Names(d))
            {
                string full;
                try { full = Child(dir, n); } catch (Refused r) { skipped.Add(Skip(n, r.Message)); continue; }
                if (File.Exists(full) || Directory.Exists(full)) send.Add(full); else skipped.Add(Skip(n, "it isn't there any more"));
            }
            if (string.IsNullOrEmpty(to) || send.Count == 0) { var none = Ok(); none["sending"] = 0; none["skipped"] = skipped.ToArray(); return none; }
            Log.Write("Files: sending " + send.Count + " to " + (Json.Str(d, "byName") ?? "a device"));
            Task.Run(async () =>
            {
                foreach (string full in send)
                {
                    string zip = null;
                    try
                    {
                        string file = full, name = Path.GetFileName(full);
                        if (Directory.Exists(full))
                        {
                            string tmp = Path.Combine(Config.Dir, "tmp");
                            Directory.CreateDirectory(tmp);
                            zip = Path.Combine(tmp, Config.Hex(Config.RandomBytes(6)) + ".zip");
                            ZipFile.CreateFromDirectory(full, zip, CompressionLevel.Fastest, true);
                            file = zip;
                            name += ".zip";
                        }
                        await Upload(agent, file, name, to, ticket, zip != null).ConfigureAwait(false);
                    }
                    catch (Exception ex) { Log.Write("Files: one couldn't be sent (" + Agent.Describe(ex) + ")"); }
                    finally { if (zip != null) try { File.Delete(zip); } catch { } }
                }
            });
            var a = Ok();
            a["sending"] = send.Count;
            a["skipped"] = skipped.ToArray();
            return a;
        }

        static object Skip(string n, string why) { var s = new Dictionary<string, object>(); s["n"] = n; s["why"] = why; return s; }

        static async Task Upload(Agent agent, string file, string name, string to, string ticket = null, bool folder = false)
        {
            using (var s = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
            {
                var content = new StreamContent(s, 1 << 20);
                content.Headers.ContentType = new MediaTypeHeaderValue("application/octet-stream");
                content.Headers.ContentLength = s.Length;
                await agent.Api.Send(HttpMethod.Put, "/api/file?name=" + Uri.EscapeDataString(name) + "&to=" + Uri.EscapeDataString(to)
                    + (ticket != null ? "&ticket=" + Uri.EscapeDataString(ticket) + (folder ? "&folder=1" : "") : ""), content).ConfigureAwait(false);
            }
        }

        // ---- writing (work PCs only: Beam sends these only to them)

        static async Task<Dictionary<string, object>> Put(Agent agent, Dictionary<string, object> d, string dir)
        {
            if (!Directory.Exists(dir)) throw new Refused("not-found", "That folder isn't there any more");
            var items = (Json.Get(d, "items") as object[] ?? new object[0]).OfType<string>().ToList();
            var unzip = new HashSet<string>((Json.Get(d, "unzip") as object[] ?? new object[0]).OfType<string>()); // (1.5) a folder from another PC
            int saved = 0;
            var skipped = new List<object>();
            foreach (string item in items)
            {
                string name = item;
                try
                {
                    var meta = Json.ParseObject(await agent.Api.Call(HttpMethod.Get, "/api/items/" + item, null, 30, CancellationToken.None).ConfigureAwait(false));
                    name = SafeName(Json.Str(meta, "name") ?? "file");
                    if (unzip.Contains(item) && name.EndsWith(".zip", StringComparison.OrdinalIgnoreCase) && name.Length > 4)
                    {
                        string folder = Unique(Path.Combine(dir, name.Substring(0, name.Length - 4)));
                        string zip = Path.Combine(dir, ".beam-put-" + item);
                        try
                        {
                            await agent.Api.Download("/api/file/" + item, zip, CancellationToken.None).ConfigureAwait(false);
                            Directory.CreateDirectory(folder);
                            ZipFile.ExtractToDirectory(zip, folder); // (nothing outside it)
                        }
                        finally { try { File.Delete(zip); } catch { } }
                        saved++;
                        continue;
                    }
                    string dest = Unique(Path.Combine(dir, name));
                    string part = dest + ".beam-part";
                    await agent.Api.Download("/api/file/" + item, part, CancellationToken.None).ConfigureAwait(false);
                    File.Move(part, dest);
                    saved++;
                }
                catch (Exception ex) { skipped.Add(Skip(name, Agent.Describe(ex))); }
            }
            Log.Write("Files: saved " + saved + " file" + (saved == 1 ? "" : "s") + " sent to this PC" + (skipped.Count > 0 ? " (" + skipped.Count + " not)" : ""));
            var a = Ok();
            a["saved"] = saved;
            a["skipped"] = skipped.ToArray();
            return a;
        }

        static string SafeName(string n)
        {
            var bad = Path.GetInvalidFileNameChars();
            string s = new string(n.Select(c => bad.Contains(c) ? '_' : c).ToArray()).Trim().TrimEnd('.');
            return s.Length == 0 ? "file" : s;
        }

        static string Unique(string path)
        {
            if (!File.Exists(path) && !Directory.Exists(path)) return path;
            string dir = Path.GetDirectoryName(path), stem = Path.GetFileNameWithoutExtension(path), ext = Path.GetExtension(path);
            for (int i = 2; ; i++)
            {
                string p = Path.Combine(dir, stem + " (" + i + ")" + ext);
                if (!File.Exists(p) && !Directory.Exists(p)) return p;
            }
        }

        static Dictionary<string, object> Make(string dir, string name, bool folder)
        {
            if (!Directory.Exists(dir)) throw new Refused("not-found", "That folder isn't there any more");
            string full = Child(dir, name ?? "");
            if (File.Exists(full) || Directory.Exists(full)) throw new Refused("error", "Something there already has that name");
            if (folder) Directory.CreateDirectory(full);
            else using (new FileStream(full, FileMode.CreateNew)) { }
            Log.Write("Files: a new " + (folder ? "folder" : "file") + " made");
            return Ok();
        }

        static Dictionary<string, object> Rename(string dir, string name, string to)
        {
            string from = Child(dir, name ?? ""), dest = Child(dir, to ?? "");
            if (Path.GetDirectoryName(dest) != Path.GetDirectoryName(from)) throw new Refused("not-allowed", "A new name only, in the same folder");
            if (!string.Equals(from, dest, StringComparison.OrdinalIgnoreCase) && (File.Exists(dest) || Directory.Exists(dest))) throw new Refused("error", "Something there already has that name");
            if (Directory.Exists(from)) Directory.Move(from, dest);
            else if (File.Exists(from)) File.Move(from, dest);
            else throw new Refused("not-found", "It isn't there any more");
            Log.Write("Files: one renamed");
            return Ok();
        }

        static Dictionary<string, object> Delete(string dir, IEnumerable<string> names)
        {
            int done = 0;
            var skipped = new List<object>();
            foreach (string n in names)
            {
                string full;
                try { full = Child(dir, n); } catch (Refused r) { skipped.Add(Skip(n, r.Message)); continue; }
                if (!File.Exists(full) && !Directory.Exists(full)) { skipped.Add(Skip(n, "it isn't there any more")); continue; }
                string why = RecycleBin.Send(full);
                if (why == null) done++; else skipped.Add(Skip(n, why));
            }
            Log.Write("Files: " + done + " put in the Recycle Bin" + (skipped.Count > 0 ? " (" + skipped.Count + " not)" : ""));
            var a = Ok();
            a["saved"] = done;
            a["skipped"] = skipped.ToArray();
            return a;
        }
    }

    // The Recycle Bin, without any window (SHFileOperation, silent, undoable).
    static class RecycleBin
    {
        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        struct SHFILEOPSTRUCT { public IntPtr hwnd; public uint wFunc; public string pFrom, pTo; public ushort fFlags; public bool fAnyOperationsAborted; public IntPtr hNameMappings; public string lpszProgressTitle; }
        [DllImport("shell32.dll", CharSet = CharSet.Unicode)] static extern int SHFileOperation(ref SHFILEOPSTRUCT op);
        const uint FO_DELETE = 3;
        const ushort FOF_SILENT = 0x4, FOF_NOCONFIRMATION = 0x10, FOF_ALLOWUNDO = 0x40, FOF_NOERRORUI = 0x400;

        public static string Send(string path)
        {
            if (Agent.TestMode) { try { if (Directory.Exists(path)) Directory.Delete(path, true); else File.Delete(path); return null; } catch (Exception ex) { return ex.Message; } } // (a test's scratch files: never into a real Recycle Bin)
            var op = new SHFILEOPSTRUCT { wFunc = FO_DELETE, pFrom = path + "\0\0", fFlags = FOF_SILENT | FOF_NOCONFIRMATION | FOF_ALLOWUNDO | FOF_NOERRORUI };
            int r = SHFileOperation(ref op);
            return r == 0 && !op.fAnyOperationsAborted ? null : "Windows didn't move it (" + r + ")";
        }
    }
}
