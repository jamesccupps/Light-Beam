// The screen helper (`BeamWork.exe helper <pipe>`): an RFB 3.8 server (what noVNC speaks) over the agent's named pipe,
// for one viewing session. It follows the desktop that has the input (the sign-in or lock screen, a UAC prompt, someone's
// desktop: as SYSTEM in the session at the screen it may), captures the whole virtual screen with GDI, sends what changed
// as Tight JPEG rectangles (Raw to a client without Tight), and plays the viewer's mouse and keys with SendInput;
// Ctrl+Alt+Del is Windows' own SendSAS. Test mode (BEAMWORK_TEST=1): no input at all.
// Less lag (agent 1.2, Beam 1.48; "way more laggy than chrome remote"): the pointer's shape goes to the viewer, which
// draws it where its own mouse is at once (Cursor pseudo-encoding; drawn into the picture only when someone at the PC
// moves it); frames go as they come (Continuous Updates) with at most two unanswered (Fences), not one per round trip
// through home; a big change (a scroll, a dragged window) goes softer, then sharp after a second still; the viewer's
// Sharp / Fast sets the JPEG quality.
// (agent 1.4, Beam 1.50) The clipboard both ways (Extended Clipboard: UTF-8 text; plain cut text for other viewers).
// A faster picture: the screen through the graphics card (Dxgi.cs: only when something changed; GDI where it can't, as
// at the sign-in screen or in a Remote Desktop session), buffers kept, and a big change or a whole screen as H.264
// (H264.cs) to a viewer that decodes it, then sharp JPEG once still.
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.IO.Compression;
using System.IO.Pipes;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

namespace BeamWork
{
    sealed class Rfb
    {
        const int Tile = 64, FrameMs = 40, IdleFrameMs = 100, SharpAfterMs = 1000;
        const uint MaxInFlight = 2;
        // The viewer's quality levels 0-9 (noVNC's Fast is 5, Sharp 9) as JPEG quality.
        static readonly int[] QualityOf = { 20, 30, 40, 50, 55, 65, 72, 80, 85, 90 };
        readonly Stream io;
        readonly bool input;
        readonly Queue<byte[]> inbox = new Queue<byte[]>();
        readonly AutoResetEvent wake = new AutoResetEvent(false);
        volatile bool closed;
        bool tight, desktopSize, cursorEnc, continuousEnc, fenceEnc, announced, continuous, wantUpdate, wantFull = true;
        int quality = 70;
        uint fenceSent, fenceAcked;
        int stalledAt; // (Beam 1.59.1) since when the viewer has left its pictures unanswered (0: it hasn't)
        bool[] soft; // the tiles last sent softer (a big change), sent again sharp once the screen is still
        bool softAny;
        int lastChange = Environment.TickCount, lastCapture = Environment.TickCount, nextFrame = Environment.TickCount;
        IntPtr cursorShown = new IntPtr(-1); // the pointer shape the viewer has (Zero: the arrow, for a hidden pointer)
        int setX = int.MinValue, setY; // where the viewer last put the pointer (screen pixels)
        int bpp = 32, rShift = 16, gShift = 8, bShift = 0; bool bigEndian;
        int x0, y0, width, height;
        int buttons;
        bool ctrl, alt;
        IntPtr desktop = IntPtr.Zero;
        string desktopName = "";
        // (1.4) the clipboard: the viewer has the Extended Clipboard (UTF-8), our caps sent; the PC's clipboard as last seen
        const int ExtClipEncoding = unchecked((int)0xC0A1E5CE);
        const uint ClipText = 1, ClipCaps = 1u << 24, ClipRequest = 1u << 25, ClipPeek = 1u << 26, ClipNotify = 1u << 27, ClipProvide = 1u << 28;
        Clip clip;
        bool extClip, clipCapsSent;
        uint clipSeq;
        // (1.4) the picture: the screen as last seen (the graphics card keeps it up to date, or GDI draws it), the frame
        // being made (the pointer drawn in when it must be) and the one the viewer has; pinned, a Bitmap over each
        sealed class Buf : IDisposable
        {
            public readonly int[] Px; GCHandle pin; public readonly Bitmap Bmp;
            public Buf(int w, int h) { Px = new int[w * h]; pin = GCHandle.Alloc(Px, GCHandleType.Pinned); Bmp = new Bitmap(w, h, w * 4, PixelFormat.Format32bppRgb, pin.AddrOfPinnedObject()); }
            public void Dispose() { Bmp.Dispose(); if (pin.IsAllocated) pin.Free(); }
        }
        Buf scr, cur, prev;
        bool havePrev, drawnLast;
        Dxgi dxgi;
        int dxgiRetryAt = Environment.TickCount, dxgiFails;
        H264 h264;
        bool h264Client, h264Off;
        readonly HashSet<string> noted = new HashSet<string>();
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
            clip = new Clip(input);
            clipSeq = clip.Sequence;
            Handshake();
            var reader = new Thread(Read) { IsBackground = true };
            reader.Start();
            while (!closed)
            {
                int wait = Allowed() ? nextFrame - Environment.TickCount : FrameMs;
                if (wait > 0) wake.WaitOne(Math.Min(wait, IdleFrameMs));
                byte[][] msgs;
                lock (inbox) { msgs = inbox.ToArray(); inbox.Clear(); }
                foreach (var m in msgs) Handle(m);
                if (closed) break;
                WatchClipboard();
                // (Beam 1.59.1) A viewer that stops answering is stuck (its display waits): said once, so a frozen picture
                // in the log reads as the viewer's, not the capture's (Desktop's sign-in helper, 2026-12-17).
                if (continuous && fenceSent - fenceAcked >= MaxInFlight)
                {
                    if (stalledAt == 0) stalledAt = Environment.TickCount | 1;
                    else if (Environment.TickCount - stalledAt > 5000) Note("stalled", "the viewer hasn't taken a picture for 5 s (its picture is stuck; its mouse and keys still come)");
                }
                else stalledAt = 0;
                if (Allowed() && Environment.TickCount - nextFrame >= 0)
                {
                    lastCapture = Environment.TickCount;
                    SendUpdate();
                    // (a still screen is looked at 10 times a second; anything moving, or the viewer's input, 25)
                    nextFrame = lastCapture + (Environment.TickCount - lastChange > 2000 ? IdleFrameMs : FrameMs);
                }
            }
            if (dxgi != null) dxgi.Dispose();
            if (h264 != null) h264.Dispose();
            clip.Dispose();
        }

