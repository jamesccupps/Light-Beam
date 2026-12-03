// The screen helper (`BeamWork.exe helper <pipe>`): an RFB 3.8 server (what noVNC speaks) over the agent's named pipe,
// for one viewing session. It follows the desktop that has the input (the sign-in or lock screen, a UAC prompt, someone's
// desktop: as SYSTEM in the session at the screen it may), captures the whole virtual screen with GDI (the pointer drawn
// in), sends what changed as Tight JPEG rectangles (Raw to a client without Tight), and plays the viewer's mouse and keys
// with SendInput; Ctrl+Alt+Del is Windows' own SendSAS. Test mode (BEAMWORK_TEST=1): no input at all.
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.IO.Pipes;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

namespace BeamWork
{
    sealed class Rfb
    {
        const int Tile = 64, Quality = 70, FrameMs = 66;
        readonly Stream io;
        readonly bool input;
        readonly Queue<byte[]> inbox = new Queue<byte[]>();
        readonly AutoResetEvent wake = new AutoResetEvent(false);
        volatile bool closed;
        bool tight, desktopSize, wantUpdate, wantFull = true;
        int bpp = 32, rShift = 16, gShift = 8, bShift = 0; bool bigEndian;
        int x0, y0, width, height;
        int[] last;
        int buttons;
        bool ctrl, alt;
        IntPtr desktop = IntPtr.Zero;
        string desktopName = "";
        readonly ImageCodecInfo jpeg = ImageCodecInfo.GetImageEncoders().First(c => c.FormatID == ImageFormat.Jpeg.Guid);

        Rfb(Stream io, bool input) { this.io = io; this.input = input; }

        public static int RunHelper(string pipe)
        {
            NativeScreen.DpiAware();
            try
            {
                using (var p = new NamedPipeClientStream(".", pipe, PipeDirection.InOut, PipeOptions.Asynchronous))
                {
                    p.Connect(10000);
                    new Rfb(p, !Agent.TestMode).Serve();
                }
                return 0;
            }
            catch (Exception ex) { Log.Write("Screen helper: " + ex.GetType().Name + ": " + ex.Message + " " + ex.StackTrace); return 1; }
        }

        void Serve()
        {
            FollowInputDesktop();
            Measure();
            Handshake();
            var reader = new Thread(Read) { IsBackground = true };
            reader.Start();
            while (!closed)
            {
                wake.WaitOne(FrameMs);
                byte[][] msgs;
                lock (inbox) { msgs = inbox.ToArray(); inbox.Clear(); }
                foreach (var m in msgs) Handle(m);
                if (wantUpdate) SendUpdate();
            }
        }

        // ---- the connection

        void Handshake()
        {
            Write(Encoding.ASCII.GetBytes("RFB 003.008\n"));
            ReadExactly(12);
            Write(new byte[] { 1, 1 }); // one security type: None (Beam's relay and sign-in are the security)
            ReadExactly(1);
            Write(new byte[] { 0, 0, 0, 0 });
            ReadExactly(1); // ClientInit
            var name = Encoding.UTF8.GetBytes(Environment.MachineName);
            var init = new MemoryStream();
            U16(init, width); U16(init, height);
            init.Write(new byte[] { 32, 24, 0, 1, 0, 255, 0, 255, 0, 255, 16, 8, 0, 0, 0, 0 }, 0, 16);
            U32(init, name.Length); init.Write(name, 0, name.Length);
            Write(init.ToArray());
        }

