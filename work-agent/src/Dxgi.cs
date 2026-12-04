// The screen through the graphics card (the agent 1.4, Beam 1.50, #9 "a faster picture"): Windows' Desktop Duplication
// (DXGI 1.2, Windows 8 and later) hands over each screen's picture only when something on it changed, already in the
// graphics card's memory: a copy to a staging texture and one read, instead of GDI's whole-screen BitBlt every frame
// (with CAPTUREBLT it waits on the compositor). Every screen of every graphics card attached to the desktop, each
// written where it sits in the virtual screen. Anything it can't do (a Remote Desktop session, a rotated screen, a
// driver without it, the sign-in desktop where Windows refuses) throws: the helper goes on with GDI. Plain COM through
// the vtables (csc and .NET Framework, no SharpDX).
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

namespace BeamWork
{
    static class Com
    {
        // A COM method by its place in the object's vtable (IUnknown's three first).
        public static T Fn<T>(IntPtr obj, int slot) where T : class
        {
            IntPtr vtbl = Marshal.ReadIntPtr(obj);
            return (T)(object)Marshal.GetDelegateForFunctionPointer(Marshal.ReadIntPtr(vtbl, slot * IntPtr.Size), typeof(T));
        }
        public static void Release(ref IntPtr p) { if (p != IntPtr.Zero) { Marshal.Release(p); p = IntPtr.Zero; } }
        public static IntPtr QI(IntPtr p, Guid iid) { IntPtr r; return Marshal.QueryInterface(p, ref iid, out r) < 0 ? IntPtr.Zero : r; }
        public static void Check(int hr, string what) { if (hr < 0) throw new COMException(what + " (0x" + hr.ToString("X8") + ")", hr); }
    }

    sealed class DxgiLost : Exception { public DxgiLost(string m) : base(m) { } }

