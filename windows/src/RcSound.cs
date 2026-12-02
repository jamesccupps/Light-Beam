// (1.36, the 2026-11-21 audit's RC6) The PC's sound for remote control: what its speakers play, read with Windows' own
// loopback capture (WASAPI, shared mode, the default output), turned into 16-bit stereo and handed on in 20 ms parts for
// the capture page to send (it becomes a WebRTC audio track there: Opus). Edge's own capture gives no sound with an
// auto-selected screen (tried 2026-12-01, Edge 159: a video track only), so the app reads it itself.
// Only while a session is on and its viewer turned "Sound from the PC" on; never for kvm; nothing kept or logged (the
// log says on and off, never what played). A test instance never reads the real sound: a quiet tone instead.
using System;
using System.Runtime.InteropServices;
using System.Threading;

namespace Beam
{
    sealed class RcSound
    {
        public const int PartMs = 20;

        readonly Action<int, byte[]> onPart;  // (sample rate, 16-bit stereo PCM, little-endian) on the sound's own thread
        readonly Action<string> onNote;       // a line for beam.log (on and off, a device that changed or failed)
        readonly bool fake;
        volatile bool stopping;
        Thread thread;

        public RcSound(bool fake, Action<int, byte[]> onPart, Action<string> onNote)
        {
            this.fake = fake;
            this.onPart = onPart;
            this.onNote = onNote;
        }

        public void Start()
        {
            if (thread != null) return;
            thread = new Thread(Run) { IsBackground = true, Name = "Beam sound", Priority = ThreadPriority.AboveNormal };
            thread.SetApartmentState(ApartmentState.MTA);
            thread.Start();
        }

        public void Stop()
        {
            stopping = true;
            var t = thread;
            thread = null;
            if (t != null && t != Thread.CurrentThread) t.Join(1000);
        }

        void Run()
        {
            int failures = 0;
            while (!stopping)
            {
                try
                {
                    if (fake) RunFake(); else RunLoopback();
                    failures = 0;
                }
                catch (Exception ex)
                {
                    // The output changed (headphones, another default device: AUDCLNT_E_DEVICE_INVALIDATED) or isn't there:
                    // again on the default device after a moment, a few times, then quiet (the session goes on without it).
                    if (stopping) break;
                    if (++failures > 5) { onNote("the PC's sound stopped: " + Short(ex)); break; }
                    if (failures == 1) onNote("the PC's sound: " + Short(ex) + "; again in a moment");
                    for (int i = 0; i < 10 && !stopping; i++) Thread.Sleep(100);
                }
            }
        }

        static string Short(Exception ex)
        {
            var com = ex as COMException;
            return com != null ? "error 0x" + com.ErrorCode.ToString("X8") : ex.GetType().Name;
        }

        // ------------------------------------------------------------------ the real sound

        const int AUDCLNT_SHAREMODE_SHARED = 0;
        const int AUDCLNT_STREAMFLAGS_LOOPBACK = 0x00020000;
        const int AUDCLNT_BUFFERFLAGS_SILENT = 0x2;
        const int eRender = 0, eConsole = 0, CLSCTX_ALL = 23;
        static readonly Guid IID_IAudioClient = new Guid("1CB9AD4C-DBFA-4c32-B178-C2F568A703B2");
        static readonly Guid IID_IAudioCaptureClient = new Guid("C8ADBD64-E71E-48a0-A4DE-185C395CD317");
        static readonly Guid SubtypeFloat = new Guid("00000003-0000-0010-8000-00aa00389b71");
        static readonly Guid SubtypePcm = new Guid("00000001-0000-0010-8000-00aa00389b71");