        // The client's messages, whole, for the main thread.
        void Read()
        {
            try
            {
                for (;;)
                {
                    int type = io.ReadByte();
                    if (type < 0) break;
                    byte[] m;
                    switch (type)
                    {
                        case 0: m = Join(type, ReadExactly(19)); break; // SetPixelFormat
                        case 2: { var h = ReadExactly(3); int n = (h[1] << 8) | h[2]; m = Join(type, h.Concat(ReadExactly(4 * n)).ToArray()); break; }
                        case 3: m = Join(type, ReadExactly(9)); break; // FramebufferUpdateRequest
                        case 4: m = Join(type, ReadExactly(7)); break; // KeyEvent
                        case 5: m = Join(type, ReadExactly(5)); break; // PointerEvent
                        case 6: { var h = ReadExactly(7); int n = (h[3] << 24) | (h[4] << 16) | (h[5] << 8) | h[6]; if (n < 0 || n > (1 << 20)) return; ReadExactly(n); continue; } // ClientCutText (not used yet)
                        default: return; // an unknown message: the stream can't be read on
                    }
                    lock (inbox) inbox.Enqueue(m);
                    wake.Set();
                }
            }
            catch { }
            finally { closed = true; wake.Set(); }
        }

        void Handle(byte[] m)
        {
            switch (m[0])
            {
                case 0:
                    bpp = m[4]; bigEndian = m[6] != 0; rShift = m[14]; gShift = m[15]; bShift = m[16];
                    wantFull = true;
                    break;
                case 2:
                    int n = (m[2] << 8) | m[3];
                    tight = false; desktopSize = false;
                    for (int i = 0; i < n; i++)
                    {
                        int e = (m[4 + i * 4] << 24) | (m[5 + i * 4] << 16) | (m[6 + i * 4] << 8) | m[7 + i * 4];
                        if (e == 7) tight = true;
                        if (e == -223) desktopSize = true;
                    }
                    break;
                case 3:
                    wantUpdate = true;
                    if (m[1] == 0) wantFull = true;
                    break;
                case 4:
                    if (input) Key(m[1] != 0, (uint)((m[4] << 24) | (m[5] << 16) | (m[6] << 8) | m[7]));
                    break;
                case 5:
                    if (input) Pointer(m[1], (m[2] << 8) | m[3], (m[4] << 8) | m[5]);
                    break;
            }
        }

        // ---- the picture

        void Measure()
        {
            x0 = NativeScreen.GetSystemMetrics(76); y0 = NativeScreen.GetSystemMetrics(77);
            width = Math.Max(1, NativeScreen.GetSystemMetrics(78)); height = Math.Max(1, NativeScreen.GetSystemMetrics(79));
        }

        void SendUpdate()
        {
            FollowInputDesktop();
            int ow = width, oh = height;
            Measure();
            bool resized = ow != width || oh != height;
            if (resized) { last = null; wantFull = true; }
            int[] px;
            using (var bmp = Capture())
            {
                px = Pixels(bmp);
                var rects = new List<Rectangle>();
                if (wantFull || last == null || last.Length != px.Length) rects.Add(new Rectangle(0, 0, width, height));
                else rects = Changed(px, last);
                if (rects.Count == 0 && !resized) return; // (nothing new: the request waits for a change)
                var outp = new MemoryStream();
                outp.WriteByte(0); outp.WriteByte(0);
                U16(outp, rects.Count + (resized && desktopSize ? 1 : 0));
                if (resized && desktopSize) { U16(outp, 0); U16(outp, 0); U16(outp, width); U16(outp, height); S32(outp, -223); }
                foreach (var r in rects) Rect(outp, bmp, px, r);
                Write(outp.ToArray());
            }
            last = px;
            wantFull = false;
            wantUpdate = false;
        }

        Bitmap Capture()
        {
            var bmp = new Bitmap(width, height, PixelFormat.Format32bppRgb);
            using (var g = Graphics.FromImage(bmp))
            {
                IntPtr dst = g.GetHdc(), src = NativeScreen.GetDC(IntPtr.Zero);
                try { NativeScreen.BitBlt(dst, 0, 0, width, height, src, x0, y0, 0x00CC0020 | 0x40000000); } // SRCCOPY | CAPTUREBLT
                finally { NativeScreen.ReleaseDC(IntPtr.Zero, src); g.ReleaseHdc(dst); }
                NativeScreen.DrawPointer(g, x0, y0);
            }
            return bmp;
        }

