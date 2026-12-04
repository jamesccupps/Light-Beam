// H.264 for the moving picture (the agent 1.4, Beam 1.50, #9 "a faster picture"): Windows' own H.264 encoder (Media
// Foundation's, in Windows 10 and 11; on Windows Server only with its Media Foundation feature), low latency, Baseline,
// one frame out for each frame in. The viewer (noVNC's H.264 encoding, 50, through the browser's WebCodecs) draws the
// whole screen from it: a scroll or a dragged window costs a few kilobytes a frame instead of JPEG tiles of everything
// that moved; still, the screen is sent sharp again as JPEG (Rfb.cs). Anything missing or failing: null, and the helper
// stays with JPEG. Plain COM through the vtables.
using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading.Tasks;

namespace BeamWork
{
    sealed class H264 : IDisposable
    {
        [StructLayout(LayoutKind.Sequential)] struct OUTPUT_STREAM_INFO { public uint Flags, Size, Alignment; }
        [StructLayout(LayoutKind.Sequential)] struct OUTPUT_DATA_BUFFER { public uint StreamId; public IntPtr Sample; public uint Status; public IntPtr Events; }

        [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int OutInfoFn(IntPtr self, uint stream, out OUTPUT_STREAM_INFO info);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int GetPtrFn(IntPtr self, out IntPtr result);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int SetTypeFn(IntPtr self, uint stream, IntPtr type, uint flags);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int GetTypeFn(IntPtr self, uint stream, out IntPtr type);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int AvailTypeFn(IntPtr self, uint stream, uint index, out IntPtr type);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int MessageFn(IntPtr self, int msg, IntPtr param);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int InputFn(IntPtr self, uint stream, IntPtr sample, uint flags);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int OutputFn(IntPtr self, uint flags, uint count, ref OUTPUT_DATA_BUFFER buffer, out uint status);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int SetU32Fn(IntPtr self, ref Guid key, uint value);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int SetU64Fn(IntPtr self, ref Guid key, ulong value);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int SetGuidFn(IntPtr self, ref Guid key, ref Guid value);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int BlobSizeFn(IntPtr self, ref Guid key, out uint size);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int BlobFn(IntPtr self, ref Guid key, [Out] byte[] buf, uint size, out uint got);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int SetTimeFn(IntPtr self, long t);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int AddBufferFn(IntPtr self, IntPtr buffer);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int LockFn(IntPtr self, out IntPtr data, out uint max, out uint current);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int NoArgsFn(IntPtr self);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int SetLengthFn(IntPtr self, uint length);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int SetValueFn(IntPtr self, ref Guid api, IntPtr variant);

        [DllImport("mfplat.dll")] static extern int MFStartup(uint version, uint flags);
        [DllImport("mfplat.dll")] static extern int MFCreateMediaType(out IntPtr type);
        [DllImport("mfplat.dll")] static extern int MFCreateSample(out IntPtr sample);
        [DllImport("mfplat.dll")] static extern int MFCreateMemoryBuffer(uint max, out IntPtr buffer);
        [DllImport("ole32.dll")] static extern int CoCreateInstance(ref Guid clsid, IntPtr outer, uint context, ref Guid iid, out IntPtr obj);
        [DllImport("ole32.dll")] static extern int CoInitializeEx(IntPtr reserved, uint model);

        static Guid CLSID_Encoder = new Guid("6ca50344-051a-4ded-9779-a43305165e35");
        static Guid IID_Transform = new Guid("bf94c121-5b05-4e6f-8000-ba598961414d");
        static Guid IID_CodecApi = new Guid("901db4c7-31ce-41a2-85dc-8fa0bf41b8da");
        static Guid MT_MAJOR = new Guid("48eba18e-f8c9-4687-bf11-0a74c9f96a8f"), MT_SUBTYPE = new Guid("f7e34c9a-42e8-4714-b74b-cb29d72c35e5");
        static Guid MT_BITRATE = new Guid("20332624-fb0d-4d9e-bd0d-cbf6786c102e"), MT_SIZE = new Guid("1652c33d-d6b2-4012-b834-72030849a37d");
        static Guid MT_RATE = new Guid("c459a2e8-3d2c-4e44-b132-fee5156c7bb0"), MT_ASPECT = new Guid("c6376a1e-8d0a-4027-be45-6d9a0ad39bb6");
        static Guid MT_INTERLACE = new Guid("e2724bb8-e676-4806-b4b2-a8d6efb44ccd"), MT_PROFILE = new Guid("ad76a80b-2d5c-4e0b-b375-64e520137036");
        static Guid MT_SEQ_HEADER = new Guid("3c036de7-3ad0-4c9e-9216-ee6d6ac21cb3"), MT_MATRIX = new Guid("3e23d450-2c75-4d25-a00e-b91670d12327");
        static Guid MT_RANGE = new Guid("c21b8ee5-b956-4071-8daf-325edf5cab11"), LOW_LATENCY = new Guid("9c27891a-ed7a-40e1-88e8-b22727a024ee");
        static Guid MT_STRIDE = new Guid("644b4e48-1e02-4516-b0eb-c01ca9d49ac6");
        static Guid Video = new Guid("73646976-0000-0010-8000-00aa00389b71"), FormatH264 = new Guid("34363248-0000-0010-8000-00aa00389b71");
        static Guid FormatNV12 = new Guid("3231564e-0000-0010-8000-00aa00389b71");
        const int NeedMoreInput = unchecked((int)0xC00D6D72), StreamChange = unchecked((int)0xC00D6D61);
        const int Fps = 25;

        IntPtr mft;
        readonly int w, h;
        byte[] nv12;
        bool provides;
        uint outSize;
        byte[] header; // (the SPS and PPS, when the first frame comes without them)
        bool sawHeader;
        readonly Stopwatch clock = Stopwatch.StartNew();
        public bool Fresh = true; // the next frame starts its stream (the viewer resets its decoder)

        public int Width { get { return w; } }
        public int Height { get { return h; } }
        public readonly int Bitrate;

        static bool started;

        // An encoder for w x h (even, at most 4096 x 2304) at `bitrate` bits a second; throws when Windows has none.
        public H264(int w, int h, int bitrate)
        {
            if (w < 64 || h < 64 || (w & 1) != 0 || (h & 1) != 0 || w > 4096 || h > 2304) throw new InvalidOperationException("a " + w + "x" + h + " screen isn't one the encoder takes");
            this.w = w; this.h = h; Bitrate = bitrate;
            try { Open(); }
            catch { Dispose(); throw; }
        }

        void Open()
        {
            CoInitializeEx(IntPtr.Zero, 0);
            if (!started) { Com.Check(MFStartup(0x00020070, 0), "Media Foundation didn't start"); started = true; }
            Com.Check(CoCreateInstance(ref CLSID_Encoder, IntPtr.Zero, 1, ref IID_Transform, out mft), "Windows has no H.264 encoder here");
            // Low latency: a frame out for each frame in (the encoder's attributes, and its codec settings too)
            IntPtr attrs;
            if (Com.Fn<GetPtrFn>(mft, 8)(mft, out attrs) >= 0 && attrs != IntPtr.Zero)
            {
                Com.Fn<SetU32Fn>(attrs, 21)(attrs, ref LOW_LATENCY, 1);
                Com.Release(ref attrs);
            }
            IntPtr codec = Com.QI(mft, IID_CodecApi);
            if (codec != IntPtr.Zero)
            {
                IntPtr v = Marshal.AllocHGlobal(24);
                try
                {
                    for (int i = 0; i < 24; i++) Marshal.WriteByte(v, i, 0);
                    Marshal.WriteInt16(v, 0, 11); // VT_BOOL
                    Marshal.WriteInt16(v, 8, -1); // VARIANT_TRUE
                    Com.Fn<SetValueFn>(codec, 9)(codec, ref LOW_LATENCY, v);
                }
                finally { Marshal.FreeHGlobal(v); Com.Release(ref codec); }
            }
            ulong size = ((ulong)(uint)w << 32) | (uint)h, rate = ((ulong)Fps << 32) | 1, square = (1UL << 32) | 1;
            IntPtr output = IntPtr.Zero, input = IntPtr.Zero;
            try
            {
                Com.Check(MFCreateMediaType(out output), "no media type");
                Com.Fn<SetGuidFn>(output, 24)(output, ref MT_MAJOR, ref Video);
                Com.Fn<SetGuidFn>(output, 24)(output, ref MT_SUBTYPE, ref FormatH264);
                Com.Fn<SetU32Fn>(output, 21)(output, ref MT_BITRATE, (uint)Bitrate);
                Com.Fn<SetU64Fn>(output, 22)(output, ref MT_SIZE, size);
                Com.Fn<SetU64Fn>(output, 22)(output, ref MT_RATE, rate);
                Com.Fn<SetU64Fn>(output, 22)(output, ref MT_ASPECT, square);
                Com.Fn<SetU32Fn>(output, 21)(output, ref MT_INTERLACE, 2); // progressive
                Com.Fn<SetU32Fn>(output, 21)(output, ref MT_PROFILE, 66); // Baseline: no B frames, every decoder
                Com.Fn<SetU32Fn>(output, 21)(output, ref MT_MATRIX, 1); // BT.709
                Com.Fn<SetU32Fn>(output, 21)(output, ref MT_RANGE, 2); // 16-235
                Com.Check(Com.Fn<SetTypeFn>(mft, 16)(mft, 0, output, 0), "the encoder refused the H.264 settings");
                Com.Check(MFCreateMediaType(out input), "no media type");
                Com.Fn<SetGuidFn>(input, 24)(input, ref MT_MAJOR, ref Video);
                Com.Fn<SetGuidFn>(input, 24)(input, ref MT_SUBTYPE, ref FormatNV12);
                Com.Fn<SetU64Fn>(input, 22)(input, ref MT_SIZE, size);
                Com.Fn<SetU64Fn>(input, 22)(input, ref MT_RATE, rate);
                Com.Fn<SetU64Fn>(input, 22)(input, ref MT_ASPECT, square);
                Com.Fn<SetU32Fn>(input, 21)(input, ref MT_INTERLACE, 2);
                Com.Fn<SetU32Fn>(input, 21)(input, ref MT_STRIDE, (uint)w);
                Com.Fn<SetU32Fn>(input, 21)(input, ref MT_MATRIX, 1);
                Com.Fn<SetU32Fn>(input, 21)(input, ref MT_RANGE, 2);
                Com.Check(Com.Fn<SetTypeFn>(mft, 15)(mft, 0, input, 0), "the encoder refused the picture's format");
            }
            finally { Com.Release(ref output); Com.Release(ref input); }
            OUTPUT_STREAM_INFO info;
            Com.Check(Com.Fn<OutInfoFn>(mft, 7)(mft, 0, out info), "no output stream info");
            provides = (info.Flags & 0x300) != 0; // PROVIDES_SAMPLES | CAN_PROVIDE_SAMPLES
            outSize = Math.Max(info.Size, (uint)(w * h * 3 / 2));
            Com.Fn<MessageFn>(mft, 23)(mft, 0x10000000, IntPtr.Zero); // NOTIFY_BEGIN_STREAMING
            Com.Fn<MessageFn>(mft, 23)(mft, 0x10000003, IntPtr.Zero); // NOTIFY_START_OF_STREAM
            nv12 = new byte[w * h * 3 / 2];
        }

        // The frame (0x00RRGGBB pixels, `stride` a row) as H.264 (Annex B: start codes), or null when none came out.
        public byte[] Encode(int[] px, int stride)
        {
            ToNv12(px, stride);
            IntPtr buffer = IntPtr.Zero, sample = IntPtr.Zero;
            try
            {
                Com.Check(MFCreateMemoryBuffer((uint)nv12.Length, out buffer), "no buffer");
                IntPtr data; uint max, cur;
                Com.Check(Com.Fn<LockFn>(buffer, 3)(buffer, out data, out max, out cur), "no buffer lock");
                Marshal.Copy(nv12, 0, data, nv12.Length);
                Com.Fn<NoArgsFn>(buffer, 4)(buffer);
                Com.Fn<SetLengthFn>(buffer, 6)(buffer, (uint)nv12.Length);
                Com.Check(MFCreateSample(out sample), "no sample");
                Com.Fn<AddBufferFn>(sample, 42)(sample, buffer);
                Com.Fn<SetTimeFn>(sample, 36)(sample, clock.ElapsedTicks * 10000000L / Stopwatch.Frequency);
                Com.Fn<SetTimeFn>(sample, 38)(sample, 10000000L / Fps);
                Com.Check(Com.Fn<InputFn>(mft, 24)(mft, 0, sample, 0), "the encoder took no frame");
            }
            finally { Com.Release(ref sample); Com.Release(ref buffer); }
            var outp = new MemoryStream();
            for (int i = 0; i < 8; i++)
            {
                IntPtr os = IntPtr.Zero;
                try
                {
                    if (!provides)
                    {
                        IntPtr ob;
                        Com.Check(MFCreateSample(out os), "no sample");
                        Com.Check(MFCreateMemoryBuffer(outSize, out ob), "no buffer");
                        Com.Fn<AddBufferFn>(os, 42)(os, ob);
                        Com.Release(ref ob);
                    }
                    var db = new OUTPUT_DATA_BUFFER { Sample = os };
                    uint status;
                    int hr = Com.Fn<OutputFn>(mft, 25)(mft, 0, 1, ref db, out status);
                    if (db.Events != IntPtr.Zero) Com.Release(ref db.Events);
                    if (provides && db.Sample != IntPtr.Zero) os = db.Sample;
                    if (hr == NeedMoreInput) break;
                    if (hr == StreamChange) { Renegotiate(); continue; }
                    Com.Check(hr, "the encoder gave nothing");
                    IntPtr whole;
                    Com.Check(Com.Fn<GetPtrFn>(os, 41)(os, out whole), "no output buffer");
                    try
                    {
                        IntPtr data; uint max, cur;
                        Com.Check(Com.Fn<LockFn>(whole, 3)(whole, out data, out max, out cur), "no output lock");
                        var bytes = new byte[cur];
                        Marshal.Copy(data, bytes, 0, (int)cur);
                        Com.Fn<NoArgsFn>(whole, 4)(whole);
                        outp.Write(bytes, 0, bytes.Length);
                    }
                    finally { Com.Release(ref whole); }
                }
                finally { Com.Release(ref os); }
            }
            if (outp.Length == 0) return null;
            byte[] frame = outp.ToArray();
            if (!sawHeader)
            {
                if (HasNal(frame, 7)) sawHeader = true;
                else
                {
                    if (header == null) header = SequenceHeader();
                    if (header != null && header.Length > 0)
                    {
                        var joined = new byte[header.Length + frame.Length];
                        Buffer.BlockCopy(header, 0, joined, 0, header.Length);
                        Buffer.BlockCopy(frame, 0, joined, header.Length, frame.Length);
                        frame = joined;
                        sawHeader = true;
                    }
                }
            }
            return frame;
        }

        void Renegotiate()
        {
            IntPtr t;
            if (Com.Fn<AvailTypeFn>(mft, 14)(mft, 0, 0, out t) < 0) throw new InvalidOperationException("the encoder changed its output and offered none");
            try { Com.Check(Com.Fn<SetTypeFn>(mft, 16)(mft, 0, t, 0), "the encoder's new output"); }
            finally { Com.Release(ref t); }
        }

        // MF_MT_MPEG_SEQUENCE_HEADER of the output type (Annex B SPS + PPS), or null.
        byte[] SequenceHeader()
        {
            IntPtr t;
            if (Com.Fn<GetTypeFn>(mft, 18)(mft, 0, out t) < 0) return null;
            try
            {
                uint size;
                if (Com.Fn<BlobSizeFn>(t, 14)(t, ref MT_SEQ_HEADER, out size) < 0 || size == 0 || size > 4096) return null;
                var b = new byte[size];
                uint got;
                return Com.Fn<BlobFn>(t, 15)(t, ref MT_SEQ_HEADER, b, size, out got) < 0 ? null : b;
            }
            finally { Com.Release(ref t); }
        }

        // Whether the stream has a NAL unit of that type (7: SPS, 5: IDR slice).
        public static bool HasNal(byte[] b, int type)
        {
            for (int i = 0; i + 3 < b.Length; i++)
                if (b[i] == 0 && b[i + 1] == 0 && b[i + 2] == 1 && (b[i + 3] & 0x1F) == type) return true;
            return false;
        }

        // BGRX pixels to NV12 (BT.709, 16-235): a row pair at a time, on every core.
        void ToNv12(int[] px, int stride)
        {
            int ww = w, hh = h, ySize = w * h;
            byte[] o = nv12;
            Parallel.For(0, hh / 2, j =>
            {
                int y0 = 2 * j, r0 = y0 * stride, r1 = r0 + stride, uv = ySize + j * ww;
                for (int x = 0; x < ww; x += 2)
                {
                    int p00 = px[r0 + x], p01 = px[r0 + x + 1], p10 = px[r1 + x], p11 = px[r1 + x + 1];
                    int R = 0, G = 0, B = 0;
                    o[y0 * ww + x] = Luma(p00, ref R, ref G, ref B);
                    o[y0 * ww + x + 1] = Luma(p01, ref R, ref G, ref B);
                    o[(y0 + 1) * ww + x] = Luma(p10, ref R, ref G, ref B);
                    o[(y0 + 1) * ww + x + 1] = Luma(p11, ref R, ref G, ref B);
                    R >>= 2; G >>= 2; B >>= 2;
                    o[uv + x] = (byte)(((-26 * R - 87 * G + 112 * B + 128) >> 8) + 128);
                    o[uv + x + 1] = (byte)(((112 * R - 102 * G - 10 * B + 128) >> 8) + 128);
                }
            });
        }

        static byte Luma(int p, ref int R, ref int G, ref int B)
        {
            int r = (p >> 16) & 255, g = (p >> 8) & 255, b = p & 255;
            R += r; G += g; B += b;
            return (byte)(((47 * r + 157 * g + 16 * b + 128) >> 8) + 16);
        }

        public void Dispose()
        {
            if (mft != IntPtr.Zero)
            {
                try { Com.Fn<MessageFn>(mft, 23)(mft, 0x10000001, IntPtr.Zero); } catch { } // NOTIFY_END_STREAMING (best effort)
                Com.Release(ref mft);
            }
        }
    }
}