        void RunLoopback()
        {
            var enumerator = (IMMDeviceEnumerator)new MMDeviceEnumeratorCom();
            IMMDevice device = null;
            IAudioClient client = null;
            IAudioCaptureClient capture = null;
            IntPtr fmt = IntPtr.Zero;
            try
            {
                Check(enumerator.GetDefaultAudioEndpoint(eRender, eConsole, out device));
                object o;
                Guid iid = IID_IAudioClient;
                Check(device.Activate(ref iid, CLSCTX_ALL, IntPtr.Zero, out o));
                client = (IAudioClient)o;
                Check(client.GetMixFormat(out fmt));
                int tag = Marshal.ReadInt16(fmt, 0) & 0xffff, channels = Marshal.ReadInt16(fmt, 2), rate = Marshal.ReadInt32(fmt, 4);
                int block = Marshal.ReadInt16(fmt, 12), bits = Marshal.ReadInt16(fmt, 14);
                bool isFloat = tag == 3, isPcm = tag == 1;
                if (tag == 0xFFFE)
                {
                    byte[] g = new byte[16];
                    Marshal.Copy(new IntPtr(fmt.ToInt64() + 24), g, 0, 16);
                    var sub = new Guid(g);
                    isFloat = sub == SubtypeFloat;
                    isPcm = sub == SubtypePcm;
                }
                if (!(isFloat && bits == 32) && !(isPcm && (bits == 16 || bits == 24 || bits == 32)) || channels < 1 || rate < 8000 || rate > 192000)
                    throw new NotSupportedException("a sound format it can't read (" + bits + "-bit, tag " + tag + ")");
                Check(client.Initialize(AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_LOOPBACK, 2000000 /* 200 ms */, 0, fmt, IntPtr.Zero));
                iid = IID_IAudioCaptureClient;
                Check(client.GetService(ref iid, out o));
                capture = (IAudioCaptureClient)o;
                Check(client.Start());
                onNote("the PC's sound is read (" + rate + " Hz, " + channels + " channel" + (channels == 1 ? "" : "s") + ")");
                int part = rate * PartMs / 1000;
                var outBuf = new byte[part * 4];
                int filled = 0;
                byte[] raw = new byte[0];
                while (!stopping)
                {
                    uint next;
                    Check(capture.GetNextPacketSize(out next));
                    if (next == 0) { Thread.Sleep(5); continue; }
                    IntPtr data;
                    uint frames, flags;
                    ulong devPos, qpc;
                    Check(capture.GetBuffer(out data, out frames, out flags, out devPos, out qpc));
                    try
                    {
                        int n = (int)frames;
                        bool silent = (flags & AUDCLNT_BUFFERFLAGS_SILENT) != 0;
                        if (!silent)
                        {
                            if (raw.Length < n * block) raw = new byte[n * block];
                            Marshal.Copy(data, raw, 0, n * block);
                        }
                        for (int f = 0; f < n; f++)
                        {
                            short l = 0, r = 0;
                            if (!silent)
                            {
                                int at = f * block;
                                l = Sample(raw, at, isFloat, bits);
                                r = channels > 1 ? Sample(raw, at + bits / 8, isFloat, bits) : l;
                            }
                            outBuf[filled * 4] = (byte)l; outBuf[filled * 4 + 1] = (byte)(l >> 8);
                            outBuf[filled * 4 + 2] = (byte)r; outBuf[filled * 4 + 3] = (byte)(r >> 8);
                            if (++filled == part)
                            {
                                onPart(rate, outBuf);
                                outBuf = new byte[part * 4];
                                filled = 0;
                            }
                        }
                    }
                    finally { capture.ReleaseBuffer(frames); }
                }
                try { client.Stop(); } catch { }
            }
            finally
            {
                if (fmt != IntPtr.Zero) Marshal.FreeCoTaskMem(fmt);
                if (capture != null) Marshal.ReleaseComObject(capture);
                if (client != null) Marshal.ReleaseComObject(client);
                if (device != null) Marshal.ReleaseComObject(device);
                Marshal.ReleaseComObject(enumerator);
            }
        }