        // May a frame go now: the viewer asked for one (asking each time), or it takes them as they come and has answered
        // all but the last one (so a slow link never queues more than two frames: what makes a picture lag behind).
        bool Allowed() { return continuous ? fenceSent - fenceAcked < MaxInFlight : wantUpdate; }

        // After the viewer's mouse or keys: the next look at the usual pace, not the still screen's.
        void Soon() { int t = lastCapture + FrameMs; if (nextFrame - t > 0) nextFrame = t; }

        bool CursorMode { get { return cursorEnc && bpp == 32; } }

        // ---- the connection

        void Handshake()
        {
            Write(Encoding.ASCII.GetBytes("RFB 003.008\n"));
            ReadExactly(12);
            Write(new byte[] { 1, 1 }); // one security type: None (Beam's relay and sign-in are the security)
            ReadExactly(1);
            Write(new byte[] { 0, 0, 0, 0 });
            ReadExactly(1); // ClientInit
            var name = Encoding.UTF8.GetBytes(Machine.Name);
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
                        case 6: // ClientCutText: Latin-1 text, or (a negative length) an Extended Clipboard message
                        {
                            var h = ReadExactly(7);
                            int n = (h[3] << 24) | (h[4] << 16) | (h[5] << 8) | h[6];
                            bool ext = n < 0;
                            if (ext) n = -n;
                            if (n > (4 << 20) || (ext && n < 4)) return;
                            var body = ReadExactly(n);
                            m = new byte[n + 2];
                            m[0] = 6; m[1] = (byte)(ext ? 1 : 0);
                            Buffer.BlockCopy(body, 0, m, 2, n);
                            break;
                        }
                        case 150: m = Join(type, ReadExactly(9)); break; // EnableContinuousUpdates
                        case 248: { var h = ReadExactly(8); if (h[7] > 64) return; m = Join(type, h.Concat(ReadExactly(h[7])).ToArray()); break; } // ClientFence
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
                    int was = quality;
                    tight = desktopSize = cursorEnc = continuousEnc = fenceEnc = h264Client = false;
                    quality = 70;
                    for (int i = 0; i < n; i++)
                    {
                        int e = (m[4 + i * 4] << 24) | (m[5 + i * 4] << 16) | (m[6 + i * 4] << 8) | m[7 + i * 4];
                        if (e == 7) tight = true;
                        else if (e == -223) desktopSize = true;
                        else if (e == -239) cursorEnc = true;
                        else if (e == -313) continuousEnc = true;
                        else if (e == -312) fenceEnc = true;
                        else if (e == ExtClipEncoding) extClip = true;
                        else if (e == 50) h264Client = true; // (1.4) H.264: the viewer decodes it (WebCodecs)
                        else if (e >= -32 && e <= -23) quality = QualityOf[e + 32];
                    }
                    if (quality != was) wantFull = true; // (Sharp / Fast: the whole screen again at the new quality)
                    // "Continuous updates can be had": once (the viewer turns them on); only with fences, to pace them.
                    if (continuousEnc && fenceEnc && !announced) { announced = true; Write(new byte[] { 150 }); }
                    // (1.4) the Extended Clipboard: what we do (text, up to 1 MB), once
                    if (extClip && !clipCapsSent)
                    {
                        clipCapsSent = true;
                        var caps = new MemoryStream();
                        U32(caps, unchecked((int)(ClipCaps | ClipRequest | ClipPeek | ClipNotify | ClipProvide | ClipText)));
                        U32(caps, Clip.MaxChars);
                        CutText(caps.ToArray(), true);
                    }
                    break;
                case 3:
                    wantUpdate = true;
                    if (m[1] == 0) wantFull = true;
                    break;
                case 4:
                    if (input) Key(m[1] != 0, (uint)((m[4] << 24) | (m[5] << 16) | (m[6] << 8) | m[7]));
                    Soon();
                    break;
                case 5:
                    if (input) Pointer(m[1], (m[2] << 8) | m[3], (m[4] << 8) | m[5]);
                    Soon();
                    break;
                case 6:
                    if (m[1] == 0) SetClipboard(Encoding.GetEncoding(28591).GetString(m, 2, m.Length - 2));
                    else ExtendedClipboard(m);
                    break;
                case 150:
                    if (m[1] != 0 && announced) continuous = true;
                    else if (m[1] == 0 && continuous) { continuous = false; Write(new byte[] { 150 }); } // EndOfContinuousUpdates
                    break;
                case 248:
                {
                    uint flags = (uint)((m[4] << 24) | (m[5] << 16) | (m[6] << 8) | m[7]);
                    int len = m[8];
                    if ((flags & 0x80000000u) != 0)
                    {
                        // The viewer asks for an answer: the same payload back, the flags we keep (BlockBefore, BlockAfter).
                        var r = new byte[9 + len];
                        r[0] = 248; uint f = flags & 3u;
                        r[4] = (byte)(f >> 24); r[5] = (byte)(f >> 16); r[6] = (byte)(f >> 8); r[7] = (byte)f; r[8] = (byte)len;
                        Buffer.BlockCopy(m, 9, r, 9, len);
                        Write(r);
                    }
                    else if (len == 4)
                    {
                        // The answer to a frame's fence: it has that frame (and those before it).
                        uint seq = (uint)((m[9] << 24) | (m[10] << 16) | (m[11] << 8) | m[12]);
                        if (seq - fenceAcked <= fenceSent - fenceAcked) fenceAcked = seq;
                    }
                    break;
                }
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
            if (resized || scr == null) { Buffers(); wantFull = true; }
            var ptr = NativeScreen.Where();
            // The pointer in the picture: for a viewer that can't draw it, or when it isn't where the viewer put it
            // (someone at the PC moving it; or before the viewer has).
            bool drawPointer = ptr.Visible && (!CursorMode || setX == int.MinValue || Math.Abs(ptr.X - setX) > 2 || Math.Abs(ptr.Y - setY) > 2);
            IntPtr shapeKey = ptr.Visible ? ptr.Handle : IntPtr.Zero;
            bool shape = CursorMode && shapeKey != cursorShown;
            bool fresh = Grab();
            bool sharpen = softAny && Environment.TickCount - lastChange >= SharpAfterMs;
            // (1.4) nothing new on the screen (the graphics card says so), no pointer drawn in now or before: nothing to look at
            if (!fresh && !drawPointer && !drawnLast && !wantFull && !resized && !shape && !sharpen) return;
            Buffer.BlockCopy(scr.Px, 0, cur.Px, 0, cur.Px.Length * 4);
            if (drawPointer) using (var g = Graphics.FromImage(cur.Bmp)) NativeScreen.DrawPointer(g, x0, y0, ptr);
            drawnLast = drawPointer;
            int[] px = cur.Px;
            int tilesX = (width + Tile - 1) / Tile, tilesY = (height + Tile - 1) / Tile;
            if (soft == null || soft.Length != tilesX * tilesY) { soft = new bool[tilesX * tilesY]; softAny = false; }
            bool full = wantFull || !havePrev;
            var rects = full ? new List<Rectangle> { new Rectangle(0, 0, width, height) } : Changed(px, prev.Px);
            int q = quality;
            byte[] video = null;
            if (rects.Count > 0)
            {
                lastChange = Environment.TickCount;
                long area = 0;
                foreach (var r in rects) area += (long)r.Width * r.Height;
                bool big = !full && area * 10 > (long)width * height; // a tenth of the screen or more
                if (big) q = Math.Max(25, quality * 3 / 5);
                // (1.4) a big change or the whole screen as H.264: the viewer then has all of it softer, made sharp once still
                if (big || full) video = Video(px);
                if (video != null) { for (int i = 0; i < soft.Length; i++) soft[i] = true; softAny = true; }
                else Mark(rects, big, tilesX);
            }
            else if (sharpen)
            {
                rects = Runs(soft, tilesX, tilesY);
                Array.Clear(soft, 0, soft.Length);
                softAny = false;
            }
            if (rects.Count == 0 && !resized && !shape) { Swap(); return; } // (nothing new: the request waits for a change)
            var outp = new MemoryStream();
            outp.WriteByte(0); outp.WriteByte(0);
            U16(outp, (video != null ? 1 : rects.Count) + (resized && desktopSize ? 1 : 0) + (shape ? 1 : 0));
            if (resized && desktopSize) { U16(outp, 0); U16(outp, 0); U16(outp, width); U16(outp, height); S32(outp, -223); }
            if (shape) CursorRect(outp, ptr.Visible ? ptr.Handle : NativeScreen.Arrow(), shapeKey);
            if (video != null)
            {
                U16(outp, 0); U16(outp, 0); U16(outp, h264.Width); U16(outp, h264.Height); S32(outp, 50);
                U32(outp, video.Length);
                U32(outp, h264.Fresh ? 1 : 0); // (a new stream: the viewer starts its decoder again)
                h264.Fresh = false;
                outp.Write(video, 0, video.Length);
            }
            else foreach (var r in rects) Rect(outp, cur.Bmp, px, r, q);
            if (continuous) Fence(outp, ++fenceSent);
            Write(outp.ToArray());
            Swap();
            wantFull = false;
            wantUpdate = false;
        }

