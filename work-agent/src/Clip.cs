// The clipboard of the session the screen helper is in (the agent 1.4, Beam 1.50, #8 "the clipboard in its viewer"):
// text only, both ways. Windows' clipboard needs a window of its own to be written (OpenClipboard(NULL) then
// SetClipboardData fails), and a thread with a window can't move to another desktop, which the helper's main thread
// does (the sign-in screen, a UAC prompt): so a thread of its own with a message-only window on the session's default
// desktop (the clipboard belongs to the window station, all its desktops). Test mode: a stand-in in memory (a test
// never touches this PC's real clipboard).
using System;
using System.Collections.Concurrent;
using System.Runtime.InteropServices;
using System.Threading;

namespace BeamWork
{
    sealed class Clip : IDisposable
    {
        public const int MaxChars = 1 << 20;
        readonly bool real;
        readonly BlockingCollection<Action> work = new BlockingCollection<Action>();
        readonly Thread thread;
        IntPtr hwnd;
        uint ours; // the sequence number after our own write (not news to send back)
        string fake; uint fakeSeq;

        public Clip(bool real)
        {
            this.real = real;
            if (!real) return;
            thread = new Thread(Loop) { IsBackground = true, Name = "clipboard" };
            thread.SetApartmentState(ApartmentState.STA);
            thread.Start();
        }

        void Loop()
        {
            try { hwnd = CreateWindowExW(0, "STATIC", "BeamWork clipboard", 0, 0, 0, 0, 0, new IntPtr(-3), IntPtr.Zero, IntPtr.Zero, IntPtr.Zero); } catch { }
            foreach (var a in work.GetConsumingEnumerable()) { try { a(); } catch { } }
            if (hwnd != IntPtr.Zero) DestroyWindow(hwnd);
        }

        T On<T>(Func<T> f, T fallback)
        {
            if (!real) return f();
            var done = new ManualResetEventSlim();
            T result = fallback;
            try { work.Add(() => { try { result = f(); } finally { done.Set(); } }); } catch { return fallback; }
            done.Wait(3000);
            return result;
        }

        // Changed since we last looked (and not by us)?
        public uint Sequence { get { return real ? GetClipboardSequenceNumber() : fakeSeq; } }
        public bool Ours(uint seq) { return seq == ours; }

        public string Get()
        {
            if (!real) return fake;
            return On(() =>
            {
                if (!Open()) return null;
                try
                {
                    IntPtr h = GetClipboardData(13); // CF_UNICODETEXT
                    if (h == IntPtr.Zero) return null;
                    IntPtr p = GlobalLock(h);
                    if (p == IntPtr.Zero) return null;
                    try
                    {
                        long bytes = (long)GlobalSize(h);
                        int max = (int)Math.Min(bytes / 2, MaxChars);
                        string s = Marshal.PtrToStringUni(p, max);
                        int nul = s.IndexOf('\0');
                        return nul >= 0 ? s.Substring(0, nul) : s;
                    }
                    finally { GlobalUnlock(h); }
                }
                finally { CloseClipboard(); }
            }, null);
        }

        public bool Set(string text)
        {
            if (text == null) return false;
            if (text.Length > MaxChars) text = text.Substring(0, MaxChars);
            if (!real) { fake = text; fakeSeq++; ours = 0; return true; } // (test mode: the stand-in's change is news, so it comes back)
            return On(() =>
            {
                if (!Open()) return false;
                try
                {
                    EmptyClipboard();
                    int bytes = (text.Length + 1) * 2;
                    IntPtr h = GlobalAlloc(0x0002, (UIntPtr)bytes); // GMEM_MOVEABLE
                    if (h == IntPtr.Zero) return false;
                    IntPtr p = GlobalLock(h);
                    if (p == IntPtr.Zero) { GlobalFree(h); return false; }
                    try
                    {
                        Marshal.Copy(text.ToCharArray(), 0, p, text.Length);
                        Marshal.WriteInt16(p, text.Length * 2, 0);
                    }
                    finally { GlobalUnlock(h); }
                    if (SetClipboardData(13, h) == IntPtr.Zero) { GlobalFree(h); return false; }
                    return true;
                }
                finally
                {
                    CloseClipboard();
                    ours = GetClipboardSequenceNumber();
                }
            }, false);
        }

        // Someone else may have it open a moment: a few tries.
        bool Open()
        {
            for (int i = 0; i < 10; i++) { if (OpenClipboard(hwnd)) return true; Thread.Sleep(20); }
            return false;
        }

        public void Dispose() { if (real) work.CompleteAdding(); }

        [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern IntPtr CreateWindowExW(int exStyle, string cls, string name, int style, int x, int y, int w, int h, IntPtr parent, IntPtr menu, IntPtr inst, IntPtr param);
        [DllImport("user32.dll")] static extern bool DestroyWindow(IntPtr hwnd);
        [DllImport("user32.dll", SetLastError = true)] static extern bool OpenClipboard(IntPtr owner);
        [DllImport("user32.dll")] static extern bool CloseClipboard();
        [DllImport("user32.dll")] static extern bool EmptyClipboard();
        [DllImport("user32.dll")] static extern IntPtr GetClipboardData(uint format);
        [DllImport("user32.dll")] static extern IntPtr SetClipboardData(uint format, IntPtr mem);
        [DllImport("user32.dll")] static extern uint GetClipboardSequenceNumber();
        [DllImport("kernel32.dll")] static extern IntPtr GlobalAlloc(uint flags, UIntPtr bytes);
        [DllImport("kernel32.dll")] static extern IntPtr GlobalFree(IntPtr mem);
        [DllImport("kernel32.dll")] static extern IntPtr GlobalLock(IntPtr mem);
        [DllImport("kernel32.dll")] static extern bool GlobalUnlock(IntPtr mem);
        [DllImport("kernel32.dll")] static extern UIntPtr GlobalSize(IntPtr mem);
    }
}
