using System;
using System.Collections.Generic;
using System.Collections.Specialized;
using System.Diagnostics;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using TYPEATTR = System.Runtime.InteropServices.ComTypes.TYPEATTR;
using FUNCDESC = System.Runtime.InteropServices.ComTypes.FUNCDESC;
using INVOKEKIND = System.Runtime.InteropServices.ComTypes.INVOKEKIND;

namespace TermDesk.RdpPrototype
{
    internal static class Wire
    {
        private static readonly object OutputLock = new object();
        internal const int MaximumLine = 32768;

        internal static void Send(object value)
        {
            lock (OutputLock)
            {
                try { Console.Out.WriteLine(new JavaScriptSerializer().Serialize(value)); Console.Out.Flush(); }
                catch { Environment.Exit(0); }
            }
        }

        internal static void State(string state, string code)
        {
            Send(new { type = "state", state = state, code = code });
        }

        // ReadLine would allocate an unbounded string before validation.
        internal static string ReadLine()
        {
            StringBuilder value = new StringBuilder();
            for (;;)
            {
                int next = Console.In.Read();
                if (next < 0) return null; // A truncated final packet is not a command.
                if (next == '\n') return value.ToString().TrimEnd('\r');
                if (value.Length >= MaximumLine) throw new InvalidDataException();
                value.Append((char)next);
            }
        }

        internal static Dictionary<string, object> Parse(string line)
        {
            JavaScriptSerializer json = new JavaScriptSerializer { MaxJsonLength = MaximumLine, RecursionLimit = 8 };
            Dictionary<string, object> value = json.DeserializeObject(line) as Dictionary<string, object>;
            if (value == null) throw new InvalidDataException();
            return value;
        }

        internal static string Text(Dictionary<string, object> value, string name, int maximum, bool empty)
        {
            object raw;
            if (!value.TryGetValue(name, out raw) || !(raw is string)) throw new InvalidDataException();
            string text = (string)raw;
            if (text.Length > maximum || (!empty && text.Trim().Length == 0)) throw new InvalidDataException();
            if (name != "password") foreach (char character in text) if (char.IsControl(character)) throw new InvalidDataException();
            return text;
        }

        internal static int Integer(Dictionary<string, object> value, string name, int minimum, int maximum)
        {
            object raw;
            if (!value.TryGetValue(name, out raw) || !(raw is int || raw is long || raw is decimal || raw is double)) throw new InvalidDataException();
            decimal number = Convert.ToDecimal(raw, CultureInfo.InvariantCulture);
            if (number != Decimal.Truncate(number) || number < minimum || number > maximum) throw new InvalidDataException();
            return (int)number;
        }

        internal static bool Boolean(Dictionary<string, object> value, string name)
        {
            object raw;
            if (!value.TryGetValue(name, out raw) || !(raw is bool)) throw new InvalidDataException();
            return (bool)raw;
        }

        internal static Rectangle Rect(Dictionary<string, object> value)
        {
            object raw;
            if (!value.TryGetValue("rect", out raw)) throw new InvalidDataException();
            return ReadRect(raw);
        }

        private static Rectangle ReadRect(object raw)
        {
            Dictionary<string, object> rectangle = raw as Dictionary<string, object>;
            if (rectangle == null) throw new InvalidDataException();
            return new Rectangle(Integer(rectangle, "x", 0, 32768), Integer(rectangle, "y", 0, 32768), Integer(rectangle, "width", 1, 8192), Integer(rectangle, "height", 1, 8192));
        }
    }

    internal sealed class NativeFailure : Exception
    {
        internal readonly string Code;
        internal NativeFailure(string code) { Code = code; }
    }

    internal static class Native
    {
        internal const int WsChild = 0x40000000, WsPopup = unchecked((int)0x80000000), WsClipChildren = 0x02000000, WsClipSiblings = 0x04000000;
        internal const uint GaRoot = 2;
        internal const int WsExToolWindow = 0x80, WsExAppWindow = 0x40000;
        internal const uint GwOwner = 4, GwPrevious = 3;
        [DllImport("user32.dll")] internal static extern IntPtr GetWindow(IntPtr handle, uint command);
        [DllImport("user32.dll", EntryPoint = "SetWindowLongPtrW")] private static extern IntPtr SetWindowLongPtr(IntPtr window, int index, IntPtr value);
        [DllImport("user32.dll", EntryPoint = "GetWindowLongW")] private static extern int GetWindowLong(IntPtr window, int index);
        internal static bool IsTopmost(IntPtr window) { return (GetWindowLong(window, -20) & 8) != 0; }

        internal static void BindOwner(IntPtr window, IntPtr owner)
        {
            // WinForms may have installed a hidden taskbar owner. Use only
            // the workspace HWND authenticated at process startup.
            const int GwlpHwndParent = -8;
            if (GetWindow(window, GwOwner) != owner) SetWindowLongPtr(window, GwlpHwndParent, owner);
            if (GetWindow(window, GwOwner) != owner) throw new NativeFailure("parent-owner-unavailable");
        }
        [DllImport("user32.dll")] private static extern bool ClientToScreen(IntPtr window, ref NativePoint point);
        [DllImport("user32.dll")] private static extern bool GetClientRect(IntPtr window, out NativeRect rect);
        [StructLayout(LayoutKind.Sequential)] private struct NativeRect { internal int Left, Top, Right, Bottom; }

        internal static DesktopSurface Placement(IntPtr owner, Rectangle rect, bool visible, bool locked, bool covered)
        {
            NativeRect client;
            NativePoint origin = new NativePoint();
            if (!visible || locked || !IsWindowVisible(owner) || IsIconic(owner) ||
                !GetClientRect(owner, out client) || !ClientToScreen(owner, ref origin)) return new DesktopSurface();
            return DesktopSurface.Place(visible, locked, true, covered, origin.X, origin.Y,
                client.Right, client.Bottom, rect.X, rect.Y, rect.Width, rect.Height);
        }