    sealed class Dxgi : IDisposable
    {
        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        struct OUTPUT_DESC { [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string DeviceName; public int Left, Top, Right, Bottom; public int Attached; public int Rotation; public IntPtr Monitor; }
        [StructLayout(LayoutKind.Sequential)]
        struct OUTDUPL_DESC { public uint Width, Height, RefreshNum, RefreshDen; public int Format, ScanlineOrdering, Scaling, Rotation, InSystemMemory; }
        [StructLayout(LayoutKind.Sequential)]
        struct FRAME_INFO { public long LastPresentTime, LastMouseUpdateTime; public uint AccumulatedFrames; public int RectsCoalesced, ProtectedContentMaskedOut, PointerX, PointerY, PointerVisible; public uint TotalMetadataBufferSize, PointerShapeBufferSize; }
        [StructLayout(LayoutKind.Sequential)]
        struct TEXTURE2D_DESC { public uint Width, Height, MipLevels, ArraySize; public int Format; public uint SampleCount, SampleQuality; public int Usage; public uint BindFlags, CPUAccessFlags, MiscFlags; }
        [StructLayout(LayoutKind.Sequential)]
        struct MAPPED_SUBRESOURCE { public IntPtr Data; public uint RowPitch, DepthPitch; }
        [StructLayout(LayoutKind.Sequential)]
        struct MAPPED_RECT { public int Pitch; public IntPtr Bits; }

        [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int EnumAdapters1Fn(IntPtr self, uint i, out IntPtr adapter);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int EnumOutputsFn(IntPtr self, uint i, out IntPtr output);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int OutputDescFn(IntPtr self, out OUTPUT_DESC desc);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int DuplicateOutputFn(IntPtr self, IntPtr device, out IntPtr dup);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate void DuplDescFn(IntPtr self, out OUTDUPL_DESC desc);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int AcquireFn(IntPtr self, uint timeoutMs, out FRAME_INFO info, out IntPtr resource);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int MapDesktopFn(IntPtr self, out MAPPED_RECT rect);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int NoArgsFn(IntPtr self);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int CreateTexture2DFn(IntPtr self, ref TEXTURE2D_DESC desc, IntPtr initial, out IntPtr texture);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate void CopyResourceFn(IntPtr self, IntPtr dst, IntPtr src);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int MapFn(IntPtr self, IntPtr resource, uint sub, int type, uint flags, out MAPPED_SUBRESOURCE mapped);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate void UnmapFn(IntPtr self, IntPtr resource, uint sub);

        [DllImport("dxgi.dll")] static extern int CreateDXGIFactory1(ref Guid riid, out IntPtr factory);
        [DllImport("d3d11.dll")] static extern int D3D11CreateDevice(IntPtr adapter, int driverType, IntPtr software, uint flags, IntPtr levels, uint count, uint sdk, out IntPtr device, out int level, out IntPtr context);

        static readonly Guid IID_Factory1 = new Guid("770aae78-f26f-4dba-a829-253c83d1b387");
        static readonly Guid IID_Output1 = new Guid("00cddea8-939b-4b83-a340-a685226666cc");
        static readonly Guid IID_Texture2D = new Guid("6f15aaf2-d208-4e89-9ab4-489535d34f9c");
        const int WaitTimeout = unchecked((int)0x887A0027), AccessLost = unchecked((int)0x887A0026), NotFound = unchecked((int)0x887A0002);

        sealed class Screen
        {
            public IntPtr Device, Context, Dup, Staging;
            public int X, Y, W, H;
            public bool InSystemMemory;
            public AcquireFn Acquire; public NoArgsFn ReleaseFrame;
            public CopyResourceFn Copy; public MapFn Map; public UnmapFn Unmap;
        }
        readonly List<Screen> screens = new List<Screen>();

        // The screens making up the virtual screen at (vx, vy), vw x vh; throws when any can't be duplicated.
        public Dxgi(int vx, int vy, int vw, int vh)
        {
            try { Open(vx, vy, vw, vh); }
            catch { Dispose(); throw; }
        }

        void Open(int vx, int vy, int vw, int vh)
        {
            IntPtr factory;
            var iid = IID_Factory1;
            Com.Check(CreateDXGIFactory1(ref iid, out factory), "no DXGI factory");
            try
            {
                var enumAdapters = Com.Fn<EnumAdapters1Fn>(factory, 12);
                for (uint a = 0; a < 16; a++)
                {
                    IntPtr adapter;
                    int hr = enumAdapters(factory, a, out adapter);
                    if (hr == NotFound) break;
                    Com.Check(hr, "no graphics adapter");
                    try { OpenAdapter(adapter, vx, vy, vw, vh); }
                    finally { Com.Release(ref adapter); }
                }
            }
            finally { Com.Release(ref factory); }
            if (screens.Count == 0) throw new InvalidOperationException("no screen to duplicate");
            long covered = 0;
            foreach (var s in screens) covered += (long)s.W * s.H;
            if (covered < (long)vw * vh) throw new InvalidOperationException("part of the screen isn't on a duplicated output");
        }

        void OpenAdapter(IntPtr adapter, int vx, int vy, int vw, int vh)
        {
            var enumOutputs = Com.Fn<EnumOutputsFn>(adapter, 7);
            IntPtr device = IntPtr.Zero, context = IntPtr.Zero;
            for (uint o = 0; o < 16; o++)
            {
                IntPtr output;
                int hr = enumOutputs(adapter, o, out output);
                if (hr == NotFound) break;
                Com.Check(hr, "no output");
                IntPtr output1 = IntPtr.Zero;
                try
                {
                    OUTPUT_DESC desc;
                    Com.Check(Com.Fn<OutputDescFn>(output, 7)(output, out desc), "no output description");
                    if (desc.Attached == 0) continue;
                    if (desc.Rotation != 0 && desc.Rotation != 1) throw new InvalidOperationException("a rotated screen");
                    if (device == IntPtr.Zero)
                    {
                        int level;
                        Com.Check(D3D11CreateDevice(adapter, 0, IntPtr.Zero, 0x20, IntPtr.Zero, 0, 7, out device, out level, out context), "no Direct3D 11 device");
                    }
                    output1 = Com.QI(output, IID_Output1);
                    if (output1 == IntPtr.Zero) throw new InvalidOperationException("DXGI 1.2 isn't there");
                    IntPtr dup;
                    Com.Check(Com.Fn<DuplicateOutputFn>(output1, 22)(output1, device, out dup), "Windows didn't duplicate the screen");
                    var s = new Screen { Device = device, Context = context, Dup = dup };
                    Marshal.AddRef(device); Marshal.AddRef(context);
                    screens.Add(s);
                    OUTDUPL_DESC dd;
                    Com.Fn<DuplDescFn>(dup, 7)(dup, out dd);
                    s.X = desc.Left - vx; s.Y = desc.Top - vy; s.W = (int)dd.Width; s.H = (int)dd.Height;
                    s.InSystemMemory = dd.InSystemMemory != 0;
                    if (s.X < 0 || s.Y < 0 || s.X + s.W > vw || s.Y + s.H > vh) throw new InvalidOperationException("a screen outside the virtual screen");
                    s.Acquire = Com.Fn<AcquireFn>(dup, 8);
                    s.ReleaseFrame = Com.Fn<NoArgsFn>(dup, 14);
                    s.Copy = Com.Fn<CopyResourceFn>(context, 47);
                    s.Map = Com.Fn<MapFn>(context, 14);
                    s.Unmap = Com.Fn<UnmapFn>(context, 15);
                    if (!s.InSystemMemory)
                    {
                        var td = new TEXTURE2D_DESC { Width = (uint)s.W, Height = (uint)s.H, MipLevels = 1, ArraySize = 1, Format = 87, SampleCount = 1, Usage = 3, CPUAccessFlags = 0x20000 };
                        IntPtr staging;
                        Com.Check(Com.Fn<CreateTexture2DFn>(device, 5)(device, ref td, IntPtr.Zero, out staging), "no staging texture");
                        s.Staging = staging;
                    }
                }
                finally { Com.Release(ref output1); Com.Release(ref output); }
            }
            Com.Release(ref context);
            Com.Release(ref device);
        }

        // What changed since the last call into `px` (the virtual screen, `width` pixels a row): true when any did.
        // DxgiLost: the desktop switched or the display changed (open a new one, or go on with GDI).
        public bool Grab(int[] px, int width)
        {
            bool changed = false;
            foreach (var s in screens)
            {
                FRAME_INFO info;
                IntPtr resource;
                int hr = s.Acquire(s.Dup, 0, out info, out resource);
                if (hr == WaitTimeout) continue;
                if (hr == AccessLost) throw new DxgiLost("the screen's duplication was lost (a desktop switch or a display change)");
                Com.Check(hr, "no frame");
                try
                {
                    if (info.AccumulatedFrames == 0 && info.LastPresentTime == 0) continue; // (only the pointer moved)
                    if (s.InSystemMemory)
                    {
                        MAPPED_RECT r;
                        Com.Check(Com.Fn<MapDesktopFn>(s.Dup, 12)(s.Dup, out r), "no mapped desktop");
                        try { Rows(r.Bits, r.Pitch, s, px, width); }
                        finally { Com.Fn<NoArgsFn>(s.Dup, 13)(s.Dup); }
                    }
                    else
                    {
                        IntPtr tex = Com.QI(resource, IID_Texture2D);
                        if (tex == IntPtr.Zero) throw new DxgiLost("the frame isn't a texture");
                        try { s.Copy(s.Context, s.Staging, tex); }
                        finally { Com.Release(ref tex); }
                        MAPPED_SUBRESOURCE m;
                        Com.Check(s.Map(s.Context, s.Staging, 0, 1, 0, out m), "the frame couldn't be read");
                        try { Rows(m.Data, (int)m.RowPitch, s, px, width); }
                        finally { s.Unmap(s.Context, s.Staging, 0); }
                    }
                    changed = true;
                }
                finally
                {
                    Com.Release(ref resource);
                    s.ReleaseFrame(s.Dup);
                }
            }
            return changed;
        }

        static void Rows(IntPtr bits, int pitch, Screen s, int[] px, int width)
        {
            for (int y = 0; y < s.H; y++) Marshal.Copy(bits + y * pitch, px, (s.Y + y) * width + s.X, s.W);
        }

        public void Dispose()
        {
            foreach (var s in screens)
            {
                Com.Release(ref s.Staging);
                Com.Release(ref s.Dup);
                Com.Release(ref s.Context);
                Com.Release(ref s.Device);
            }
            screens.Clear();
        }
    }
}