        // The frame just made becomes the one the viewer has.
        void Swap() { var t = prev; prev = cur; cur = t; havePrev = true; }

        void Buffers()
        {
            foreach (var b in new[] { scr, cur, prev }) if (b != null) b.Dispose();
            scr = new Buf(width, height); cur = new Buf(width, height); prev = new Buf(width, height);
            havePrev = false;
            if (dxgi != null) { dxgi.Dispose(); dxgi = null; }
            dxgiRetryAt = Environment.TickCount;
            GdiInto(scr);
        }

        void Note(string key, string text) { if (noted.Add(key)) Log.Write("Screen helper: " + text); }

        // (1.4) The screen into `scr`: through the graphics card (true when something changed), or GDI (always true).
        bool Grab()
        {
            if (dxgi == null && Environment.TickCount - dxgiRetryAt >= 0)
            {
                GdiInto(scr);
                try
                {
                    dxgi = new Dxgi(x0, y0, width, height);
                    dxgiFails = 0;
                    Note("dxgi:" + desktopName, "the picture through the graphics card (" + desktopName + ", " + width + "x" + height + ")");
                }
                catch (Exception ex)
                {
                    dxgi = null;
                    dxgiFails++;
                    dxgiRetryAt = Environment.TickCount + (dxgiFails >= 3 ? 60000 : 10000);
                    Note("gdi:" + desktopName, "the picture through GDI on " + desktopName + " (" + ex.Message + ")");
                }
                return true;
            }
            if (dxgi != null)
            {
                try { return dxgi.Grab(scr.Px, width); }
                catch (Exception ex)
                {
                    dxgi.Dispose();
                    dxgi = null;
                    if (!(ex is DxgiLost)) { dxgiFails++; dxgiRetryAt = Environment.TickCount + 10000; Note("lost:" + ex.Message, "the graphics card's picture stopped (" + ex.Message + "): GDI for now"); }
                }
            }
            GdiInto(scr);
            return true;
        }