        static int[] Pixels(Bitmap bmp)
        {
            var data = bmp.LockBits(new Rectangle(0, 0, bmp.Width, bmp.Height), ImageLockMode.ReadOnly, PixelFormat.Format32bppRgb);
            try
            {
                var px = new int[bmp.Width * bmp.Height];
                if (data.Stride == bmp.Width * 4) Marshal.Copy(data.Scan0, px, 0, px.Length);
                else for (int y = 0; y < bmp.Height; y++) Marshal.Copy(data.Scan0 + y * data.Stride, px, y * bmp.Width, bmp.Width);
                return px;
            }
            finally { bmp.UnlockBits(data); }
        }

        // The tiles that changed, those side by side in a row joined into one rectangle.
        List<Rectangle> Changed(int[] now, int[] before)
        {
            var list = new List<Rectangle>();
            for (int ty = 0; ty < height; ty += Tile)
            {
                int th = Math.Min(Tile, height - ty), run = -1;
                for (int tx = 0; tx < width; tx += Tile)
                {
                    int tw = Math.Min(Tile, width - tx);
                    bool diff = false;
                    for (int y = ty; y < ty + th && !diff; y++)
                    {
                        int o = y * width + tx;
                        for (int i = 0; i < tw; i++) if (now[o + i] != before[o + i]) { diff = true; break; }
                    }
                    if (diff && run < 0) run = tx;
                    if (!diff && run >= 0) { list.Add(new Rectangle(run, ty, tx - run, th)); run = -1; }
                }
                if (run >= 0) list.Add(new Rectangle(run, ty, width - run, th));
            }
            return list;
        }

        void Rect(Stream o, Bitmap bmp, int[] px, Rectangle r)
        {
            U16(o, r.X); U16(o, r.Y); U16(o, r.Width); U16(o, r.Height);
            if (tight && bpp == 32)
            {
                S32(o, 7);
                byte[] data;
                using (var part = bmp.Clone(r, PixelFormat.Format24bppRgb))
                using (var ms = new MemoryStream())
                {
                    var ps = new EncoderParameters(1);
                    ps.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, (long)Quality);
                    part.Save(ms, jpeg, ps);
                    data = ms.ToArray();
                }
                o.WriteByte(0x90); // JPEG
                int len = data.Length;
                o.WriteByte((byte)((len & 0x7F) | (len > 0x7F ? 0x80 : 0)));
                if (len > 0x7F) { o.WriteByte((byte)(((len >> 7) & 0x7F) | (len > 0x3FFF ? 0x80 : 0))); if (len > 0x3FFF) o.WriteByte((byte)((len >> 14) & 0xFF)); }
                o.Write(data, 0, data.Length);
                return;
            }
            S32(o, 0); // Raw, in the client's 32-bit format
            var row = new byte[r.Width * 4];
            for (int y = r.Y; y < r.Bottom; y++)
            {
                for (int x = 0; x < r.Width; x++)
                {
                    int c = px[y * width + r.X + x];
                    uint v = (uint)((((c >> 16) & 255) << rShift) | (((c >> 8) & 255) << gShift) | ((c & 255) << bShift));
                    int i = x * 4;
                    if (bigEndian) { row[i] = (byte)(v >> 24); row[i + 1] = (byte)(v >> 16); row[i + 2] = (byte)(v >> 8); row[i + 3] = (byte)v; }
                    else { row[i] = (byte)v; row[i + 1] = (byte)(v >> 8); row[i + 2] = (byte)(v >> 16); row[i + 3] = (byte)(v >> 24); }
                }
                o.Write(row, 0, row.Length);
            }
        }

        // ---- the input desktop: Winlogon (sign-in, lock), a UAC prompt's, or Default