        [DllImport("user32.dll")] internal static extern bool IsWindow(IntPtr window);
        [DllImport("user32.dll")] internal static extern bool ShowWindow(IntPtr window, int command);
        [DllImport("user32.dll")] internal static extern bool IsWindowVisible(IntPtr window);
        internal const uint SwpNoSize = 1, SwpNoMove = 2, SwpNoActivate = 16, SwpNoOwnerZOrder = 512;
        [DllImport("user32.dll", SetLastError = true)] internal static extern bool SetWindowPos(IntPtr window, IntPtr insertAfter, int x, int y, int width, int height, uint flags);
        [DllImport("user32.dll")] internal static extern bool IsWindowEnabled(IntPtr window);
        [DllImport("user32.dll")] internal static extern bool IsIconic(IntPtr window);
        [DllImport("user32.dll")] internal static extern bool IsChild(IntPtr parent, IntPtr child);
        [DllImport("user32.dll")] internal static extern IntPtr GetAncestor(IntPtr window, uint flags);
        [DllImport("user32.dll")] internal static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")] internal static extern bool SetForegroundWindow(IntPtr window);
        [DllImport("user32.dll")] internal static extern IntPtr GetFocus();
        [DllImport("user32.dll")] internal static extern IntPtr SetFocus(IntPtr window);
        [DllImport("user32.dll")] internal static extern uint GetClipboardSequenceNumber();
        [DllImport("user32.dll")] internal static extern bool IsClipboardFormatAvailable(uint format);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] internal static extern uint RegisterClipboardFormat(string name);
        [DllImport("user32.dll")] internal static extern IntPtr GetClipboardOwner();
        [DllImport("kernel32.dll")] internal static extern uint GetCurrentProcessId();
        [DllImport("user32.dll")] internal static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
        [DllImport("user32.dll")] internal static extern IntPtr GetWindowDpiAwarenessContext(IntPtr window);
        [DllImport("user32.dll", SetLastError = true)] internal static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
        [DllImport("user32.dll")] internal static extern bool AreDpiAwarenessContextsEqual(IntPtr first, IntPtr second);
        [DllImport("user32.dll")] private static extern bool GetCursorInfo(ref CursorInfo info);
        [DllImport("user32.dll")] private static extern IntPtr WindowFromPoint(NativePoint point);
        [DllImport("user32.dll")] private static extern bool GetCursorPos(out NativePoint point);
        [DllImport("user32.dll")] private static extern bool ScreenToClient(IntPtr window, ref NativePoint point);
        [DllImport("user32.dll")] internal static extern IntPtr SendMessage(IntPtr window, int message, IntPtr wParam, IntPtr lParam);
        [DllImport("user32.dll")] internal static extern bool PostMessage(IntPtr window, int message, IntPtr wParam, IntPtr lParam);
        internal delegate bool EnumWindow(IntPtr window, IntPtr parameter);
        [DllImport("user32.dll")] internal static extern bool EnumThreadWindows(uint thread, EnumWindow callback, IntPtr parameter);
        [DllImport("kernel32.dll")] internal static extern uint GetCurrentThreadId();
        [DllImport("kernel32.dll", SetLastError = true)] private static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint process);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] private static extern bool Process32First(IntPtr snapshot, ref ProcessEntry entry);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] private static extern bool Process32Next(IntPtr snapshot, ref ProcessEntry entry);
        [DllImport("kernel32.dll")] private static extern bool CloseHandle(IntPtr handle);

        [StructLayout(LayoutKind.Sequential)] private struct NativePoint { internal int X, Y; }

        [StructLayout(LayoutKind.Sequential)]
        private struct CursorInfo
        {
            internal int Size, Flags;
            internal IntPtr Cursor;
            internal NativePoint Position;
        }

        internal static IntPtr DesktopCursor(IntPtr desktop)
        {
            CursorInfo info = new CursorInfo { Size = Marshal.SizeOf(typeof(CursorInfo)) };
            if (!GetCursorInfo(ref info) || (info.Flags & 1) == 0) return IntPtr.Zero;
            IntPtr hit = WindowFromPoint(info.Position);
            return hit == desktop || IsChild(desktop, hit) ? info.Cursor : IntPtr.Zero;
        }

        internal static IntPtr ClientCursorPosition(IntPtr window, IntPtr fallback)
        {
            NativePoint point;
            if (!GetCursorPos(out point) || !ScreenToClient(window, ref point)) return fallback;
            return new IntPtr(unchecked((int)(((uint)(ushort)point.Y << 16) | (ushort)point.X)));
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct ProcessEntry
        {
            internal uint Size, Usage, ProcessId;
            internal UIntPtr DefaultHeapId;
            internal uint ModuleId, Threads, ParentProcessId;
            internal int Priority;
            internal uint Flags;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] internal string Executable;
        }

        internal static IntPtr ParentHandle(string text)
        {
            if (text.StartsWith("0x", StringComparison.OrdinalIgnoreCase)) text = text.Substring(2);
            ulong raw;
            if (text.Length == 0 || text.Length > 16 || !UInt64.TryParse(text, NumberStyles.AllowHexSpecifier, CultureInfo.InvariantCulture, out raw) || raw == 0) throw new NativeFailure("invalid-parent-handle");
            IntPtr handle = new IntPtr(unchecked((long)raw));
            uint owner;
            if (!IsWindow(handle) || GetAncestor(handle, GaRoot) != handle) throw new NativeFailure("invalid-parent-handle");
            GetWindowThreadProcessId(handle, out owner);
            IntPtr snapshot = CreateToolhelp32Snapshot(2, 0);
            if (snapshot == new IntPtr(-1)) throw new NativeFailure("parent-owner-unavailable");
            uint parent = 0;
            try
            {
                ProcessEntry entry = new ProcessEntry { Size = (uint)Marshal.SizeOf(typeof(ProcessEntry)) };
                if (Process32First(snapshot, ref entry)) do { if (entry.ProcessId == (uint)Process.GetCurrentProcess().Id) { parent = entry.ParentProcessId; break; } } while (Process32Next(snapshot, ref entry));
            }
            finally { CloseHandle(snapshot); }
            if (parent == 0 || parent != owner) throw new NativeFailure("parent-owner-mismatch");
            return handle;
        }
    }

    // Resolve the real registered type library's vtable offsets instead of guessing
    // method order or using IDispatch for non-scriptable password interfaces.
    internal sealed class ComVtable : IDisposable
    {
        private readonly ITypeLib library;
        [DllImport("oleaut32.dll", CharSet = CharSet.Unicode, PreserveSig = false)] private static extern void LoadTypeLibEx(string file, int registration, out ITypeLib library);
        [DllImport("oleaut32.dll")] private static extern int VariantClear(IntPtr value);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int PutString(IntPtr self, IntPtr value);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int PutBoolean(IntPtr self, [MarshalAs(UnmanagedType.VariantBool)] bool value);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int PutHandle(IntPtr self, IntPtr value);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int PutVariant(IntPtr self, IntPtr name, IntPtr value);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int SendKeyArray(IntPtr self, int count, IntPtr up, IntPtr data);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int GetPointer(IntPtr self, out IntPtr value);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int GetBoolean(IntPtr self, out short value);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int InvokeNoArguments(IntPtr self);
        private readonly object control;

        internal ComVtable(object value)
        {
            control = value;
            LoadTypeLibEx(Path.Combine(Environment.SystemDirectory, "mstscax.dll"), 2, out library);
        }

        private IntPtr Function(string interfaceName, string member, INVOKEKIND kind, int parameters, out IntPtr instance)
        {
            return Function(interfaceName, member, kind, parameters, out instance, IntPtr.Zero);
        }

        private IntPtr Function(string interfaceName, string member, INVOKEKIND kind, int parameters, out IntPtr instance, IntPtr target)
        {
            instance = IntPtr.Zero;
            for (int index = 0; index < library.GetTypeInfoCount(); index++)
            {
                string name, documentation, helpFile; int helpContext;
                library.GetDocumentation(index, out name, out documentation, out helpContext, out helpFile);
                if (!String.Equals(name, interfaceName, StringComparison.OrdinalIgnoreCase)) continue;
                ITypeInfo info; library.GetTypeInfo(index, out info);
                IntPtr attributePointer = IntPtr.Zero;
                try
                {
                    info.GetTypeAttr(out attributePointer);
                    TYPEATTR attribute = (TYPEATTR)Marshal.PtrToStructure(attributePointer, typeof(TYPEATTR));
                    for (int functionIndex = 0; functionIndex < attribute.cFuncs; functionIndex++)
                    {
                        IntPtr descriptorPointer; info.GetFuncDesc(functionIndex, out descriptorPointer);
                        try
                        {
                            FUNCDESC descriptor = (FUNCDESC)Marshal.PtrToStructure(descriptorPointer, typeof(FUNCDESC));
                            string[] names = new string[1]; int count; info.GetNames(descriptor.memid, names, 1, out count);
                            if (count == 0 || !String.Equals(names[0], member, StringComparison.OrdinalIgnoreCase) || descriptor.invkind != kind || descriptor.cParams != parameters) continue;
                            IntPtr unknown = target == IntPtr.Zero ? Marshal.GetIUnknownForObject(control) : target;
                            if (target != IntPtr.Zero) Marshal.AddRef(unknown);
                            try { Marshal.ThrowExceptionForHR(Marshal.QueryInterface(unknown, ref attribute.guid, out instance)); }
                            finally { Marshal.Release(unknown); }
                            return Marshal.ReadIntPtr(Marshal.ReadIntPtr(instance), descriptor.oVft);
                        }
                        finally { info.ReleaseFuncDesc(descriptorPointer); }
                    }
                }
                finally { if (attributePointer != IntPtr.Zero) info.ReleaseTypeAttr(attributePointer); Marshal.ReleaseComObject(info); }
            }
            throw new NativeFailure("unavailable-com-interface");
        }

        internal void Password(string value)
        {
            IntPtr instance, password = Marshal.StringToBSTR(value);
            try
            {
                IntPtr function = Function("IMsTscNonScriptable", "ClearTextPassword", INVOKEKIND.INVOKE_PROPERTYPUT, 1, out instance);
                try { Marshal.ThrowExceptionForHR(((PutString)Marshal.GetDelegateForFunctionPointer(function, typeof(PutString)))(instance, password)); }
                finally { Marshal.Release(instance); }
            }
            finally { Marshal.ZeroFreeBSTR(password); }
        }

        internal void Boolean(string interfaceName, string member, bool value)
        {
            IntPtr instance;
            IntPtr function = Function(interfaceName, member, INVOKEKIND.INVOKE_PROPERTYPUT, 1, out instance);
            try { Marshal.ThrowExceptionForHR(((PutBoolean)Marshal.GetDelegateForFunctionPointer(function, typeof(PutBoolean)))(instance, value)); }
            finally { Marshal.Release(instance); }
        }

        internal void Parent(IntPtr parent)
        {
            IntPtr instance;
            IntPtr function = Function("IMsRdpClientNonScriptable2", "UIParentWindowHandle", INVOKEKIND.INVOKE_PROPERTYPUT, 1, out instance);
            try { Marshal.ThrowExceptionForHR(((PutHandle)Marshal.GetDelegateForFunctionPointer(function, typeof(PutHandle)))(instance, parent)); }
            finally { Marshal.Release(instance); }
        }

        internal bool Extended(string property, bool value)
        {
            IntPtr instance = IntPtr.Zero, name = IntPtr.Zero, variant = IntPtr.Zero;
            try
            {
                IntPtr function = Function("IMsRdpExtendedSettings", "Property", INVOKEKIND.INVOKE_PROPERTYPUT, 2, out instance);
                name = Marshal.StringToBSTR(property); int variantSize = IntPtr.Size == 8 ? 24 : 16; variant = Marshal.AllocCoTaskMem(variantSize);
                for (int index = 0; index < variantSize; index++) Marshal.WriteByte(variant, index, 0);
                Marshal.GetNativeVariantForObject(value, variant);
                Marshal.ThrowExceptionForHR(((PutVariant)Marshal.GetDelegateForFunctionPointer(function, typeof(PutVariant)))(instance, name, variant));
                return true;
            }
            catch { return false; }
            finally { if (variant != IntPtr.Zero) { VariantClear(variant); Marshal.FreeCoTaskMem(variant); } if (name != IntPtr.Zero) Marshal.FreeBSTR(name); if (instance != IntPtr.Zero) Marshal.Release(instance); }
        }

        internal void Keys(int[] data, bool[] up)
        {
            if (data.Length == 0 || data.Length != up.Length || data.Length > 20) throw new InvalidDataException();
            IntPtr instance;
            IntPtr function = Function("IMsRdpClientNonScriptable", "SendKeys", INVOKEKIND.INVOKE_FUNC, 3, out instance);
            IntPtr keys = Marshal.AllocCoTaskMem(data.Length * 4), states = Marshal.AllocCoTaskMem(data.Length * 2);
            try
            {
                Marshal.Copy(data, 0, keys, data.Length);
                for (int index = 0; index < up.Length; index++) Marshal.WriteInt16(states, index * 2, up[index] ? (short)-1 : (short)0);
                Marshal.ThrowExceptionForHR(((SendKeyArray)Marshal.GetDelegateForFunctionPointer(function, typeof(SendKeyArray)))(instance, data.Length, states, keys));
            }
            finally { Marshal.FreeCoTaskMem(keys); Marshal.FreeCoTaskMem(states); Marshal.Release(instance); }
        }

        private IntPtr ClipboardPointer()
        {
            IntPtr instance, clipboard;
            IntPtr function = Function("IMsRdpClientNonScriptable7", "Clipboard", INVOKEKIND.INVOKE_PROPERTYGET, 1, out instance);
            try
            {
                Marshal.ThrowExceptionForHR(((GetPointer)Marshal.GetDelegateForFunctionPointer(function, typeof(GetPointer)))(instance, out clipboard));
                if (clipboard == IntPtr.Zero) throw new NativeFailure("clipboard-unavailable");
                return clipboard;
            }
            finally { Marshal.Release(instance); }
        }

        internal bool ClipboardAvailable()
        {
            IntPtr clipboard = IntPtr.Zero;
            try { clipboard = ClipboardPointer(); return true; }
            catch { return false; }
            finally { if (clipboard != IntPtr.Zero) Marshal.Release(clipboard); }
        }

        internal bool SyncClipboard(bool toRemote)
        {
            IntPtr clipboard = ClipboardPointer(), instance = IntPtr.Zero;
            try
            {
                string canSync = toRemote ? "CanSyncLocalClipboardToRemoteSession" : "CanSyncRemoteClipboardToLocalSession";
                IntPtr function = Function("IMsRdpClipboard", canSync, INVOKEKIND.INVOKE_FUNC, 1, out instance, clipboard);
                short allowed;
                try { Marshal.ThrowExceptionForHR(((GetBoolean)Marshal.GetDelegateForFunctionPointer(function, typeof(GetBoolean)))(instance, out allowed)); }
                finally { Marshal.Release(instance); instance = IntPtr.Zero; }
                if (allowed == 0) return false;
                string sync = toRemote ? "SyncLocalClipboardToRemoteSession" : "SyncRemoteClipboardToLocalSession";
                function = Function("IMsRdpClipboard", sync, INVOKEKIND.INVOKE_FUNC, 0, out instance, clipboard);
                Marshal.ThrowExceptionForHR(((InvokeNoArguments)Marshal.GetDelegateForFunctionPointer(function, typeof(InvokeNoArguments)))(instance));
                return true;
            }
            finally { if (instance != IntPtr.Zero) Marshal.Release(instance); Marshal.Release(clipboard); }
        }

        public void Dispose() { Marshal.ReleaseComObject(library); }
    }

    [ComVisible(true), Guid("336D5562-EFA8-482E-8CB3-C5C0FC7A7DB6"), InterfaceType(ComInterfaceType.InterfaceIsIDispatch)]
    public interface IRdpEvents
    {
        [DispId(1)] void OnConnecting();
        [DispId(2)] void OnConnected();
        [DispId(3)] void OnLoginComplete();
        [DispId(4)] void OnDisconnected(int reason);
        [DispId(7)] void OnChannelReceivedData(string channel, string data);
        [DispId(10)] void OnFatalError(int reason);
        [DispId(18)] void OnAuthenticationWarningDisplayed();
        [DispId(19)] void OnAuthenticationWarningDismissed();
        [DispId(32)] void OnNetworkStatusChanged(uint quality, int bandwidth, int rtt);
    }

    [ComVisible(true), ClassInterface(ClassInterfaceType.None)]
    public sealed class RdpEvents : IRdpEvents
    {
        private readonly HostForm owner;
        internal RdpEvents(HostForm form) { owner = form; }
        public void OnConnecting() { owner.ConnectionStarting(); }
        public void OnConnected() { owner.TransportConnected(); }
        public void OnLoginComplete() { owner.LoginComplete(); }
        public void OnDisconnected(int reason) { owner.Disconnected(reason); }
        public void OnChannelReceivedData(string channel, string data) {
            if (channel == "TDFILES" && data != null && data.Length <= 32000)
                Wire.Send(new { type = "file-channel", packet = data });
        }
        public void OnFatalError(int reason) { owner.Fatal("activex-fatal-" + reason.ToString(CultureInfo.InvariantCulture)); }
        public void OnAuthenticationWarningDisplayed() { owner.CertificateWarning(); }
        public void OnAuthenticationWarningDismissed() { }
        public void OnNetworkStatusChanged(uint quality, int bandwidth, int rtt) { owner.Network(quality, bandwidth, rtt); }
    }

    internal sealed class RdpControl : AxHost
    {
        private ConnectionPointCookie cookie;
        internal RdpEvents Sink;
        internal RdpControl() : base("A0C63C30-F08D-4AB4-907C-34905D770C7D") { }
        internal object Ocx { get { return GetOcx(); } }
        protected override void CreateSink() { base.CreateSink(); cookie = new ConnectionPointCookie(GetOcx(), Sink, typeof(IRdpEvents)); }
        protected override void DetachSink() { if (cookie != null) { cookie.Disconnect(); cookie = null; } base.DetachSink(); }
    }

    internal sealed class HostForm : Form, IMessageFilter
    {
        private sealed class PressedMouseButton
        {
            internal IntPtr Window, Position, ReleaseFlags;
            internal int UpMessage;
        }

        private sealed class ClipboardExport
        {
            internal readonly string Request;
            internal volatile bool Cancelled;
            internal ClipboardExport(string request) { Request = request; }
        }

        private readonly IntPtr parentWindow;
        private readonly uint threadId;
        private readonly RdpControl desktop;
        private readonly HashSet<int> pressedKeys = new HashSet<int>();
        private readonly HashSet<int> clipboardCopyKeys = new HashSet<int>();
        private readonly Dictionary<int, PressedMouseButton> pressedButtons = new Dictionary<int, PressedMouseButton>();
        private readonly Stopwatch activityClock = Stopwatch.StartNew();
        private readonly System.Windows.Forms.Timer timer;
        private ComVtable native;
        private NativeFileDropTarget fileDropTarget;
        private volatile bool requestedVisible, locked, closing, clipboardEnabled;
        private bool requestedFocus, connected, warned, inputBlocked, boundsReceived, started, transportReady;
        private bool captureReported, cursorChanged;
        private IntPtr firstDesktopCursor;
        private bool manualClipboardConfigured, manualClipboardAvailable, localInputReleased, clipboardPasteIntercepted;
        private int pending, clipboardExportPending;
        private readonly object clipboardExportLock = new object();
        private ClipboardExport activeClipboardExport;
        private volatile int clipboardGeneration;
        private uint clipboardSourceSequence;
        private readonly System.Windows.Forms.Timer pasteTimer = new System.Windows.Forms.Timer { Interval = 40 };
        private TextPaste textPaste;
        private bool publishingText;
        private static readonly uint FileGroup = Native.RegisterClipboardFormat("FileGroupDescriptor");
        private static readonly uint FileGroupW = Native.RegisterClipboardFormat("FileGroupDescriptorW");
        private Rectangle requestedBounds;
        private bool startupCovered, shown;
        private DisplaySize requestedDisplay;

        private long lastActivity = -500;
        private readonly DisplayResize displayResize = new DisplayResize();

        internal HostForm(IntPtr parent, Dictionary<string, object> packet)
        {
            parentWindow = parent; threadId = Native.GetCurrentThreadId(); requestedBounds = Wire.Rect(packet);
            FormBorderStyle = FormBorderStyle.None; ShowInTaskbar = false; StartPosition = FormStartPosition.Manual; AutoScaleMode = AutoScaleMode.None;
            BackColor = Color.FromArgb(19, 20, 29);
            ImeMode = ImeMode.NoControl;
            desktop = new RdpControl { Dock = DockStyle.None, Enabled = false, ImeMode = ImeMode.NoControl };
            desktop.Sink = new RdpEvents(this);
            ((System.ComponentModel.ISupportInitialize)desktop).BeginInit();
            Controls.Add(desktop);
            ((System.ComponentModel.ISupportInitialize)desktop).EndInit();
            CreateControl();
            Native.BindOwner(Handle, parentWindow);
            if (desktop.Handle == IntPtr.Zero) throw new NativeFailure("unavailable-activex-window");
            // The viewport and owner must use the same physical pixel coordinates.
            if (!Native.AreDpiAwarenessContextsEqual(Native.GetWindowDpiAwarenessContext(Handle), Native.GetWindowDpiAwarenessContext(parent))) throw new NativeFailure("unavailable-dpi-context");
            native = new ComVtable(desktop.Ocx);
            dynamic control = desktop.Ocx;
            dynamic advanced = control.AdvancedSettings9;
            control.Server = Wire.Text(packet, "host", 256, false);
            control.UserName = Wire.Text(packet, "username", 256, false);
            control.Domain = Wire.Text(packet, "domain", 256, true);
            int width = Wire.Integer(packet, "width", 200, 8192), height = Wire.Integer(packet, "height", 200, 8192);
            if ((long)width * height > 16777216) throw new InvalidDataException();
            // Initial dimensions are validated here, but the desktop is configured
            // from the first visible physical viewport immediately before Connect.
            control.ColorDepth = 32; control.FullScreen = false;
            advanced.RDPPort = Wire.Integer(packet, "port", 1, 65535);
            advanced.AuthenticationLevel = 2; // Explicit native certificate warning, never silent accept.
            advanced.EnableCredSspSupport = true;
            advanced.EnableAutoReconnect = false;
            advanced.SmartSizing = true;
            advanced.DisplayConnectionBar = false;
            // Native CLIPRDR carries Unicode text and shell file formats. Never
            // expose an entire local drive just to transfer selected files.
            try {
                control.CreateVirtualChannels("TDFILES");
                control.SetVirtualChannelOptions("TDFILES", 0);
            } catch (COMException) { /* Desktop access also works without file sharing. */ }
            advanced.RedirectClipboard = true; advanced.RedirectDrives = false;
            advanced.RedirectPrinters = false; advanced.RedirectSmartCards = false;
            advanced.RedirectPorts = false; advanced.RedirectDevices = false;
            advanced.AudioRedirectionMode = 2;
            advanced.BandwidthDetection = true;
            advanced.AcceleratorPassthrough = 1;
            advanced.EnableWindowsKey = 1;
            control.SecuredSettings2.KeyboardHookMode = 1;
            control.AdvancedSettings.allowBackgroundInput = 0;
            control.AdvancedSettings.ContainerHandledFullScreen = 1;
            native.Boolean("IMsRdpClientNonScriptable5", "AllowPromptingForCredentials", false);
            native.Boolean("IMsRdpClientNonScriptable5", "DisableConnectionBar", true);
            native.Parent(parentWindow);
            // Unselected/paused sessions must not synchronize the process-global
            // clipboard. Unsupported systems keep clipboard redirection disabled.
            manualClipboardConfigured = native.Extended("ManualClipboardSyncEnabled", true);
            if (!manualClipboardConfigured) advanced.RedirectClipboard = false;
            bool textProcessing = native.Extended("RedirectTextProcessing", true);
            bool urcp = native.Extended("UseURCP", true), hardware = native.Extended("EnableHardwareMode", true);
            native.Password(Wire.Text(packet, "password", 8192, true));
            packet["password"] = null;
            fileDropTarget = new NativeFileDropTarget(desktop.Handle, NativeDropAllowed, delegate(string[] paths)
            {
                // Explorer may still own foreground during the drag. Only the
                // user's actual drop activates this already-selected surface.
                Native.SetForegroundWindow(parentWindow);
                Wire.Send(new { type = "local-files-dropped", paths = paths });
            });
            Application.AddMessageFilter(this);
            pasteTimer.Tick += delegate { AdvanceTextPaste(); };
            timer = new System.Windows.Forms.Timer { Interval = 250 };
            timer.Tick += delegate
            {
                if (!Native.IsWindow(parentWindow)) { Shutdown("parent-closed"); return; }
                // The workspace and the desktop have independent foreground roots.
                if ((captureReported || pressedKeys.Count != 0 || pressedButtons.Count != 0) && (!DesktopHasFocus() || !ViewIsForeground())) ReleaseInput(false);
                if (!closing) ApplyVisibility();
                if (!closing && connected && !cursorChanged && CanReceiveInput()) ObserveDesktopCursor();
            };
            timer.Start();
            Wire.Send(new { type = "metrics", engine = "mstscax", ownedDesktop = true, transport = (string)null, udp = (bool?)null, rttMs = (int?)null, bandwidthKbps = (int?)null, urcpRequested = urcp, hardwareDecodeRequested = hardware, keyboardRedirected = true, textProcessingRequested = textProcessing, nativeFileDrop = fileDropTarget.Available });
            ClipboardCapabilities();
        }

        // WM_SETCURSOR is forwarded up the parent chain. Stop at our host
        // boundary so Chromium cannot supply its arrow for mstscax children.
        // FALSE lets the original child finish handling its own client cursor.
        protected override void WndProc(ref Message message)
        {
            const int WmSetCursor = 0x0020, HtClient = 1;
            if (message.Msg == WmSetCursor && (message.LParam.ToInt64() & 0xffff) == HtClient &&
                desktop != null && desktop.IsHandleCreated &&
                (message.WParam == desktop.Handle || Native.IsChild(desktop.Handle, message.WParam)) &&
                CanReceiveInput())
            {
                message.Result = IntPtr.Zero;
                return;
            }
            base.WndProc(ref message);
        }

        // Observe only the actual pointer over the foreground desktop. Never
        // export positions or handles, or poll after detecting a shape change.
        private void ObserveDesktopCursor()
        {
            if (!desktop.IsHandleCreated) return;
            IntPtr cursor = Native.DesktopCursor(desktop.Handle);
            if (cursor == IntPtr.Zero || cursor == firstDesktopCursor) return;
            cursorChanged = firstDesktopCursor != IntPtr.Zero;
            firstDesktopCursor = cursor;
            Wire.Send(new { type = "metrics", desktopCursorChanged = cursorChanged });
        }

        protected override bool ShowWithoutActivation { get { return true; } }
        protected override CreateParams CreateParams
        {
            get
            {
                // WS_POPUP gives mstscax a native top-level presentation surface.
                // The verified workspace is its owner, never its drawing parent.
                CreateParams value = base.CreateParams;
                value.Parent = parentWindow;
                value.Style = (value.Style & ~Native.WsChild) | Native.WsPopup | Native.WsClipChildren | Native.WsClipSiblings;
                value.ExStyle = (value.ExStyle & ~Native.WsExAppWindow) | Native.WsExToolWindow;
                return value;
            }
        }

        protected override void OnActivated(EventArgs e)
        {
            base.OnActivated(e);
            if (!closing && requestedVisible && !locked) Wire.Send(new { type = "desktop-focus", focused = true });
        }

        protected override void OnDeactivate(EventArgs e)
        {
            base.OnDeactivate(e);
            if (closing) return;
            Wire.Send(new { type = "desktop-focus", focused = false });
            ReleaseInput(false);
        }

        internal void Start()
        {
            Thread reader = new Thread(ReadCommands) { IsBackground = true, Name = "rdp-stdin" }; reader.Start();
            Wire.State("connecting", "awaiting-bounds");
        }

        private void ReadCommands()
        {
            try
            {
                for (;;)
                {
                    string line = Wire.ReadLine();
                    // Do not wait for stdout or the STA (which may be in a modal dialog).
                    if (line == null) { Environment.Exit(0); return; }
                    Dictionary<string, object> value = Wire.Parse(line);
                    string type = Wire.Text(value, "type", 24, false);
                    if (type == "connect") throw new InvalidDataException();
                    if (Interlocked.Increment(ref pending) > 32) throw new InvalidDataException();
                    BeginInvoke((Action)delegate
                    {
                        try { if (!closing) Command(type, value); }
                        catch (NativeFailure failure) { Fatal(failure.Code); }
                        catch { Fatal("invalid-command-or-com-failure"); }
                        finally { Interlocked.Decrement(ref pending); }
                    });
                }
            }
            catch { Wire.State("error", "invalid-input-stream"); Environment.Exit(2); }
        }

        private void Command(string type, Dictionary<string, object> value)
        {
            if (type == "file-channel")
            {
                if (!locked) {
                    dynamic control = desktop.Ocx;
                    try { control.SendOnVirtualChannel("TDFILES", Wire.Text(value, "packet", 30000, false) + "\n"); }
                    catch (COMException) { /* The file pane reports an unavailable channel. */ }
                }
            }
            else if (type == "bounds")
            {
                bool visible = Wire.Boolean(value, "visible"), focus = Wire.Boolean(value, "focused");
                Rectangle rectangle = Wire.Rect(value);
                startupCovered = value.ContainsKey("startupCovered") && Wire.Boolean(value, "startupCovered");
                if (visible)
                {
                    requestedDisplay = DisplaySize.FromViewport(
                        value.ContainsKey("displayWidth") ? Wire.Integer(value, "displayWidth", 1, 8192) : rectangle.Width,
                        value.ContainsKey("displayHeight") ? Wire.Integer(value, "displayHeight", 1, 8192) : rectangle.Height);
                }
                if (!visible || !focus) ReleaseInput();
                if (closing) return;
                requestedBounds = rectangle; requestedVisible = visible; requestedFocus = focus; boundsReceived = true;
                ApplyVisibility();
            }
            else if (type == "input-blocked")
            {
                inputBlocked = Wire.Boolean(value, "blocked");
                if (inputBlocked) ReleaseInput(false);
            }
            else if (type == "suspend")
            {
                locked = Wire.Boolean(value, "locked");
                if (locked) { clipboardEnabled = false; ReleaseInput(); if (closing) return; requestedFocus = false; PauseDialogs(); }
                ApplyVisibility();
            }
            else if (type == "clipboard-enable")
            {
                clipboardEnabled = Wire.Boolean(value, "enabled");
                if (locked) clipboardEnabled = false;
                if (clipboardEnabled) AdvanceTextPaste();
                else CancelTextPaste();
            }
            else if (type == "clipboard-sync")
            {
                string request = Request(value), direction = Wire.Text(value, "direction", 16, false);
                if (direction != "to-remote" && direction != "to-local") throw new InvalidDataException();
                bool success = false;
                try { if (ClipboardAllowed()) success = native.SyncClipboard(direction == "to-remote"); } catch { }
                Wire.Send(new { type = "clipboard-sync", request = request, direction = direction, success = success, code = success ? null : "clipboard-not-ready" });
                if (success && direction == "to-local")
                {
                    clipboardGeneration = clipboardGeneration == Int32.MaxValue ? 1 : clipboardGeneration + 1;
                    try
                    {
                        ClipboardFiles.Description[] files = ClipboardFiles.Describe();
                        clipboardSourceSequence = Native.GetClipboardSequenceNumber();
                        Wire.Send(new { type = "clipboard-files", generation = clipboardGeneration, request = request, files = files });
                    }
                    catch { clipboardSourceSequence = 0; Wire.Send(new { type = "clipboard-files", generation = clipboardGeneration, request = request, files = new object[0] }); }
                }
            }
            else if (type == "clipboard-files-list")
            {
                string request = Request(value), directory = Wire.Text(value, "directory", 4096, false);
                if (!ClipboardAllowed() || clipboardGeneration == 0 || clipboardSourceSequence != Native.GetClipboardSequenceNumber() || Interlocked.CompareExchange(ref clipboardExportPending, 1, 0) != 0)
                {
                    Wire.Send(new { type = "clipboard-files-list", request = request, success = false, code = "clipboard-not-ready" });
                    return;
                }
                uint sequence = Native.GetClipboardSequenceNumber();
                int generation = clipboardGeneration;
                ClipboardExport export = new ClipboardExport(request);
                lock (clipboardExportLock) activeClipboardExport = export;
                Thread worker = new Thread(delegate()
                {
                    try
                    {
                        // Delayed-rendered remote files can block on network IO;
                        // never freeze the control's message/input STA to export.
                        if (export.Cancelled || closing || locked || !clipboardEnabled || sequence != Native.GetClipboardSequenceNumber()) throw new InvalidOperationException();
                        string[] paths = ClipboardFiles.Export(directory, 8L * 1024 * 1024 * 1024, delegate { return export.Cancelled || closing || locked || !clipboardEnabled || !requestedVisible; });
                        if (!export.Cancelled)
                        {
                            if (!closing && !locked && clipboardEnabled && generation == clipboardGeneration) Wire.Send(new { type = "clipboard-files-list", request = request, generation = generation, success = true, paths = paths });
                            else Wire.Send(new { type = "clipboard-files-list", request = request, success = false, code = "clipboard-not-ready" });
                        }
                    }
                    catch (Exception failure) { if (!export.Cancelled) Wire.Send(new { type = "clipboard-files-list", request = request, success = false, code = ClipboardFileFailure(failure) }); }
                    finally
                    {
                        // Export has closed every stream and cleaned partial
                        // output before acknowledging cancellation to the owner.
                        lock (clipboardExportLock)
                        {
                            if (activeClipboardExport == export) activeClipboardExport = null;
                            Interlocked.Exchange(ref clipboardExportPending, 0);
                        }
                        if (export.Cancelled) Wire.Send(new { type = "clipboard-error", requestId = request, code = "clipboard-cancelled" });
                    }
                }) { IsBackground = true, Name = "rdp-clipboard-export" };
                try { worker.SetApartmentState(ApartmentState.STA); worker.Start(); }
                catch
                {
                    lock (clipboardExportLock) { if (activeClipboardExport == export) activeClipboardExport = null; Interlocked.Exchange(ref clipboardExportPending, 0); }
                    Wire.Send(new { type = "clipboard-files-list", request = request, success = false, code = "clipboard-files-unavailable" });
                }
            }
            else if (type == "clipboard-cancel")
            {
                string request;
                if (!TryRequest(value, "requestId", out request)) return;
                lock (clipboardExportLock)
                {
                    if (activeClipboardExport != null && activeClipboardExport.Request == request) activeClipboardExport.Cancelled = true;
                    else Wire.Send(new { type = "clipboard-error", requestId = request, code = "clipboard-cancelled" });
                }
            }
            else if (type == "clipboard-set-files")
            {
                string request = Request(value);
                bool success = false;
                try
                {
                    StringCollection paths = LocalFiles(value);
                    bool plugin = value.ContainsKey("plugin") && Wire.Boolean(value, "plugin") && paths.Count == 1 &&
                        Path.GetFileName(paths[0]) == "TermDeskFiles.exe";
                    if (!(plugin ? connected && manualClipboardAvailable && ParentIsForeground() : ClipboardAllowed())) throw new InvalidOperationException();
                    Clipboard.SetFileDropList(paths);
                    success = native.SyncClipboard(true);
                }
                catch { }
                Wire.Send(new { type = "clipboard-set-files", request = request, success = success, code = success ? null : "clipboard-files-unavailable" });
            }
            else if (type == "clipboard-drag")
            {
                string request = Request(value);
                bool success = false;
                try
                {
                    if (!ClipboardAllowed() || clipboardGeneration == 0 || clipboardSourceSequence != Native.GetClipboardSequenceNumber()) throw new InvalidOperationException();
                    // Once the user starts dragging, crossing into another local
                    // app must not cancel the OLE virtual-file transfer.
                    success = ClipboardFiles.BeginDrag(delegate { return closing || locked || !requestedVisible; });
                }
                catch { }
                Wire.Send(new { type = "clipboard-drag", request = request, success = success, code = success ? null : "clipboard-drag-cancelled" });
            }
            else if (type == "key")
            {
                string action = Wire.Text(value, "action", 24, false);
                if (action != "ctrl-alt-del" && action != "paste" && action != "paste-plugin") throw new InvalidDataException();
                // A command sent immediately before tab switch/lock must not close the session.
                if (!connected || !(action == "paste-plugin" ? ParentIsForeground() : ViewIsForeground())) return;
                if (action == "paste" || action == "paste-plugin")
                {
                    // SendKeys is atomic and does not combine the sequence
                    // with the physical Ctrl key held by the local user.
                    SendPaste();
                }
                else native.Keys(new[] { 0x001d0001, 0x00380001, 0x01530001, unchecked((int)0xc1530001), unchecked((int)0xc0380001), unchecked((int)0xc01d0001) }, new[] { false, false, false, true, true, true });
                Activity();
            }
            else if (type == "release-capture") ReleaseCapture();
            else if (type == "release-input") ReleaseInput();
            else if (type == "position") ApplyVisibility();
            else if (type == "sync-focus")
            {
                // Electron may blur merely because focus entered this child HWND.
                // Only the native foreground root can distinguish that from another app.
                if (shown) EnsureDesktopOrder();
                if (!CanReceiveInput() || !DesktopHasFocus()) ReleaseInput(false);
                else ReportCapture(); // Electron cleared its own capture flag on blur.
            }
            else if (type == "disconnect") Shutdown("requested");
            else throw new InvalidDataException();
        }

        private bool CanReceiveInput()
        {
            return (connected || !startupCovered) && !localInputReleased && requestedFocus && ViewIsForeground();
        }

        private bool ViewIsForeground()
        {
            return requestedVisible && Visible && ParentIsForeground();
        }

        private bool ParentIsForeground()
        {
            IntPtr root = Native.GetAncestor(Native.GetForegroundWindow(), Native.GaRoot);
            return !closing && !locked && !inputBlocked && Native.IsWindowVisible(parentWindow) &&
                Native.IsWindowEnabled(parentWindow) && !Native.IsIconic(parentWindow) &&
                (root == parentWindow || (root == Handle && requestedVisible && Visible));
        }

        private bool ClipboardAllowed() { return connected && clipboardEnabled && manualClipboardAvailable && ViewIsForeground(); }

        private bool NativeDropAllowed()
        {
            return connected && manualClipboardAvailable && !closing && !locked && !inputBlocked && requestedVisible && Visible && Native.IsWindowVisible(parentWindow) && Native.IsWindowEnabled(parentWindow) && !Native.IsIconic(parentWindow);
        }

        private void ClipboardCapabilities()
        {
            Wire.Send(new { type = "clipboard-capabilities", manualSync = manualClipboardAvailable, text = manualClipboardAvailable, files = manualClipboardAvailable, nativeDrop = manualClipboardAvailable && fileDropTarget != null && fileDropTarget.Available });
        }

        private static string Request(Dictionary<string, object> value)
        {
            string request = Wire.Text(value, "request", 128, false);
            foreach (char character in request) if (!(Char.IsLetterOrDigit(character) || character == '-' || character == '_')) throw new InvalidDataException();
            return request;
        }

        private static bool TryRequest(Dictionary<string, object> value, string key, out string request)
        {
            object raw;
            request = null;
            if (!value.TryGetValue(key, out raw) || !(raw is string)) return false;
            string text = (string)raw;
            if (text.Length == 0 || text.Length > 128) return false;
            foreach (char character in text) if (!(character >= 'a' && character <= 'z' || character >= 'A' && character <= 'Z' || character >= '0' && character <= '9' || character == '-' || character == '_')) return false;
            request = text; return true;
        }

        private static string ClipboardFileFailure(Exception failure)
        {
            string code = failure.Message;
            switch (code)
            {
                case "clipboard-files-budget": case "clipboard-files-disk-space": case "clipboard-files-entry-limit": case "clipboard-files-cancelled":
                case "clipboard-files-path": case "clipboard-files-source-changed": case "clipboard-files-reparse": case "clipboard-files-unavailable": return code;
                default: return "clipboard-files-unavailable";
            }
        }

        private static StringCollection LocalFiles(Dictionary<string, object> value)
        {
            object raw;
            if (!value.TryGetValue("paths", out raw)) throw new InvalidDataException();
            object[] list = raw as object[];
            if (list == null || list.Length == 0 || list.Length > 64) throw new InvalidDataException();
            StringCollection paths = new StringCollection();
            foreach (object entry in list)
            {
                string path = entry as string;
                if (path == null || path.Length > 4096 || !Path.IsPathRooted(path)) throw new InvalidDataException();
                foreach (char character in path) if (Char.IsControl(character)) throw new InvalidDataException();
                path = Path.GetFullPath(path);
                string root = Path.GetPathRoot(path);
                if (String.Equals(path.TrimEnd(Path.DirectorySeparatorChar), root.TrimEnd(Path.DirectorySeparatorChar), StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException();
                if (!File.Exists(path) && !Directory.Exists(path)) throw new InvalidDataException();
                for (string ancestor = path; ancestor != null; ancestor = Path.GetDirectoryName(ancestor))
                {
                    if ((File.GetAttributes(ancestor) & FileAttributes.ReparsePoint) != 0) throw new InvalidDataException();
                    if (String.Equals(ancestor.TrimEnd(Path.DirectorySeparatorChar), root.TrimEnd(Path.DirectorySeparatorChar), StringComparison.OrdinalIgnoreCase)) break;
                }
                if (!paths.Contains(path)) paths.Add(path);
            }
            return paths;
        }

        private void ReleaseCapture()
        {
            localInputReleased = true;
            ReleaseInput();
            if (closing) return;
            if (transportReady)
            {
                try
                {
                    // The last modifier that completes the reserved chord may
                    // already have reached a native accelerator hook. Release
                    // both sides explicitly even if no WM_KEYDOWN was tracked.
                    native.Keys(new[] { unchecked((int)0xc01d0001), unchecked((int)0xc11d0001), unchecked((int)0xc0380001), unchecked((int)0xc1380001), unchecked((int)0xc02a0001), unchecked((int)0xc0360001), unchecked((int)0xc15b0001), unchecked((int)0xc15c0001) }, new[] { true, true, true, true, true, true, true, true });
                }
                catch { Fatal("input-release-failed"); return; }
            }
            Wire.Send(new { type = "input-released" });
        }

        private void EnsureDesktopOrder()
        {
            // Keep the desktop immediately above its owner and below any toolbar,
            // modal or other application already higher in the stack. Never use TOPMOST.
            IntPtr above = Native.GetWindow(parentWindow, Native.GwPrevious);
            if (above == Handle || above == IntPtr.Zero || Native.IsTopmost(above)) return;
            Native.SetWindowPos(Handle, above, 0, 0, 0, 0,
                Native.SwpNoSize | Native.SwpNoMove | Native.SwpNoActivate | Native.SwpNoOwnerZOrder);
        }

        private void ApplyVisibility()
        {
            DesktopSurface target = Native.Placement(parentWindow, requestedBounds, requestedVisible, locked, !connected && startupCovered);
            bool show = target.Visible;
            if (show)
            {
                // The native owner clips the already full-size ActiveX at startup.
                // Neither window is layered and neither needs a custom region.
                Rectangle bounds = new Rectangle(target.X, target.Y, target.Width, target.Height);
                if (Bounds != bounds) Bounds = bounds;
                Rectangle content = new Rectangle(Point.Empty, requestedBounds.Size);
                if (desktop.Bounds != content) desktop.Bounds = content;
            }
            if (shown != show)
            {
                shown = show;
                if (!show) ReleaseInput();
                if (closing) return;
                desktop.Enabled = show;
                Visible = show;
            }
            if (show) EnsureDesktopOrder();
            if (!show) displayResize.Cancel();
            if (locked) PauseDialogs();
            else if (show) ResumeDialogs();
            else if (pausedDialogs.Count == 0 && (boundsReceived || started)) CancelDialogs();
            if (show && connected)
            {
                displayResize.Observe(requestedDisplay, activityClock.ElapsedMilliseconds);
                DisplaySize updated;
                if (displayResize.TryTake(activityClock.ElapsedMilliseconds, out updated)) UpdateDisplay(updated);
            }
            // Wait for the first explicit foreground-tab intent instead of racing a
            // self-signed certificate dialog against the initial asynchronous bounds.
            if (!started && boundsReceived && requestedFocus && !localInputReleased && ViewIsForeground())
            {
                started = true; Wire.State("connecting", "starting");
                try
                {
                    DisplaySize size = requestedDisplay;
                    dynamic control = desktop.Ocx;
                    control.DesktopWidth = size.Width; control.DesktopHeight = size.Height;
                    displayResize.Reset(size);
                    Wire.Send(new { type = "metrics", desktopWidth = size.Width, desktopHeight = size.Height, viewportWidth = desktop.ClientSize.Width, viewportHeight = desktop.ClientSize.Height });
                    control.Connect();
                }
                catch { Fatal("activex-connect-failure"); }
            }
        }

        private void UpdateDisplay(DisplaySize size)
        {
            bool accepted = false;
            try
            {
                dynamic control = desktop.Ocx;
                uint physicalWidth = (uint)Math.Max(10, Math.Round(size.Width * 25.4 / 96.0));
                uint physicalHeight = (uint)Math.Max(10, Math.Round(size.Height * 25.4 / 96.0));
                control.UpdateSessionDisplaySettings((uint)size.Width, (uint)size.Height, physicalWidth, physicalHeight, (uint)0, (uint)100, (uint)100);
                accepted = true;
            }
            catch { /* Unsupported server/control: keep local fitting; never reconnect. */ }
            Wire.Send(new { type = "metrics", requestedDesktopWidth = size.Width, requestedDesktopHeight = size.Height, viewportWidth = desktop.ClientSize.Width, viewportHeight = desktop.ClientSize.Height, displayUpdateAccepted = accepted });
        }

        private void ReportCapture()
        {
            captureReported = true;
            Wire.Send(new { type = "input-captured" });
        }

        private bool EnsureClipboard()
        {
            // LoginComplete may arrive before the clipboard interface is ready.
            if (!manualClipboardAvailable && manualClipboardConfigured && native.ClipboardAvailable())
            {
                manualClipboardAvailable = true;
                ClipboardCapabilities();
            }
            return manualClipboardAvailable;
        }

        private bool SendPaste()
        {
            try { native.Keys(new[] { 0x001d0001, 0x002f0001, unchecked((int)0xc02f0001), unchecked((int)0xc01d0001) }, new[] { false, false, true, true }); return true; }
            catch { Wire.Send(new { type = "clipboard-error", request = "paste", code = "clipboard-transfer-failed" }); return false; }
        }

        private static bool HasLocalText()
        {
            // Format checks don't open the clipboard or materialize delayed data.
            return Native.IsClipboardFormatAvailable(13) && !Native.IsClipboardFormatAvailable(15) &&
                !Native.IsClipboardFormatAvailable(FileGroupW) && !Native.IsClipboardFormatAvailable(FileGroup);
        }

        private static bool OwnsClipboard()
        {
            uint process;
            IntPtr owner = Native.GetClipboardOwner();
            return owner != IntPtr.Zero && Native.GetWindowThreadProcessId(owner, out process) != 0 && process == Native.GetCurrentProcessId();
        }

        private void BeginTextPaste(bool keyboard)
        {
            textPaste = new TextPaste(Native.GetClipboardSequenceNumber(), keyboard, activityClock.ElapsedMilliseconds);
            Wire.Send(new { type = "metrics", textPasteStage = keyboard ? "keyboard" : "context-menu" });
            pasteTimer.Start();
            // Right-click needs formats before the remote menu opens. Defer
            // keyboard handling until we leave the physical key message.
            if (!keyboard) AdvanceTextPaste();
        }

        private void CancelTextPaste(bool completed = false)
        {
            if (textPaste != null && !completed && !closing) Wire.Send(new { type = "metrics", textPasteStage = "cancelled" });
            textPaste = null;
            pasteTimer.Stop();
        }

        private bool PublishText()
        {
            try
            {
                return EnsureClipboard() && HasLocalText() && !OwnsClipboard() && ClipboardAllowed() && native.SyncClipboard(true);
            }
            catch { return false; }
        }

        private void AdvanceTextPaste()
        {
            TextPaste pendingPaste = textPaste;
            if (pendingPaste == null || publishingText) return;
            TextPaste.Result result;
            publishingText = true;
            try
            {
                result = pendingPaste.Advance(activityClock.ElapsedMilliseconds,
                    connected && CanReceiveInput() && captureReported, clipboardEnabled && DesktopHasFocus(),
                    Native.GetClipboardSequenceNumber(), PublishText);
            }
            finally { publishingText = false; }
            if (textPaste != pendingPaste || result == TextPaste.Result.Waiting) return;
            CancelTextPaste(true);
            string stage = result == TextPaste.Result.Published ? "published" : result == TextPaste.Result.Changed ? "changed" : "cancelled";
            if (result == TextPaste.Result.Paste && DesktopHasFocus() && CanReceiveInput() && ClipboardAllowed())
            {
                stage = SendPaste() ? "keys-sent" : "send-failed";
                Activity();
            }
            else if (result == TextPaste.Result.NotReady || result == TextPaste.Result.Changed)
            {
                if (result == TextPaste.Result.NotReady)
                    stage = !manualClipboardConfigured ? "unsupported" : !clipboardEnabled ? "not-authorized" :
                        !manualClipboardAvailable ? "interface-unavailable" : "sync-unavailable";
                Wire.Send(new { type = "clipboard-error", request = "paste", code = result == TextPaste.Result.Changed ?
                    "clipboard-local-changed" : manualClipboardConfigured ? "clipboard-not-ready" : "clipboard-unsupported" });
            }
            Wire.Send(new { type = "metrics", textPasteStage = stage });
        }

        public bool PreFilterMessage(ref Message message)
        {
            if (closing || !desktop.IsHandleCreated || message.HWnd != desktop.Handle && !Native.IsChild(desktop.Handle, message.HWnd)) return false;
            int id = message.Msg;
            bool keyboard = id >= 0x100 && id <= 0x109, mouse = id >= 0x200 && id <= 0x20e;
            if (!keyboard && !mouse) return false;
            if (mouse && (id == 0x201 || id == 0x204 || id == 0x207) && ViewIsForeground())
            {
                localInputReleased = false; requestedFocus = true;
                if (!captureReported || !clipboardEnabled) ReportCapture();
                CancelTextPaste();
                if (connected && id == 0x204 && HasLocalText() && !OwnsClipboard()) BeginTextPaste(false);
            }
            if (!CanReceiveInput()) return true;
            if (keyboard && !captureReported && DesktopHasFocus()) ReportCapture();
            if ((id == 0x100 || id == 0x104) && (Control.ModifierKeys & (Keys.Control | Keys.Alt | Keys.Shift)) == (Keys.Control | Keys.Alt | Keys.Shift))
            {
                ReleaseCapture(); return true;
            }
            int virtualKey = unchecked((int)message.WParam.ToInt64());
            bool controlOnly = (Control.ModifierKeys & (Keys.Control | Keys.Alt | Keys.Shift)) == Keys.Control;
            if ((id == 0x101 || id == 0x105) && clipboardCopyKeys.Remove(virtualKey)) Wire.Send(new { type = "clipboard-intent", direction = "to-local" });
            if ((id == 0x101 || id == 0x105) && virtualKey == (int)Keys.V && clipboardPasteIntercepted) { clipboardPasteIntercepted = false; return true; }
            if ((id == 0x100 || id == 0x104) && virtualKey != (int)Keys.V && textPaste != null) CancelTextPaste();
            if (connected && controlOnly && (id == 0x100 || id == 0x104) && DesktopHasFocus() &&
                (virtualKey == (int)Keys.C || virtualKey == (int)Keys.X || virtualKey == (int)Keys.V))
            {
                // Ctrl+V can precede clipboard-enable after Alt+Tab. Reassert
                // capture before sending the intent on the same ordered pipe.
                if (!clipboardEnabled) ReportCapture();
                if (virtualKey == (int)Keys.V && HasLocalText())
                {
                    // A remote copy that already belongs to this control should
                    // use the editor's own clipboard without a reverse transfer.
                    if (OwnsClipboard()) return false;
                    if (!clipboardPasteIntercepted || (message.LParam.ToInt64() & 0x40000000) == 0)
                    {
                        clipboardPasteIntercepted = true;
                        BeginTextPaste(true);
                    }
                    return true;
                }
                if (!EnsureClipboard())
                {
                    if (virtualKey == (int)Keys.V && (message.LParam.ToInt64() & 0x40000000) == 0)
                        Wire.Send(new { type = "clipboard-error", request = "keyboard", code = "clipboard-unsupported" });
                    return false; // Preserve remote-only editing.
                }
                if (virtualKey != (int)Keys.V) clipboardCopyKeys.Add(virtualKey);
                else
                {
                    // Swallow the physical V until the authorized sync succeeds.
                    if (!clipboardPasteIntercepted || (message.LParam.ToInt64() & 0x40000000) == 0)
                    {
                        clipboardPasteIntercepted = true;
                        Wire.Send(new { type = "clipboard-intent", direction = "to-remote" });
                    }
                    return true;
                }
            }
            if (id == 0x100 || id == 0x104) pressedKeys.Add(unchecked((int)message.LParam.ToInt64()) & 0x01ff0000);
            else if (id == 0x101 || id == 0x105) pressedKeys.Remove(unchecked((int)message.LParam.ToInt64()) & 0x01ff0000);
            if (mouse)
            {
                // Wheel messages use screen coordinates, so query the cursor for
                // every held target instead of copying an unrelated lParam.
                foreach (PressedMouseButton button in pressedButtons.Values) button.Position = Native.ClientCursorPosition(button.Window, button.Position);
                TrackMouseButton(message);
            }
            Activity();
            return false;
        }

        private bool DesktopHasFocus()
        {
            IntPtr focus = Native.GetFocus();
            return desktop.IsHandleCreated && (focus == desktop.Handle || Native.IsChild(desktop.Handle, focus));
        }

        private void TrackMouseButton(Message message)
        {
            int up;
            switch (message.Msg)
            {
                case 0x201: case 0x202: case 0x203: up = 0x202; break;
                case 0x204: case 0x205: case 0x206: up = 0x205; break;
                case 0x207: case 0x208: case 0x209: up = 0x208; break;
                case 0x20b: case 0x20c: case 0x20d: up = 0x20c; break;
                default: return;
            }
            // XBUTTON1 and XBUTTON2 share one UP message; keep their high-word
            // identity separate and preserve it when synthesizing the release.
            int flags = up == 0x20c ? unchecked((int)message.WParam.ToInt64()) & unchecked((int)0xffff0000) : 0;
            if (up == 0x20c && flags != 0x00010000 && flags != 0x00020000) return;
            int identity = up | flags;
            if (message.Msg == up) pressedButtons.Remove(identity);
            else pressedButtons[identity] = new PressedMouseButton { Window = message.HWnd, UpMessage = up, ReleaseFlags = new IntPtr(flags), Position = message.LParam };
        }

        private void Activity()
        {
            if (activityClock.ElapsedMilliseconds - lastActivity < 500) return;
            lastActivity = activityClock.ElapsedMilliseconds; Wire.Send(new { type = "activity" });
        }

        private void ReleaseInput(bool clearFocus = true)
        {
            if (captureReported) { captureReported = false; Wire.Send(new { type = "input-capture-lost" }); }
            bool released = true;
            if (transportReady && native != null)
            {
                try
                {
                    List<int> keys = new List<int>(pressedKeys);
                    for (int offset = 0; offset < keys.Count; offset += 20)
                    {
                        int count = Math.Min(20, keys.Count - offset); int[] data = new int[count]; bool[] up = new bool[count];
                        for (int index = 0; index < count; index++) { data[index] = keys[offset + index] | unchecked((int)0xc0000001); up[index] = true; }
                        native.Keys(data, up);
                    }
                }
                catch { released = false; }
            }
            pressedKeys.Clear();
            clipboardCopyKeys.Clear(); clipboardPasteIntercepted = false; CancelTextPaste();
            List<PressedMouseButton> buttons = new List<PressedMouseButton>(pressedButtons.Values);
            pressedButtons.Clear();
            foreach (PressedMouseButton button in buttons) if (Native.IsWindow(button.Window)) Native.SendMessage(button.Window, button.UpMessage, button.ReleaseFlags, Native.ClientCursorPosition(button.Window, button.Position));
            IntPtr focus = Native.GetFocus();
            if (clearFocus && desktop.IsHandleCreated && (focus == desktop.Handle || Native.IsChild(desktop.Handle, focus))) Native.SetFocus(IntPtr.Zero);
            if (!released && !closing) Fatal("input-release-failed");
        }

        private readonly HashSet<IntPtr> pausedDialogs = new HashSet<IntPtr>();

        private void PauseDialogs()
        {
            Native.EnumThreadWindows(threadId, delegate(IntPtr window, IntPtr parameter)
            {
                if (window != Handle && !Native.IsChild(Handle, window) && Native.IsWindowVisible(window))
                {
                    pausedDialogs.Add(window);
                    Native.ShowWindow(window, 0); // SW_HIDE preserves the pending ActiveX decision.
                }
                return true;
            }, IntPtr.Zero);
        }

        private void ResumeDialogs()
        {
            if (pausedDialogs.Count == 0) return;
            Native.EnumThreadWindows(threadId, delegate(IntPtr window, IntPtr parameter)
            {
                if (pausedDialogs.Remove(window)) Native.ShowWindow(window, 4); // SW_SHOWNOACTIVATE
                return true;
            }, IntPtr.Zero);
            pausedDialogs.Clear();
        }

        private void CancelDialogs()
        {
            Native.EnumThreadWindows(threadId, delegate(IntPtr window, IntPtr parameter)
            {
                if (Native.IsWindowVisible(window) && window != Handle && !Native.IsChild(Handle, window)) Native.PostMessage(window, 0x10, IntPtr.Zero, IntPtr.Zero);
                return true;
            }, IntPtr.Zero);
        }

        internal void ConnectionStarting() { if (!closing) Wire.State("connecting", "connecting"); }
        internal void TransportConnected() { if (!closing) { transportReady = true; Wire.State("connecting", "authenticating"); } }
        internal void LoginComplete() { if (!closing) { connected = true; manualClipboardAvailable = manualClipboardConfigured && native.ClipboardAvailable(); ClipboardCapabilities(); Wire.State("connected", "login-complete"); } }
        internal void CertificateWarning() { if (!closing) { warned = true; Wire.State("connecting", "certificate-confirmation"); if (locked) PauseDialogs(); else if (boundsReceived && !requestedVisible) CancelDialogs(); } }
        internal void Network(uint quality, int bandwidth, int rtt)
        {
            if (!closing) Wire.Send(new { type = "metrics", qualityLevel = quality, bandwidthRaw = bandwidth >= 0 ? (int?)bandwidth : null, rttRaw = rtt >= 0 ? (int?)rtt : null, bandwidthKbps = (int?)null, rttMs = (int?)null, transport = (string)null, udp = (bool?)null });
        }
        internal void Disconnected(int reason)
        {
            if (closing) return;
            bool certificate = !connected && (warned && reason >= 0 && reason <= 3 || reason == 1798 || reason == 6919);
            if (reason >= 0 && reason <= 3 && !certificate) Shutdown("remote-closed");
            else Fatal(certificate ? "certificate-required" : "rdp-disconnected-" + reason.ToString(CultureInfo.InvariantCulture));
        }
        internal void Fatal(string code) { if (closing) return; Wire.State("error", code); Shutdown(null); }
        internal void Shutdown(string code)
        {
            if (closing) return;
            closing = true; if (timer != null) timer.Stop(); ReleaseInput(); CancelDialogs(); Visible = false;
            try { dynamic control = desktop.Ocx; if (control.Connected != 0) control.Disconnect(); } catch { }
            try { if (native != null) native.Password(""); } catch { }
            Application.RemoveMessageFilter(this);
            pasteTimer.Dispose();
            clipboardEnabled = false;
            if (fileDropTarget != null) { fileDropTarget.Dispose(); fileDropTarget = null; }
            desktop.Dispose(); if (native != null) { native.Dispose(); native = null; }
            if (code != null) Wire.State("closed", code);
            Dispose(); Application.ExitThread();
        }
    }

    internal static class Program
    {
        [STAThread]
        private static int Main(string[] arguments)
        {
            Dictionary<string, object> packet = null;
            try
            {
                // Never accept credentials (or any configuration) through argv or environment.
                if (arguments.Length != 0) throw new NativeFailure("argv-not-supported");
                Console.InputEncoding = new UTF8Encoding(false, true); Console.OutputEncoding = new UTF8Encoding(false);
                string line = Wire.ReadLine(); if (line == null) return 0;
                packet = Wire.Parse(line); line = null;
                if (Wire.Text(packet, "type", 24, false) != "connect") throw new InvalidDataException();
                string network = Wire.Text(packet, "network", 8, false);
                if (network == "tcp") throw new NativeFailure("unavailable-network-mode");
                if (network != "auto") throw new InvalidDataException();
                IntPtr parent = Native.ParentHandle(Wire.Text(packet, "parentHandle", 18, false));
                IntPtr context = Native.GetWindowDpiAwarenessContext(parent);
                if (context == IntPtr.Zero || Native.SetThreadDpiAwarenessContext(context) == IntPtr.Zero) throw new NativeFailure("unavailable-dpi-context");
                Application.EnableVisualStyles(); Application.SetCompatibleTextRenderingDefault(false);
                Application.SetUnhandledExceptionMode(UnhandledExceptionMode.CatchException);
                Application.ThreadException += delegate { Wire.State("error", "native-ui-failure"); Environment.Exit(2); };
                using (HostForm form = new HostForm(parent, packet))
                {
                    packet.Clear(); packet = null;
                    form.Start(); Application.Run();
                }
                return 0;
            }
            catch (NativeFailure failure) { Wire.State("error", failure.Code); return 2; }
            catch (EntryPointNotFoundException) { Wire.State("error", "unavailable-windows-dpi-api"); return 2; }
            catch (COMException) { Wire.State("error", "unavailable-activex-or-com-failure"); return 2; }
            catch { Wire.State("error", "invalid-input-or-native-start-failure"); return 2; }
            finally { if (packet != null) packet.Clear(); }
        }
    }
}