        void GdiInto(Buf b)
        {
            using (var g = Graphics.FromImage(b.Bmp))
            {
                IntPtr dst = g.GetHdc(), src = NativeScreen.GetDC(IntPtr.Zero);
                try { NativeScreen.BitBlt(dst, 0, 0, width, height, src, x0, y0, 0x00CC0020 | 0x40000000); } // SRCCOPY | CAPTUREBLT
                finally { NativeScreen.ReleaseDC(IntPtr.Zero, src); g.ReleaseHdc(dst); }
            }
        }

        // (1.4) The frame as H.264 for a viewer that decodes it, or null (JPEG then). The encoder is made for this size
        // and the viewer's quality (its bit rate), again when either changes; one that fails is given up for the session.
        byte[] Video(int[] px)
        {
            if (!h264Client || h264Off || bpp != 32) return null;
            int rate = (int)Math.Max(1000000, Math.Min(16000000, (long)width * height * 25 * (0.02 + 0.14 * Math.Pow((quality - 20) / 70.0, 2))));
            try
            {
                if (h264 == null || h264.Width != width || h264.Height != height || h264.Bitrate != rate)
                {
                    if (h264 != null) h264.Dispose();
                    h264 = null;
                    h264 = new H264(width, height, rate);
                    Note("h264:" + width + "x" + height + ":" + rate, "H.264 for moving pictures (" + width + "x" + height + ", " + (rate / 1000000.0).ToString("0.#") + " Mbit/s)");
                }
                return h264.Encode(px, width);
            }
            catch (Exception ex)
            {
                h264Off = true;
                if (h264 != null) { h264.Dispose(); h264 = null; }
                Note("noh264", "no H.264 here (" + ex.Message + "): JPEG only");
                return null;
            }
        }

