// (Windows app 1.40, Beam 1.52) A Word, Excel or PowerPoint file as a PDF for a preview (the user, 2026-12-04: "previews
// need to be better"), made by Office itself when it's on this PC: opened read-only, its alerts and macros off, never
// asking for a password (a made-up one is given, so a protected file just isn't shown), saved as a PDF in a folder of its
// own under %TEMP%, closed, and Office quit. Only when that Office app isn't open already: PowerPoint would hand back the
// one on the screen (and quitting it would close the user's work), and someone may be using the others. One at a time,
// 35 s at most (the server waits 45 for a preview): then the Office processes this started are ended. No Office, or it
// failed: null (the preview is then Windows' own picture of the file). A test instance never starts Office.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Threading;

namespace Beam
{
    static class OfficePdf
    {
        static readonly object gate = new object();
        const string NoPassword = "-beam-no-password-";
        static readonly string[] Word = { ".doc", ".docx", ".docm", ".dot", ".dotx", ".rtf", ".odt" };
        static readonly string[] Excel = { ".xls", ".xlsx", ".xlsm", ".xlsb", ".ods" };
        static readonly string[] PowerPoint = { ".ppt", ".pptx", ".pptm", ".pps", ".ppsx", ".odp" };

        public static bool Handles(string ext) { return Word.Contains(ext) || Excel.Contains(ext) || PowerPoint.Contains(ext); }

        public static byte[] Make(string file, string ext, int maxBytes)
        {
            string prog = Word.Contains(ext) ? "Word.Application" : Excel.Contains(ext) ? "Excel.Application" : PowerPoint.Contains(ext) ? "PowerPoint.Application" : null;
            string exe = prog == "Word.Application" ? "WINWORD" : prog == "Excel.Application" ? "EXCEL" : "POWERPNT";
            if (prog == null) return null;
            Type t = Type.GetTypeFromProgID(prog);
            if (t == null) return null;
            if (!Monitor.TryEnter(gate, 0)) return null;
            string dir = null;
            try
            {
                if (Process.GetProcessesByName(exe).Length > 0) { Log.Write("Preview: " + exe + " is open on this PC, so its file is shown as Windows' picture of it"); return null; }
                dir = Path.Combine(Path.GetTempPath(), "beam-office-" + Guid.NewGuid().ToString("N"));
                Directory.CreateDirectory(dir);
                string pdf = Path.Combine(dir, "preview.pdf");
                Exception err = null;
                var ours = new List<int>(); // (the Office process this started: found right after it starts, when none was open)
                var th = new Thread(() => { try { Convert(t, prog, exe, file, pdf, ours); } catch (Exception ex) { err = ex; } });
                th.SetApartmentState(ApartmentState.STA);
                th.IsBackground = true;
                th.Start();
                bool finished = th.Join(TimeSpan.FromSeconds(35));
                if (!finished) Log.Write("Preview: " + exe + " took too long to make a PDF: ended");
                else if (err != null) Log.Write("Preview: Office couldn't make a PDF (" + (err.GetBaseException().Message ?? "").Trim() + ")");
                // Only the process this started is ended (one the user opened meanwhile never is)
                if (finished) for (int i = 0; i < 20 && Alive(ours); i++) Thread.Sleep(250);
                End(ours);
                if (!finished || err != null || !File.Exists(pdf)) return null;
                var info = new FileInfo(pdf);
                if (info.Length == 0 || info.Length > maxBytes) { Log.Write("Preview: Office's PDF was " + Fmt.Size(info.Length) + ": too big to send"); return null; }
                return File.ReadAllBytes(pdf);
            }
            catch (Exception ex) { Log.Error("Preview (Office)", ex); return null; }
            finally
            {
                if (dir != null) try { Directory.Delete(dir, true); } catch { }
                Monitor.Exit(gate);
            }
        }

        static bool Alive(List<int> ids)
        {
            lock (ids) foreach (int id in ids) { try { using (var p = Process.GetProcessById(id)) if (!p.HasExited) return true; } catch { } }
            return false;
        }

        static void End(List<int> ids)
        {
            lock (ids) foreach (int id in ids) { try { using (var p = Process.GetProcessById(id)) if (!p.HasExited) p.Kill(); } catch { } }
        }

        static object Get(object o, string name) { return o.GetType().InvokeMember(name, BindingFlags.GetProperty, null, o, null); }
        static void Set(object o, string name, object v) { o.GetType().InvokeMember(name, BindingFlags.SetProperty, null, o, new[] { v }); }
        static void TrySet(object o, string name, object v) { try { Set(o, name, v); } catch { } }
        static object Call(object o, string name, params object[] args) { return o.GetType().InvokeMember(name, BindingFlags.InvokeMethod, null, o, args); }
        static void Release(object o) { if (o != null && Marshal.IsComObject(o)) try { Marshal.FinalReleaseComObject(o); } catch { } }

        static void Convert(Type t, string prog, string exe, string file, string pdf, List<int> ours)
        {
            object app = Activator.CreateInstance(t), list = null, doc = null;
            lock (ours) foreach (var p in Process.GetProcessesByName(exe)) { ours.Add(p.Id); p.Dispose(); }
            object missing = Type.Missing;
            try
            {
                TrySet(app, "AutomationSecurity", 3); // msoAutomationSecurityForceDisable: no macros
                if (prog == "Word.Application")
                {
                    TrySet(app, "Visible", false);
                    TrySet(app, "DisplayAlerts", 0); // wdAlertsNone
                    list = Get(app, "Documents");
                    // Open(FileName, ConfirmConversions, ReadOnly, AddToRecentFiles, PasswordDocument, PasswordTemplate, Revert,
                    // WritePasswordDocument, WritePasswordTemplate, Format, Encoding, Visible, OpenAndRepair, DocumentDirection, NoEncodingDialog)
                    doc = Call(list, "Open", file, false, true, false, NoPassword, NoPassword, false, NoPassword, NoPassword, missing, missing, false, false, missing, true);
                    Call(doc, "ExportAsFixedFormat", pdf, 17); // wdExportFormatPDF
                    Call(doc, "Close", 0); // wdDoNotSaveChanges
                }
                else if (prog == "Excel.Application")
                {
                    TrySet(app, "Visible", false);
                    TrySet(app, "DisplayAlerts", false);
                    TrySet(app, "AskToUpdateLinks", false);
                    list = Get(app, "Workbooks");
                    // Open(FileName, UpdateLinks, ReadOnly, Format, Password, WriteResPassword, IgnoreReadOnlyRecommended, Origin,
                    // Delimiter, Editable, Notify, Converter, AddToMru)
                    doc = Call(list, "Open", file, 0, true, missing, NoPassword, NoPassword, true, missing, missing, false, false, missing, false);
                    Call(doc, "ExportAsFixedFormat", 0, pdf); // xlTypePDF
                    Call(doc, "Close", false);
                }
                else
                {
                    TrySet(app, "DisplayAlerts", 1); // ppAlertsNone
                    list = Get(app, "Presentations");
                    // Open(FileName, ReadOnly, Untitled, WithWindow): msoTrue = -1, msoFalse = 0
                    doc = Call(list, "Open", file, -1, 0, 0);
                    Call(doc, "SaveAs", pdf, 32); // ppSaveAsPDF
                    Call(doc, "Close");
                }
            }
            finally
            {
                Release(doc);
                Release(list);
                try { if (prog == "Word.Application") Call(app, "Quit", 0); else Call(app, "Quit"); } catch { }
                Release(app);
            }
        }
    }
}