        void FollowInputDesktop()
        {
            IntPtr d = NativeScreen.OpenInputDesktop(0, false, 0x10000000);
            if (d == IntPtr.Zero) return;
            string name = NativeScreen.DesktopName(d);
            if (name == desktopName || !NativeScreen.SetThreadDesktop(d)) { NativeScreen.CloseDesktop(d); return; }
            if (desktop != IntPtr.Zero) NativeScreen.CloseDesktop(desktop);
            desktop = d;
            desktopName = name;
            wantFull = true;
        }

        // ---- input

        void Pointer(int mask, int x, int y)
        {
            FollowInputDesktop();
            int vx = NativeScreen.GetSystemMetrics(78), vy = NativeScreen.GetSystemMetrics(79);
            int ax = (int)((x + 0.5) * 65535.0 / Math.Max(1, vx - 1)), ay = (int)((y + 0.5) * 65535.0 / Math.Max(1, vy - 1));
            var list = new List<NativeScreen.INPUT> { NativeScreen.Mouse(ax, ay, 0x0001 | 0x8000 | 0x4000, 0) }; // MOVE | ABSOLUTE | VIRTUALDESK
            int[] bits = { 1, 2, 4 };
            int[] down = { 0x0002, 0x0020, 0x0008 }, up = { 0x0004, 0x0040, 0x0010 };
            for (int i = 0; i < 3; i++)
            {
                bool was = (buttons & bits[i]) != 0, now = (mask & bits[i]) != 0;
                if (was != now) list.Add(NativeScreen.Mouse(ax, ay, (now ? down[i] : up[i]) | 0x8000 | 0x4000, 0));
            }
            if ((mask & 8) != 0 && (buttons & 8) == 0) list.Add(NativeScreen.Mouse(ax, ay, 0x0800, 120));
            if ((mask & 16) != 0 && (buttons & 16) == 0) list.Add(NativeScreen.Mouse(ax, ay, 0x0800, -120));
            buttons = mask;
            NativeScreen.Send(list.ToArray());
        }

        void Key(bool down, uint sym)
        {
            FollowInputDesktop();
            if (sym == 0xFFE3 || sym == 0xFFE4) ctrl = down;
            if (sym == 0xFFE9 || sym == 0xFFEA || sym == 0xFE03) alt = down;
            if (down && ctrl && alt && (sym == 0xFFFF || sym == 0xFF9F)) { NativeScreen.SecureAttention(); return; } // Ctrl+Alt+Del
            ushort vk = KeyMap.Vk(sym);
            if (vk != 0) { NativeScreen.Send(new[] { NativeScreen.Keyboard(vk, 0, down ? 0u : 2u, KeyMap.Extended(sym)) }); return; }
            int ch = sym >= 0x01000000 ? (int)(sym - 0x01000000) : sym <= 0xFF ? (int)sym : -1;
            if (ch > 0 && ch <= 0xFFFF) NativeScreen.Send(new[] { NativeScreen.Keyboard(0, (ushort)ch, 4u | (down ? 0u : 2u), false) }); // KEYEVENTF_UNICODE
        }

        // ---- bytes

        byte[] ReadExactly(int n)
        {
            var b = new byte[n];
            int got = 0;
            while (got < n) { int r = io.Read(b, got, n - got); if (r <= 0) throw new EndOfStreamException(); got += r; }
            return b;
        }

        void Write(byte[] b)
        {
            try { io.Write(b, 0, b.Length); io.Flush(); }
            catch { closed = true; }
        }