        // A frame's fence: the viewer answers it once it has read the frame (Allowed counts the unanswered).
        static void Fence(Stream o, uint seq)
        {
            o.WriteByte(248); o.WriteByte(0); o.WriteByte(0); o.WriteByte(0);
            U32(o, unchecked((int)0x80000000)); // Request
            o.WriteByte(4);
            U32(o, unchecked((int)seq));
        }

        // The tiles under these rectangles: sent softer (a big change) or sharp.
        void Mark(List<Rectangle> rects, bool softer, int tilesX)
        {
            foreach (var r in rects)
                for (int ty = r.Y / Tile; ty <= (r.Bottom - 1) / Tile; ty++)
                    for (int tx = r.X / Tile; tx <= (r.Right - 1) / Tile; tx++)
                        soft[ty * tilesX + tx] = softer;
            if (softer) softAny = true;
        }

        // The marked tiles as rectangles, those side by side in a row joined.
        List<Rectangle> Runs(bool[] marks, int tilesX, int tilesY)
        {
            var list = new List<Rectangle>();
            for (int ty = 0; ty < tilesY; ty++)
            {
                int y = ty * Tile, h = Math.Min(Tile, height - y), run = -1;
                for (int tx = 0; tx <= tilesX; tx++)
                {
                    bool on = tx < tilesX && marks[ty * tilesX + tx];
                    if (on && run < 0) run = tx;
                    if (!on && run >= 0) { int x = run * Tile; list.Add(new Rectangle(x, y, Math.Min(tx * Tile, width) - x, h)); run = -1; }
                }
            }
            return list;
        }