        static short Sample(byte[] b, int at, bool isFloat, int bits)
        {
            if (isFloat)
            {
                float v = BitConverter.ToSingle(b, at);
                if (v > 1f) v = 1f; else if (v < -1f) v = -1f; else if (float.IsNaN(v)) v = 0f;
                return (short)(v * 32767f);
            }
            if (bits == 16) return BitConverter.ToInt16(b, at);
            if (bits == 24) return (short)(b[at + 1] | (b[at + 2] << 8));
            return (short)(BitConverter.ToInt32(b, at) >> 16);
        }

        static void Check(int hr) { if (hr < 0) Marshal.ThrowExceptionForHR(hr); }

        // ------------------------------------------------------------------ a test instance: a quiet 440 Hz tone

        void RunFake()
        {
            const int rate = 48000;
            int part = rate * PartMs / 1000;
            onNote("the PC's sound is read (a test tone: a test instance never reads the real sound)");
            long n = 0;
            var next = DateTime.UtcNow;
            while (!stopping)
            {
                var buf = new byte[part * 4];
                for (int f = 0; f < part; f++, n++)
                {
                    short v = (short)(Math.Sin(2 * Math.PI * 440 * n / rate) * 3000);
                    buf[f * 4] = (byte)v; buf[f * 4 + 1] = (byte)(v >> 8); buf[f * 4 + 2] = (byte)v; buf[f * 4 + 3] = (byte)(v >> 8);
                }
                onPart(rate, buf);
                next = next.AddMilliseconds(PartMs);
                int wait = (int)(next - DateTime.UtcNow).TotalMilliseconds;
                if (wait > 0) Thread.Sleep(wait);
            }
        }

        // ------------------------------------------------------------------ COM

        [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
        class MMDeviceEnumeratorCom { }

        [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface IMMDeviceEnumerator
        {
            [PreserveSig] int EnumAudioEndpoints(int dataFlow, int stateMask, out IntPtr devices);
            [PreserveSig] int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice endpoint);
            [PreserveSig] int GetDevice([MarshalAs(UnmanagedType.LPWStr)] string id, out IMMDevice device);
            [PreserveSig] int RegisterEndpointNotificationCallback(IntPtr client);
            [PreserveSig] int UnregisterEndpointNotificationCallback(IntPtr client);
        }

        [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface IMMDevice
        {
            [PreserveSig] int Activate(ref Guid iid, int clsCtx, IntPtr activationParams, [MarshalAs(UnmanagedType.IUnknown)] out object iface);
            [PreserveSig] int OpenPropertyStore(int access, out IntPtr properties);
            [PreserveSig] int GetId([MarshalAs(UnmanagedType.LPWStr)] out string id);
            [PreserveSig] int GetState(out int state);
        }

        [ComImport, Guid("1CB9AD4C-DBFA-4c32-B178-C2F568A703B2"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface IAudioClient
        {
            [PreserveSig] int Initialize(int shareMode, int streamFlags, long bufferDuration, long periodicity, IntPtr format, IntPtr audioSessionGuid);
            [PreserveSig] int GetBufferSize(out uint frames);
            [PreserveSig] int GetStreamLatency(out long latency);
            [PreserveSig] int GetCurrentPadding(out uint padding);
            [PreserveSig] int IsFormatSupported(int shareMode, IntPtr format, out IntPtr closest);
            [PreserveSig] int GetMixFormat(out IntPtr format);
            [PreserveSig] int GetDevicePeriod(out long defaultPeriod, out long minimumPeriod);
            [PreserveSig] int Start();
            [PreserveSig] int Stop();
            [PreserveSig] int Reset();
            [PreserveSig] int SetEventHandle(IntPtr handle);
            [PreserveSig] int GetService(ref Guid iid, [MarshalAs(UnmanagedType.IUnknown)] out object service);
        }

        [ComImport, Guid("C8ADBD64-E71E-48a0-A4DE-185C395CD317"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface IAudioCaptureClient
        {
            [PreserveSig] int GetBuffer(out IntPtr data, out uint frames, out uint flags, out ulong devicePosition, out ulong qpcPosition);
            [PreserveSig] int ReleaseBuffer(uint frames);
            [PreserveSig] int GetNextPacketSize(out uint frames);
        }
    }
}