        static byte[] Join(int type, byte[] rest) { var b = new byte[rest.Length + 1]; b[0] = (byte)type; Buffer.BlockCopy(rest, 0, b, 1, rest.Length); return b; }
        static void U16(Stream s, int v) { s.WriteByte((byte)(v >> 8)); s.WriteByte((byte)v); }
        static void U32(Stream s, int v) { s.WriteByte((byte)(v >> 24)); s.WriteByte((byte)(v >> 16)); s.WriteByte((byte)(v >> 8)); s.WriteByte((byte)v); }
        static void S32(Stream s, int v) { U32(s, v); }
    }

    // X11 keysyms (what VNC viewers send) → Windows virtual keys, for the keys that aren't characters. Characters a
    // layout has go through VkKeyScan; the rest as Unicode.
    static class KeyMap
    {
        static readonly Dictionary<uint, ushort> Keys = new Dictionary<uint, ushort>
        {
            { 0xFF08, 0x08 }, { 0xFF09, 0x09 }, { 0xFF0D, 0x0D }, { 0xFF1B, 0x1B }, { 0xFFFF, 0x2E }, { 0xFF50, 0x24 }, { 0xFF51, 0x25 },
            { 0xFF52, 0x26 }, { 0xFF53, 0x27 }, { 0xFF54, 0x28 }, { 0xFF55, 0x21 }, { 0xFF56, 0x22 }, { 0xFF57, 0x23 }, { 0xFF63, 0x2D },
            { 0xFFE1, 0xA0 }, { 0xFFE2, 0xA1 }, { 0xFFE3, 0xA2 }, { 0xFFE4, 0xA3 }, { 0xFFE9, 0xA4 }, { 0xFFEA, 0xA5 }, { 0xFE03, 0xA5 },
            { 0xFFEB, 0x5B }, { 0xFFEC, 0x5C }, { 0xFFE5, 0x14 }, { 0xFF67, 0x5D }, { 0xFF61, 0x2C }, { 0xFF13, 0x13 }, { 0xFF14, 0x91 },
            { 0xFF7F, 0x90 }, { 0xFF8D, 0x0D }, { 0xFFAA, 0x6A }, { 0xFFAB, 0x6B }, { 0xFFAD, 0x6D }, { 0xFFAE, 0x6E }, { 0xFFAF, 0x6F },
            { 0xFF9F, 0x2E }, { 0xFF95, 0x24 }, { 0xFF96, 0x25 }, { 0xFF97, 0x26 }, { 0xFF98, 0x27 }, { 0xFF99, 0x28 }, { 0xFF9A, 0x21 },
            { 0xFF9B, 0x22 }, { 0xFF9C, 0x23 }, { 0xFF9E, 0x2D }, { 0x0020, 0x20 },
        };

        public static ushort Vk(uint sym)
        {
            ushort vk;
            if (Keys.TryGetValue(sym, out vk)) return vk;
            if (sym >= 0xFFBE && sym <= 0xFFC9) return (ushort)(0x70 + sym - 0xFFBE); // F1-F12
            if (sym >= 0xFFB0 && sym <= 0xFFB9) return (ushort)(0x60 + sym - 0xFFB0); // keypad 0-9
            if (sym > 0x20 && sym < 0x7F)
            {
                short s = NativeScreen.VkKeyScan((char)sym);
                if (s != -1) return (ushort)(s & 0xFF);
            }
            return 0;
        }

        public static bool Extended(uint sym)
        {
            return (sym >= 0xFF50 && sym <= 0xFF57) || sym == 0xFF63 || sym == 0xFFFF || sym == 0xFFE4 || sym == 0xFFEA || sym == 0xFE03 || sym == 0xFFEB || sym == 0xFFEC || sym == 0xFF67 || sym == 0xFF8D || sym == 0xFFAF;
        }
    }

    static class NativeScreen
    {
        [DllImport("user32.dll")] public static extern int GetSystemMetrics(int i);
        [DllImport("user32.dll")] public static extern IntPtr GetDC(IntPtr w);
        [DllImport("user32.dll")] public static extern int ReleaseDC(IntPtr w, IntPtr dc);
        [DllImport("gdi32.dll")] public static extern bool BitBlt(IntPtr dst, int x, int y, int w, int h, IntPtr src, int sx, int sy, int rop);
        [DllImport("user32.dll", SetLastError = true)] public static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
        [DllImport("user32.dll", SetLastError = true)] public static extern bool SetThreadDesktop(IntPtr d);
        [DllImport("user32.dll", SetLastError = true)] public static extern bool CloseDesktop(IntPtr d);
        [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool GetUserObjectInformation(IntPtr h, int index, StringBuilder info, int length, out int needed);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern short VkKeyScan(char c);
        [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
        [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr v);
        [DllImport("sas.dll")] static extern void SendSAS(bool asUser);

        [StructLayout(LayoutKind.Sequential)] struct POINT { public int X, Y; }
        [StructLayout(LayoutKind.Sequential)] struct CURSORINFO { public int cbSize, flags; public IntPtr hCursor; public POINT pt; }
        [StructLayout(LayoutKind.Sequential)] struct ICONINFO { public bool fIcon; public int xHotspot, yHotspot; public IntPtr hbmMask, hbmColor; }
        [DllImport("user32.dll")] static extern bool GetCursorInfo(ref CURSORINFO ci);
        [DllImport("user32.dll")] static extern bool GetIconInfo(IntPtr icon, out ICONINFO info);
        [DllImport("user32.dll")] static extern bool DrawIconEx(IntPtr dc, int x, int y, IntPtr icon, int w, int h, int step, IntPtr brush, int flags);
        [DllImport("gdi32.dll")] static extern bool DeleteObject(IntPtr o);

        [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx, dy, mouseData, dwFlags, time; public IntPtr extra; }
        [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort wVk, wScan; public uint dwFlags, time; public IntPtr extra; }
        [StructLayout(LayoutKind.Explicit)] public struct INPUTUNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
        [StructLayout(LayoutKind.Sequential)] public struct INPUT { public int type; public INPUTUNION u; } // (the union lands at 8 on 64-bit, 4 on 32-bit)
        [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint n, INPUT[] inputs, int size);

        public static void DpiAware()
        {
            try { if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return; } catch { }
            try { SetProcessDPIAware(); } catch { }
        }

        public static string DesktopName(IntPtr d)
        {
            var sb = new StringBuilder(256);
            int needed;
            return GetUserObjectInformation(d, 2, sb, sb.Capacity * 2, out needed) ? sb.ToString() : "";
        }

        public static void DrawPointer(Graphics g, int x0, int y0)
        {
            var ci = new CURSORINFO { cbSize = Marshal.SizeOf(typeof(CURSORINFO)) };
            if (!GetCursorInfo(ref ci) || (ci.flags & 1) == 0) return;
            ICONINFO ii;
            int hx = 0, hy = 0;
            if (GetIconInfo(ci.hCursor, out ii))
            {
                hx = ii.xHotspot; hy = ii.yHotspot;
                if (ii.hbmMask != IntPtr.Zero) DeleteObject(ii.hbmMask);
                if (ii.hbmColor != IntPtr.Zero) DeleteObject(ii.hbmColor);
            }
            IntPtr dc = g.GetHdc();
            try { DrawIconEx(dc, ci.pt.X - x0 - hx, ci.pt.Y - y0 - hy, ci.hCursor, 0, 0, 0, IntPtr.Zero, 3); }
            finally { g.ReleaseHdc(dc); }
        }

        public static INPUT Mouse(int x, int y, int flags, int data)
        {
            var i = new INPUT { type = 0 };
            i.u.mi = new MOUSEINPUT { dx = x, dy = y, dwFlags = flags, mouseData = data };
            return i;
        }

        public static INPUT Keyboard(ushort vk, ushort scan, uint flags, bool extended)
        {
            var i = new INPUT { type = 1 };
            i.u.ki = new KEYBDINPUT { wVk = vk, wScan = scan, dwFlags = flags | (extended ? 1u : 0u) };
            return i;
        }

        public static void Send(INPUT[] list) { SendInput((uint)list.Length, list, Marshal.SizeOf(typeof(INPUT))); }

        public static void SecureAttention()
        {
            try { SendSAS(false); Log.Write("Screen: Ctrl+Alt+Del"); }
            catch (Exception ex) { Log.Error("SendSAS", ex); }
        }
    }
}