        // The pointer's shape for the viewer (Cursor pseudo-encoding): its pixels in the viewer's format, then a mask.
        void CursorRect(Stream o, IntPtr cursor, IntPtr key)
        {
            cursorShown = key;
            var img = NativeScreen.Shape(cursor) ?? NativeScreen.Shape(NativeScreen.Arrow());
            if (img == null) { U16(o, 0); U16(o, 0); U16(o, 0); U16(o, 0); S32(o, -239); return; } // (none: the viewer's dot)
            U16(o, img.HotX); U16(o, img.HotY); U16(o, img.W); U16(o, img.H); S32(o, -239);
            var row = new byte[img.W * 4];
            for (int y = 0; y < img.H; y++)
            {
                for (int x = 0; x < img.W; x++) Put(row, x * 4, img.Argb[y * img.W + x]);
                o.Write(row, 0, row.Length);
            }
            int mw = (img.W + 7) / 8;
            var mask = new byte[mw];
            for (int y = 0; y < img.H; y++)
            {
                Array.Clear(mask, 0, mw);
                for (int x = 0; x < img.W; x++) if ((img.Argb[y * img.W + x] >> 24) != 0) mask[x >> 3] |= (byte)(0x80 >> (x & 7));
                o.Write(mask, 0, mw);
            }
        }

        // One pixel in the viewer's 32-bit format.
        void Put(byte[] row, int i, int c)
        {
            uint v = (uint)((((c >> 16) & 255) << rShift) | (((c >> 8) & 255) << gShift) | ((c & 255) << bShift));
            if (bigEndian) { row[i] = (byte)(v >> 24); row[i + 1] = (byte)(v >> 16); row[i + 2] = (byte)(v >> 8); row[i + 3] = (byte)v; }
            else { row[i] = (byte)v; row[i + 1] = (byte)(v >> 8); row[i + 2] = (byte)(v >> 16); row[i + 3] = (byte)(v >> 24); }
        }

        internal static int[] Pixels(Bitmap bmp)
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
                        for (int i = 0; i < tw; i++) if (((now[o + i] ^ before[o + i]) & 0xFFFFFF) != 0) { diff = true; break; }
                    }
                    if (diff && run < 0) run = tx;
                    if (!diff && run >= 0) { list.Add(new Rectangle(run, ty, tx - run, th)); run = -1; }
                }
                if (run >= 0) list.Add(new Rectangle(run, ty, width - run, th));
            }
            return list;
        }

        void Rect(Stream o, Bitmap bmp, int[] px, Rectangle r, int q)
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
                    ps.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, (long)q);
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
                for (int x = 0; x < r.Width; x++) Put(row, x * 4, px[y * width + r.X + x]);
                o.Write(row, 0, row.Length);
            }
        }

        // ---- (1.4) the clipboard

        // The PC's clipboard changed (not by the viewer's paste): the viewer gets the text (its Copy button).
        void WatchClipboard()
        {
            uint s = clip.Sequence;
            if (s == clipSeq) return;
            clipSeq = s;
            if (clip.Ours(s)) return;
            string text = clip.Get();
            if (!string.IsNullOrEmpty(text)) SendClipboard(text);
        }

        void SendClipboard(string text)
        {
            if (text.Length > Clip.MaxChars) text = text.Substring(0, Clip.MaxChars);
            if (extClip)
            {
                var raw = new MemoryStream();
                byte[] utf8 = Encoding.UTF8.GetBytes(text.Replace("\r\n", "\n"));
                U32(raw, utf8.Length + 1); raw.Write(utf8, 0, utf8.Length); raw.WriteByte(0);
                var msg = new MemoryStream();
                U32(msg, unchecked((int)(ClipProvide | ClipText)));
                byte[] z = Zlib(raw.ToArray());
                msg.Write(z, 0, z.Length);
                CutText(msg.ToArray(), true);
            }
            else
            {
                var latin = new byte[text.Length];
                for (int i = 0; i < text.Length; i++) latin[i] = text[i] <= 0xFF ? (byte)text[i] : (byte)'?';
                CutText(latin, false);
            }
        }

        // ServerCutText: [3, 0, 0, 0, length (negative for an extended one), data]
        void CutText(byte[] data, bool ext)
        {
            var o = new MemoryStream();
            o.WriteByte(3); o.WriteByte(0); o.WriteByte(0); o.WriteByte(0);
            S32(o, ext ? -data.Length : data.Length);
            o.Write(data, 0, data.Length);
            Write(o.ToArray());
        }

        void ExtendedClipboard(byte[] m)
        {
            uint flags = (uint)((m[2] << 24) | (m[3] << 16) | (m[4] << 8) | m[5]);
            bool text = (flags & ClipText) != 0;
            if ((flags & ClipCaps) != 0) return; // (the viewer's own caps: nothing to answer)
            if ((flags & ClipRequest) != 0) { if (text) { string t = clip.Get(); if (t != null) SendClipboard(t); } return; }
            if ((flags & ClipPeek) != 0)
            {
                var o = new MemoryStream();
                U32(o, unchecked((int)(ClipNotify | (clip.Get() != null ? ClipText : 0))));
                CutText(o.ToArray(), true);
                return;
            }
            if ((flags & ClipNotify) != 0)
            {
                if (!text) return;
                var o = new MemoryStream();
                U32(o, unchecked((int)(ClipRequest | ClipText)));
                CutText(o.ToArray(), true);
                return;
            }
            if ((flags & ClipProvide) != 0 && text)
            {
                try
                {
                    // zlib: a 2-byte header, then deflate; the text format comes first: its size, then UTF-8 (a 0 at its end)
                    using (var z = new DeflateStream(new MemoryStream(m, 8, m.Length - 8), CompressionMode.Decompress))
                    {
                        var size = new byte[4];
                        if (ReadAll(z, size, 4) < 4) return;
                        int n = (size[0] << 24) | (size[1] << 16) | (size[2] << 8) | size[3];
                        if (n < 0 || n > (4 << 20)) return;
                        var data = new byte[n];
                        int got = ReadAll(z, data, n);
                        string s = Encoding.UTF8.GetString(data, 0, got);
                        int nul = s.IndexOf('\0');
                        if (nul >= 0) s = s.Substring(0, nul);
                        SetClipboard(s);
                    }
                }
                catch { }
            }
        }

        static int ReadAll(Stream s, byte[] b, int n)
        {
            int got = 0;
            while (got < n) { int r = s.Read(b, got, n - got); if (r <= 0) break; got += r; }
            return got;
        }

        // Onto the PC's clipboard (Windows' line ends), not sent back.
        void SetClipboard(string text)
        {
            text = text.Replace("\r\n", "\n").Replace("\n", "\r\n");
            if (clip.Set(text) && input) clipSeq = clip.Sequence;
        }

        static byte[] Zlib(byte[] data)
        {
            var o = new MemoryStream();
            o.WriteByte(0x78); o.WriteByte(0x9C);
            using (var d = new DeflateStream(o, CompressionLevel.Fastest, true)) d.Write(data, 0, data.Length);
            uint a = 1, b = 0;
            foreach (byte x in data) { a = (a + x) % 65521; b = (b + a) % 65521; }
            U32(o, unchecked((int)((b << 16) | a)));
            return o.ToArray();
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
            if (dxgi != null) { dxgi.Dispose(); dxgi = null; }
            dxgiRetryAt = Environment.TickCount;
            dxgiFails = 0;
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
            setX = x0 + x; setY = y0 + y; // (the viewer draws the pointer here itself)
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

        public sealed class PointerInfo { public bool Visible; public IntPtr Handle; public int X, Y; }
        public sealed class CursorImage { public int W, H, HotX, HotY; public int[] Argb; }

        [StructLayout(LayoutKind.Sequential)] struct BITMAP { public int bmType, bmWidth, bmHeight, bmWidthBytes; public ushort bmPlanes, bmBitsPixel; public IntPtr bmBits; }
        [DllImport("gdi32.dll")] static extern int GetObject(IntPtr h, int size, out BITMAP bm);
        [DllImport("user32.dll")] static extern IntPtr LoadCursor(IntPtr instance, IntPtr name);

        public static PointerInfo Where()
        {
            var ci = new CURSORINFO { cbSize = Marshal.SizeOf(typeof(CURSORINFO)) };
            var p = new PointerInfo();
            if (GetCursorInfo(ref ci)) { p.Visible = (ci.flags & 1) != 0 && ci.hCursor != IntPtr.Zero; p.Handle = ci.hCursor; p.X = ci.pt.X; p.Y = ci.pt.Y; }
            return p;
        }

        // Windows' arrow: what the viewer shows when the pointer is hidden (a PC with no mouse hides it).
        public static IntPtr Arrow() { return LoadCursor(IntPtr.Zero, new IntPtr(32512)); }

        public static void DrawPointer(Graphics g, int x0, int y0, PointerInfo p)
        {
            ICONINFO ii;
            int hx = 0, hy = 0;
            if (GetIconInfo(p.Handle, out ii))
            {
                hx = ii.xHotspot; hy = ii.yHotspot;
                if (ii.hbmMask != IntPtr.Zero) DeleteObject(ii.hbmMask);
                if (ii.hbmColor != IntPtr.Zero) DeleteObject(ii.hbmColor);
            }
            IntPtr dc = g.GetHdc();
            try { DrawIconEx(dc, p.X - x0 - hx, p.Y - y0 - hy, p.Handle, 0, 0, 0, IntPtr.Zero, 3); }
            finally { g.ReleaseHdc(dc); }
        }

        // A pointer's picture with its see-through parts: drawn once on black and once on white, the difference is how
        // much shows through. A pixel that inverts what's under it (the text I-beam) comes out black, edged white so it
        // shows on dark and light alike.
        public static CursorImage Shape(IntPtr cursor)
        {
            if (cursor == IntPtr.Zero) return null;
            ICONINFO ii;
            if (!GetIconInfo(cursor, out ii)) return null;
            int w = 0, h = 0;
            try
            {
                BITMAP bm;
                IntPtr src = ii.hbmColor != IntPtr.Zero ? ii.hbmColor : ii.hbmMask;
                if (src != IntPtr.Zero && GetObject(src, Marshal.SizeOf(typeof(BITMAP)), out bm) != 0)
                { w = bm.bmWidth; h = ii.hbmColor != IntPtr.Zero ? bm.bmHeight : bm.bmHeight / 2; } // (a black-and-white one: AND mask over XOR mask)
            }
            finally
            {
                if (ii.hbmMask != IntPtr.Zero) DeleteObject(ii.hbmMask);
                if (ii.hbmColor != IntPtr.Zero) DeleteObject(ii.hbmColor);
            }
            if (w <= 0 || h <= 0 || w > 256 || h > 256) return null;
            int[] onBlack = Render(cursor, w, h, Color.Black), onWhite = Render(cursor, w, h, Color.White);
            var argb = new int[w * h];
            var inverts = new bool[w * h];
            for (int i = 0; i < argb.Length; i++)
            {
                int b = onBlack[i], wh = onWhite[i];
                int br = (b >> 16) & 255, bg = (b >> 8) & 255, bb = b & 255;
                int through = (((wh >> 16) & 255) - br + ((wh >> 8) & 255) - bg + (wh & 255) - bb) / 3; // 255 × how much shows through
                if (through < -64) { inverts[i] = true; argb[i] = unchecked((int)0xFF000000); continue; }
                int a = 255 - Math.Max(0, through);
                if (a < 128) continue;
                int r = Math.Min(255, br * 255 / a), gg = Math.Min(255, bg * 255 / a), bl = Math.Min(255, bb * 255 / a);
                argb[i] = unchecked((int)0xFF000000) | (r << 16) | (gg << 8) | bl;
            }
            for (int y = 0; y < h; y++)
                for (int x = 0; x < w; x++)
                {
                    int i = y * w + x;
                    if (argb[i] != 0) continue;
                    if ((x > 0 && inverts[i - 1]) || (x < w - 1 && inverts[i + 1]) || (y > 0 && inverts[i - w]) || (y < h - 1 && inverts[i + w]))
                        argb[i] = unchecked((int)0xFFFFFFFF);
                }
            if (!argb.Any(x => x != 0)) return null; // (nothing shows: an app's invisible pointer, or one that can't be drawn here: the arrow)
            return new CursorImage { W = w, H = h, HotX = Math.Min(Math.Max(0, ii.xHotspot), w - 1), HotY = Math.Min(Math.Max(0, ii.yHotspot), h - 1), Argb = argb };
        }

        static int[] Render(IntPtr cursor, int w, int h, Color background)
        {
            using (var bmp = new Bitmap(w, h, PixelFormat.Format32bppRgb))
            {
                using (var g = Graphics.FromImage(bmp))
                {
                    g.Clear(background);
                    IntPtr dc = g.GetHdc();
                    try { DrawIconEx(dc, 0, 0, cursor, w, h, 0, IntPtr.Zero, 3); }
                    finally { g.ReleaseHdc(dc); }
                }
                return Rfb.Pixels(bmp);
            }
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
