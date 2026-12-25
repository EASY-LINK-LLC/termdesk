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
        [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int UpdateDisplaySettings(IntPtr self,
            uint width, uint height, uint physicalWidth, uint physicalHeight, uint orientation, uint desktopScale, uint deviceScale);
        private readonly object control;

        internal ComVtable(object value)
        {
            control = value;
            LoadTypeLibEx(Path.Combine(Environment.SystemDirectory, "mstscax.dll"), 2, out library);
        }

        private IntPtr Function(string interfaceName, string member, INVOKEKIND kind, int parameters, out IntPtr instance, IntPtr target = default(IntPtr))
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

        internal int UpdateDisplay(DisplaySize size)
        {
            IntPtr instance;
            IntPtr function = Function("IMsRdpClient9", "UpdateSessionDisplaySettings", INVOKEKIND.INVOKE_FUNC, 7, out instance);
            try
            {
                var update = (UpdateDisplaySettings)Marshal.GetDelegateForFunctionPointer(function, typeof(UpdateDisplaySettings));
                return update(instance, (uint)size.Width, (uint)size.Height, size.PhysicalWidth, size.PhysicalHeight,
                    0u, (uint)size.DesktopScale, size.DeviceScale);
            }
            finally { Marshal.Release(instance); }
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

        internal bool Extended(string property, object value)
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

        internal int Keys(int[] data, bool[] up)
        {
            if (data.Length == 0 || data.Length != up.Length || data.Length > 20) throw new InvalidDataException();
            IntPtr instance;
            IntPtr function = Function("IMsRdpClientNonScriptable", "SendKeys", INVOKEKIND.INVOKE_FUNC, 3, out instance);
            IntPtr keys = Marshal.AllocCoTaskMem(data.Length * 4), states = Marshal.AllocCoTaskMem(data.Length * 2);
            try
            {
                Marshal.Copy(data, 0, keys, data.Length);
                for (int index = 0; index < up.Length; index++) Marshal.WriteInt16(states, index * 2, up[index] ? (short)-1 : (short)0);
                int hr = ((SendKeyArray)Marshal.GetDelegateForFunctionPointer(function, typeof(SendKeyArray)))(instance, data.Length, states, keys);
                Marshal.ThrowExceptionForHR(hr);
                return hr;
            }
            finally { Marshal.FreeCoTaskMem(keys); Marshal.FreeCoTaskMem(states); Marshal.Release(instance); }
        }

        internal bool SetManualClipboard(bool manual)
        {
            const string property = "ManualClipboardSyncEnabled";
            if (!Extended(property, manual)) return false;
            // A setter returning success does not prove a live mode change.
            IntPtr instance = IntPtr.Zero, name = IntPtr.Zero, variant = IntPtr.Zero;
            try
            {
                IntPtr function = Function("IMsRdpExtendedSettings", "Property", INVOKEKIND.INVOKE_PROPERTYGET, 2, out instance);
                name = Marshal.StringToBSTR(property);
                int size = IntPtr.Size == 8 ? 24 : 16;
                variant = Marshal.AllocCoTaskMem(size);
                for (int i = 0; i < size; i++) Marshal.WriteByte(variant, i, 0);
                int hr = ((PutVariant)Marshal.GetDelegateForFunctionPointer(function, typeof(PutVariant)))(instance, name, variant);
                return hr == 0 && Object.Equals(Marshal.GetObjectForNativeVariant(variant), manual);
            }
            catch { return false; }
            finally
            {
                if (variant != IntPtr.Zero) { VariantClear(variant); Marshal.FreeCoTaskMem(variant); }
                if (name != IntPtr.Zero) Marshal.FreeBSTR(name);
                if (instance != IntPtr.Zero) Marshal.Release(instance);
            }
        }

        internal string PublishLocalClipboard(Func<bool> current)
        {
            IntPtr clipboard = IntPtr.Zero, instance = IntPtr.Zero;
            try
            {
                IntPtr getter = Function("IMsRdpClientNonScriptable7", "Clipboard", INVOKEKIND.INVOKE_PROPERTYGET, 1, out instance);
                int hr = ((GetPointer)Marshal.GetDelegateForFunctionPointer(getter, typeof(GetPointer)))(instance, out clipboard);
                Marshal.Release(instance); instance = IntPtr.Zero;
                if (hr != 0 || clipboard == IntPtr.Zero) return "clipboard-controller-unavailable";
                IntPtr check = Function("IMsRdpClipboard", "CanSyncLocalClipboardToRemoteSession", INVOKEKIND.INVOKE_FUNC, 1, out instance, clipboard);
                short allowed;
                hr = ((GetBoolean)Marshal.GetDelegateForFunctionPointer(check, typeof(GetBoolean)))(instance, out allowed);
                Marshal.Release(instance); instance = IntPtr.Zero;
                if (hr != 0) return "clipboard-query-failed";
                if (allowed == 0) return "clipboard-manual-unavailable";
                IntPtr sync = Function("IMsRdpClipboard", "SyncLocalClipboardToRemoteSession", INVOKEKIND.INVOKE_FUNC, 0, out instance, clipboard);
                if (!current()) return "clipboard-cancelled";
                hr = ((InvokeNoArguments)Marshal.GetDelegateForFunctionPointer(sync, typeof(InvokeNoArguments)))(instance);
                return hr == 0 ? null : "clipboard-sync-failed";
            }
            catch (NativeFailure) { return "clipboard-interface-unavailable"; }
            finally
            {
                if (instance != IntPtr.Zero) Marshal.Release(instance);
                if (clipboard != IntPtr.Zero) Marshal.Release(clipboard);
            }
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
        [DispId(12)] void OnRemoteDesktopSizeChange(int width, int height);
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
        public void OnRemoteDesktopSizeChange(int width, int height) { owner.RemoteSizeChanged(width, height); }
        public void OnAuthenticationWarningDisplayed() { owner.CertificateWarning(); }
        public void OnAuthenticationWarningDismissed() { }
        public void OnNetworkStatusChanged(uint quality, int bandwidth, int rtt) { owner.Network(quality, bandwidth, rtt); }
    }

    internal sealed class RdpControl : AxHost
    {
        private ConnectionPointCookie cookie;
        internal RdpEvents Sink;
        internal RdpControl(string classId) : base(classId) { }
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
        private readonly Dictionary<int, PressedMouseButton> pressedButtons = new Dictionary<int, PressedMouseButton>();
        private readonly Stopwatch activityClock = Stopwatch.StartNew();
        private readonly System.Windows.Forms.Timer timer;
        private ComVtable native;
        private volatile bool requestedVisible, locked, closing, clipboardEnabled;
        private bool requestedFocus, connected, warned, inputBlocked, boundsReceived, started, transportReady;
        private bool captureReported, cursorChanged;
        private IntPtr firstDesktopCursor;
        private bool localInputReleased;
        private int pending, clipboardExportPending;
        private readonly object clipboardExportLock = new object();
        private ClipboardExport activeClipboardExport;
        private volatile int clipboardGeneration;
        private uint clipboardSourceSequence, observedSequence;
        private readonly ClipboardSync clipboardSync;
        private FilePaste pendingPaste;
        private ResumePaste resumePaste;
        private bool resumeOnFocus;
        private readonly ClipboardReturn clipboardReturn = new ClipboardReturn();
        private bool suppressPasteKey;
        private readonly System.Windows.Forms.Timer pasteTimer = new System.Windows.Forms.Timer { Interval = 40 };
        private static readonly uint FileGroupW = Native.RegisterClipboardFormat("FileGroupDescriptorW");
        private Rectangle requestedBounds;
        private bool startupCovered, shown;
        private DisplaySize requestedDisplay;
        private long initialLayoutDue;
        private int remoteWidth, remoteHeight;
        private bool remoteSizeReported, layoutDirty;
        private Size lastViewport;

        private long lastActivity = -500;
        private readonly DisplayResize displayResize = new DisplayResize();

        // Only activation may fall back. Never retry configuration, credential
        // submission, certificate decisions or Connect with another control.
        private RdpControl ActivateDesktop(string classId)
        {
            RdpControl candidate = new RdpControl(classId);
            try
            {
                candidate.Dock = DockStyle.None;
                candidate.Enabled = false;
                candidate.ImeMode = ImeMode.NoControl;
                candidate.Sink = new RdpEvents(this);
                System.ComponentModel.ISupportInitialize init = candidate;
                init.BeginInit();
                Controls.Add(candidate);
                init.EndInit();
                if (candidate.Handle == IntPtr.Zero) throw new NativeFailure("unavailable-activex-window");
                return candidate;
            }
            catch
            {
                // EndInit may fail after the child has already been attached.
                // Dispose detaches the child and releases its ActiveX event sink.
                candidate.Dispose();
                throw;
            }
        }

        internal HostForm(IntPtr parent, Dictionary<string, object> packet)
        {
            parentWindow = parent; threadId = Native.GetCurrentThreadId(); requestedBounds = Wire.Rect(packet);
            FormBorderStyle = FormBorderStyle.None; ShowInTaskbar = false; StartPosition = FormStartPosition.Manual; AutoScaleMode = AutoScaleMode.None;
            BackColor = Color.FromArgb(19, 20, 29);
            ImeMode = ImeMode.NoControl;
            int controlVersion;
            desktop = RdpControlVersions.TryCreate<RdpControl>(ActivateDesktop, out controlVersion);
            if (desktop == null) throw new NativeFailure("unavailable-activex-versions");
            Wire.Send(new { type = "metrics", rdpControlVersion = controlVersion });
            CreateControl();
            Native.BindOwner(Handle, parentWindow);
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
            clipboardSync = new ClipboardSync(native.SetManualClipboard);
            if (!clipboardSync.Supported) advanced.RedirectClipboard = false;
            bool textProcessing = native.Extended("RedirectTextProcessing", true);
            bool urcp = native.Extended("UseURCP", true), hardware = native.Extended("EnableHardwareMode", true);
            native.Password(Wire.Text(packet, "password", 8192, true));
            packet["password"] = null;
            Application.AddMessageFilter(this);
            pasteTimer.Tick += delegate { AdvanceFilePaste(); AdvanceResumePaste(); };
            timer = new System.Windows.Forms.Timer { Interval = 250 };
            timer.Tick += delegate
            {
                if (!Native.IsWindow(parentWindow)) { Shutdown("parent-closed"); return; }
                // The workspace and the desktop have independent foreground roots.
                if ((captureReported || pressedKeys.Count != 0 || pressedButtons.Count != 0) && (!DesktopHasFocus() || !ViewIsForeground())) ReleaseInput(false);
                if (!closing) ApplyVisibility();
                if (!closing && started && !connected) UpdateClipboard();
                if (!closing && connected)
                {
                    if (!captureReported && CanReceiveInput() && DesktopHasFocus()) ReportCapture();
                    UpdateClipboard();
                    ObserveClipboardFiles();
                }
                if (!closing && connected && !cursorChanged && CanReceiveInput()) ObserveDesktopCursor();
            };
            timer.Start();
            Wire.Send(new { type = "metrics", engine = "mstscax", ownedDesktop = true, transport = (string)null, udp = (bool?)null, rttMs = (int?)null, bandwidthKbps = (int?)null, urcpRequested = urcp, hardwareDecodeRequested = hardware, keyboardRedirected = true, textProcessingRequested = textProcessing });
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
            resumeOnFocus = connected && requestedVisible && !localInputReleased && !locked && !inputBlocked;
            PauseClipboard("focus");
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
                    DisplaySize next = DisplaySize.FromViewport(
                        value.ContainsKey("displayWidth") ? Wire.Integer(value, "displayWidth", 1, 8192) : rectangle.Width,
                        value.ContainsKey("displayHeight") ? Wire.Integer(value, "displayHeight", 1, 8192) : rectangle.Height,
                        value.ContainsKey("displayScale") ? Wire.Integer(value, "displayScale", 100, 500) : 100);
                    if (!started && !next.SameLayout(requestedDisplay)) initialLayoutDue = activityClock.ElapsedMilliseconds + 150;
                    requestedDisplay = next;
                }
                if (!visible || !focus) { resumeOnFocus = false; PauseClipboard("hidden"); ReleaseInput(); }
                if (closing) return;
                requestedBounds = rectangle; requestedVisible = visible; requestedFocus = focus; boundsReceived = true;
                ApplyVisibility();
            }
            else if (type == "input-blocked")
            {
                inputBlocked = Wire.Boolean(value, "blocked");
                if (inputBlocked) { resumeOnFocus = false; PauseClipboard("blocked"); ReleaseInput(false); }
            }
            else if (type == "suspend")
            {
                locked = Wire.Boolean(value, "locked");
                if (locked)
                {
                    resumeOnFocus = false;
                    clipboardEnabled = false;
                    PauseClipboard("locked");
                    if (value.ContainsKey("request")) Wire.Send(new { type = "clipboard-paused", request = Request(value) });
                    ReleaseInput();
                    if (closing) return;
                    requestedFocus = false; PauseDialogs();
                }
                ApplyVisibility();
            }
            else if (type == "clipboard-enable")
            {
                clipboardEnabled = Wire.Boolean(value, "enabled") && !locked;
                if (!clipboardEnabled) CancelResumePaste();
                UpdateClipboard();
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
                StringCollection paths;
                try { paths = LocalFiles(value); }
                catch { FileFailure(request, "clipboard-invalid-files"); return; }
                bool plugin = value.ContainsKey("plugin") && Wire.Boolean(value, "plugin");
                if (plugin && (paths.Count != 1 || Path.GetFileName(paths[0]) != "TermDeskFiles.exe"))
                { FileFailure(request, "clipboard-invalid-files"); return; }
                if (pendingPaste != null || resumePaste != null) { FileFailure(request, "clipboard-busy"); return; }
                resumeOnFocus = false;
                UpdateClipboard();
                if (!clipboardSync.Supported) { FileFailure(request, "clipboard-unsupported"); return; }
                if (!ClipboardAllowed()) { FileFailure(request, "clipboard-inactive"); return; }
                // An explicit file send can start in the local file pane.
                // Only hand it back inside an already foreground workspace.
                if (!plugin && !localInputReleased)
                {
                    if (Native.GetForegroundWindow() == parentWindow) Native.SetForegroundWindow(Handle);
                    if (Native.GetForegroundWindow() == Handle && !DesktopHasFocus()) desktop.Focus();
                    if (!ClipboardAllowed()) { FileFailure(request, "clipboard-inactive"); return; }
                }
                try
                {
                    var data = new System.Windows.Forms.DataObject();
                    data.SetFileDropList(paths);
                    using (var copy = new MemoryStream(BitConverter.GetBytes(1)))
                    {
                        data.SetData("Preferred DropEffect", false, copy);
                        Clipboard.SetDataObject(data, true);
                    }
                }
                catch { FileFailure(request, "clipboard-write-failed"); return; }
                uint sequence = Native.GetClipboardSequenceNumber();
                if (!ClipboardAllowed() || sequence == 0 || !Native.IsClipboardFormatAvailable(15))
                { FileFailure(request, "clipboard-local-changed"); return; }
                observedSequence = sequence;
                clipboardReturn.Observe(sequence);
                Wire.Send(new { type = "clipboard-progress", stage = "file-auto" });
                if (clipboardSourceSequence != 0)
                {
                    clipboardSourceSequence = 0;
                    clipboardGeneration = clipboardGeneration == Int32.MaxValue ? 1 : clipboardGeneration + 1;
                    Wire.Send(new { type = "clipboard-files", generation = clipboardGeneration, files = new object[0] });
                }
                pendingPaste = new FilePaste(request, plugin, sequence, activityClock.ElapsedMilliseconds);
                pasteTimer.Start();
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
                if (action != "ctrl-alt-del")
                {
                    string request = Request(value);
                    FilePaste operation = pendingPaste;
                    pendingPaste = null;
                    if (resumePaste == null) pasteTimer.Stop();
                    string code = operation == null || !operation.Offered || operation.Plugin != (action == "paste-plugin")
                        ? "clipboard-cancelled" : operation.Check(ClipboardAllowed(), Native.GetClipboardSequenceNumber(),
                            activityClock.ElapsedMilliseconds, FilePasteTargetReady(operation));
                    if (code == null)
                    {
                        try { SendPaste(); }
                        catch { code = "clipboard-paste-failed"; }
                    }
                    Wire.Send(new { type = "clipboard-paste", request = request, success = code == null, code = code });
                    if (code == null) Activity();
                    return;
                }
                if (!connected || !ViewIsForeground()) return;
                native.Keys(new[] { 0x001d0001, 0x00380001, 0x01530001, unchecked((int)0xc1530001), unchecked((int)0xc0380001), unchecked((int)0xc01d0001) }, new[] { false, false, false, true, true, true });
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
                UpdateClipboard();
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

        private bool ClipboardAllowed() { return connected && clipboardEnabled && requestedFocus && clipboardSync.Ready && ViewIsForeground(); }

        private string pauseReason = "waiting";
        private void ClipboardCapabilities()
        {
            bool available = clipboardSync.Supported;
            Wire.Send(new { type = "clipboard-capabilities", nativeSync = available, active = clipboardSync.Active,
                pausedBy = clipboardSync.Active ? null : pauseReason,
                text = available, files = available });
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
            System.Collections.IList list = raw as System.Collections.IList;
            if (list == null || list.Count == 0 || list.Count > 64) throw new InvalidDataException();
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
            resumeOnFocus = false;
            localInputReleased = true;
            clipboardEnabled = false;
            PauseClipboard("released");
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
                DesktopSurface fit = DisplaySize.Fit(remoteWidth, remoteHeight, requestedBounds.Width, requestedBounds.Height);
                Rectangle content = new Rectangle(fit.X, fit.Y, fit.Width, fit.Height);
                if (desktop.Bounds != content) desktop.Bounds = content;
                if (connected && (layoutDirty || lastViewport != requestedBounds.Size))
                {
                    layoutDirty = false;
                    lastViewport = requestedBounds.Size;
                    Wire.Send(new { type = "metrics", viewportWidth = lastViewport.Width, viewportHeight = lastViewport.Height,
                        pixelAligned = desktop.ClientSize.Width == remoteWidth && desktop.ClientSize.Height == remoteHeight,
                        remoteWidth = remoteSizeReported ? (int?)remoteWidth : null,
                        remoteHeight = remoteSizeReported ? (int?)remoteHeight : null });
                }
            }
            if (shown != show)
            {
                shown = show;
                if (!show) { PauseClipboard("hidden"); ReleaseInput(); }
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
            if (!started && show && boundsReceived && requestedFocus && !localInputReleased &&
                activityClock.ElapsedMilliseconds >= initialLayoutDue && ViewIsForeground())
            {
                started = true; Wire.State("connecting", "starting");
                try
                {
                    // Keep physical pixels even if the control rejects the DPI hint.
                    DisplaySize size = requestedDisplay;
                    bool scaleAccepted = size.SetInitialScale(native.Extended);
                    dynamic control = desktop.Ocx;
                    control.DesktopWidth = size.Width; control.DesktopHeight = size.Height;
                    remoteWidth = size.Width; remoteHeight = size.Height;
                    remoteSizeReported = false;
                    displayResize.Reset(size);
                    if (!scaleAccepted) displayResize.RetryOnce(activityClock.ElapsedMilliseconds);
                    Wire.Send(new { type = "metrics", desktopWidth = size.Width, desktopHeight = size.Height,
                        requestedDesktopScale = size.DesktopScale, initialScaleAccepted = scaleAccepted,
                        viewportWidth = requestedBounds.Width, viewportHeight = requestedBounds.Height });
                    // Let the control initialize its native clipboard listener
                    // during negotiation, only with an exclusive foreground grant.
                    UpdateClipboard();
                    control.Connect();
                }
                catch { Fatal("activex-connect-failure"); }
            }
        }

        // Do not re-enter the control from its COM callback. ApplyVisibility
        // reconciles the child and viewport on the next message or timer tick.
        internal void RemoteSizeChanged(int width, int height)
        {
            if (closing || width <= 0 || height <= 0 || width > DisplaySize.Maximum || height > DisplaySize.Maximum) return;
            remoteWidth = width; remoteHeight = height;
            remoteSizeReported = layoutDirty = true;
        }

        private void UpdateDisplay(DisplaySize size)
        {
            int hr;
            try { hr = native.UpdateDisplay(size); }
            catch (Exception error) { hr = Marshal.GetHRForException(error); }
            if (hr != 0) displayResize.RetryOnce(activityClock.ElapsedMilliseconds);
            // S_OK acknowledges the request. Only the size event confirms a change.
            Wire.Send(new { type = "metrics", requestedDesktopWidth = size.Width, requestedDesktopHeight = size.Height,
                requestedDesktopScale = size.DesktopScale, displayUpdateAccepted = hr == 0,
                displayUpdateError = hr == 0 ? null : "0x" + hr.ToString("X8", CultureInfo.InvariantCulture) });
        }

        private void ReportCapture()
        {
            captureReported = true;
            Wire.Send(new { type = "input-captured", desktopFocused = Native.GetAncestor(Native.GetForegroundWindow(), Native.GaRoot) == Handle });
        }

        private void UpdateClipboard()
        {
            if (!started || !requestedFocus || !ViewIsForeground())
            {
                if (connected && requestedVisible && requestedFocus && clipboardSync.Active && !locked && !inputBlocked && !localInputReleased)
                    resumeOnFocus = true;
                PauseClipboard("focus");
                return;
            }
            // The first V can arrive before Electron processes desktop-focus.
            // An outstanding grant is distinct from an explicit revocation.
            if (!clipboardEnabled) { if (clipboardSync.Active) PauseClipboard("waiting"); return; }
            bool wasActive = clipboardSync.Active, supported = clipboardSync.Supported;
            if (!clipboardSync.Update(true, BeforeAutomaticClipboard)) IsolationFailure();
            if (supported != clipboardSync.Supported || wasActive != clipboardSync.Active) ClipboardCapabilities();
        }

        private bool BeforeAutomaticClipboard()
        {
            // We have the lease and the control is still paused. Only catch up
            // for a return to the same desktop, never for a passive tab switch.
            bool resume = connected && (resumeOnFocus || resumePaste != null);
            resumeOnFocus = false;
            if (!clipboardEnabled || !requestedFocus || !ViewIsForeground()) return false;
            uint sequence = Native.GetClipboardSequenceNumber();
            if (resume && pendingPaste == null && !localInputReleased)
            {
                string stage = clipboardReturn.Resume(sequence, activityClock.ElapsedMilliseconds, LocalPasteFormat,
                    () => native.PublishLocalClipboard(() => connected && clipboardEnabled && requestedFocus &&
                        ViewIsForeground() && Native.GetClipboardSequenceNumber() == sequence));
                if (stage != null) Wire.Send(new { type = "clipboard-progress", stage = stage });
            }
            clipboardReturn.Observe(sequence);
            return clipboardEnabled && requestedFocus && ViewIsForeground();
        }

        private void PauseClipboard(string reason = "waiting")
        {
            if (clipboardSync == null) return;
            CancelResumePaste();
            bool wasActive = clipboardSync.Active;
            if (wasActive) pauseReason = reason;
            if (!clipboardSync.Update(false)) IsolationFailure();
            CancelFilePaste("clipboard-cancelled");
            if (wasActive && !closing) ClipboardCapabilities();
        }

        private static void IsolationFailure()
        {
            // An unverified pause must not leave a background clipboard listener.
            Wire.State("error", "clipboard-isolation-failed");
            Environment.Exit(2);
        }

        private void ObserveClipboardFiles()
        {
            if (!ClipboardAllowed()) return;
            uint sequence = Native.GetClipboardSequenceNumber();
            clipboardReturn.Observe(sequence);
            if (sequence == observedSequence) return;
            observedSequence = sequence;
            // Only discover this control's virtual files for the drag-out UI.
            // Never read text, enumerate local copies, or trigger a second sync.
            bool owned = OwnsClipboard();
            if (owned)
                Wire.Send(new { type = "clipboard-progress", stage = "remote-update" });
            if (clipboardSourceSequence != 0 || owned &&
                (Native.IsClipboardFormatAvailable(FileGroupW) || Native.IsClipboardFormatAvailable(15))) AnnounceRemoteFiles();
        }

        private static bool OwnsClipboard()
        {
            uint process;
            IntPtr owner = Native.GetClipboardOwner();
            return owner != IntPtr.Zero && Native.GetWindowThreadProcessId(owner, out process) != 0 && process == Native.GetCurrentProcessId();
        }

        private static void FileFailure(string request, string code)
        {
            Wire.Send(new { type = "clipboard-set-files", request = request, success = false, code = code });
        }

        private void SendPaste()
        {
            int result;
            // Include Ctrl explicitly in the control's atomic key sequence.
            // A held Ctrl is released by its physical up or ReleaseInput.
            if (pressedKeys.Contains(0x001d0000) || pressedKeys.Contains(0x011d0000))
                result = native.Keys(new[] { pressedKeys.Contains(0x001d0000) ? 0x001d0001 : 0x011d0001,
                    0x002f0001, unchecked((int)0xc02f0001) }, new[] { false, false, true });
            else
                result = native.Keys(new[] { 0x001d0001, 0x002f0001, unchecked((int)0xc02f0001), unchecked((int)0xc01d0001) }, new[] { false, false, true, true });
            if (result != 0) throw new InvalidOperationException();
            Wire.Send(new { type = "clipboard-progress", stage = "paste-sent" });
        }

        private void CancelResumePaste()
        {
            if (resumePaste == null) return;
            resumePaste = null;
            if (pendingPaste == null) pasteTimer.Stop();
        }

        private static bool LocalPasteFormat()
        {
            const uint UnicodeText = 13, Text = 1, FileDrop = 15;
            if (!Native.IsClipboardFormatAvailable(UnicodeText) && !Native.IsClipboardFormatAvailable(Text) &&
                !Native.IsClipboardFormatAvailable(FileDrop) && !Native.IsClipboardFormatAvailable(FileGroupW)) return false;
            IntPtr owner = Native.GetClipboardOwner();
            if (owner == IntPtr.Zero) return true;
            uint pid;
            if (Native.GetWindowThreadProcessId(owner, out pid) == 0 || pid == Native.GetCurrentProcessId()) return false;
            // A sibling RDP helper owns a remote copy, not a missed local copy.
            try
            {
                using (Process source = Process.GetProcessById((int)pid))
                    return !String.Equals(source.ProcessName, "termdesk-rdp-host", StringComparison.OrdinalIgnoreCase);
            }
            catch { return false; }
        }

        private void AdvanceResumePaste()
        {
            ResumePaste operation = resumePaste;
            if (operation == null) return;
            if (!clipboardSync.Active && clipboardEnabled) UpdateClipboard();
            if (resumePaste != operation) return;
            uint sequence = Native.GetClipboardSequenceNumber();
            long now = activityClock.ElapsedMilliseconds;
            string code = operation.Advance(now, CanReceiveInput() && DesktopHasFocus(),
                ClipboardAllowed() && !clipboardReturn.Waiting(sequence, now), sequence, SendPaste);
            if (resumePaste != operation || !operation.Finished) return;
            CancelResumePaste();
            if (code == null) Activity();
            else if (code != "clipboard-cancelled")
                Wire.Send(new { type = "clipboard-error", requestId = "resume-paste", code = code });
        }

        private void CancelFilePaste(string code)
        {
            FilePaste operation = pendingPaste;
            if (operation == null) return;
            pendingPaste = null; pasteTimer.Stop();
            if (!operation.Offered && !closing) FileFailure(operation.Request, code);
        }

        private bool FilePasteTargetReady(FilePaste operation)
        {
            return operation.Plugin || (CanReceiveInput() && Native.GetForegroundWindow() == Handle &&
                DesktopHasFocus() && Control.ModifierKeys == Keys.None && pressedKeys.Count == 0 &&
                pressedButtons.Count == 0 && Control.MouseButtons == MouseButtons.None);
        }

        private void AdvanceFilePaste()
        {
            FilePaste operation = pendingPaste;
            if (operation == null) return;
            long now = activityClock.ElapsedMilliseconds;
            string code = operation.Advance(ClipboardAllowed(), Native.GetClipboardSequenceNumber(), now, FilePasteTargetReady(operation),
                () => Wire.Send(new { type = "clipboard-set-files", request = operation.Request, success = true }));
            if (code != null && pendingPaste == operation) CancelFilePaste(code);
        }

        private void AnnounceRemoteFiles()
        {
            clipboardGeneration = clipboardGeneration == Int32.MaxValue ? 1 : clipboardGeneration + 1;
            clipboardSourceSequence = 0;
            ClipboardFiles.Description[] files = new ClipboardFiles.Description[0];
            if (OwnsClipboard() && (Native.IsClipboardFormatAvailable(FileGroupW) || Native.IsClipboardFormatAvailable(15)))
            {
                try
                {
                    ClipboardFiles.Description[] current = ClipboardFiles.Describe();
                    if (ClipboardAllowed() && OwnsClipboard()) { files = current; observedSequence = clipboardSourceSequence = Native.GetClipboardSequenceNumber(); }
                }
                catch { /* The system clipboard can still be pasted into Explorer. */ }
            }
            Wire.Send(new { type = "clipboard-files", generation = clipboardGeneration, files = files });
        }

        public bool PreFilterMessage(ref Message message)
        {
            if (closing || !desktop.IsHandleCreated || message.HWnd != desktop.Handle && !Native.IsChild(desktop.Handle, message.HWnd)) return false;
            int id = message.Msg;
            bool keyboard = id >= 0x100 && id <= 0x109, mouse = id >= 0x200 && id <= 0x20e;
            if (!keyboard && !mouse) return false;
            bool down = id == 0x100 || id == 0x104;
            bool v = message.WParam.ToInt64() == (int)Keys.V && (down || id == 0x101 || id == 0x105);
            if (v && suppressPasteKey)
            {
                if (!down) { suppressPasteKey = false; return true; }
                if ((message.LParam.ToInt64() & 0x40000000) != 0) return true;
                suppressPasteKey = false; // key-up went to a different window
            }
            if (mouse && (id == 0x201 || id == 0x204 || id == 0x207) && ViewIsForeground())
            {
                CancelResumePaste();
                localInputReleased = false; requestedFocus = true;
                if (!captureReported || !clipboardEnabled) ReportCapture();
                CancelFilePaste("clipboard-cancelled");
                if (id == 0x204 && clipboardEnabled && !clipboardSync.Active) UpdateClipboard();
            }
            if (!CanReceiveInput()) return true;
            if (keyboard && !captureReported && DesktopHasFocus()) ReportCapture();
            if ((id == 0x100 || id == 0x104) && (Control.ModifierKeys & (Keys.Control | Keys.Alt | Keys.Shift)) == (Keys.Control | Keys.Alt | Keys.Shift))
            {
                ReleaseCapture(); return true;
            }
            if (down) CancelFilePaste("clipboard-cancelled");
            if (v && id == 0x100 && Control.ModifierKeys == Keys.Control && connected)
            {
                if (!clipboardSync.Supported)
                {
                    Wire.Send(new { type = "clipboard-error", requestId = "resume-paste", code = "clipboard-unsupported" });
                    return false;
                }
                uint sequence = Native.GetClipboardSequenceNumber();
                if (resumePaste != null && resumePaste.Sequence != sequence) CancelResumePaste();
                if (resumePaste != null || !ClipboardAllowed() || clipboardReturn.Waiting(sequence, activityClock.ElapsedMilliseconds))
                {
                    suppressPasteKey = true;
                    if (resumePaste == null) resumePaste = new ResumePaste(sequence, activityClock.ElapsedMilliseconds);
                    Wire.Send(new { type = "clipboard-progress", stage = "paste-pending" });
                    pasteTimer.Start();
                    return true;
                }
                Wire.Send(new { type = "clipboard-progress", stage = "native-paste" });
            }
            if (down) CancelResumePaste();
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
            CancelResumePaste();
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
        internal void LoginComplete() { if (!closing) { connected = true; ClipboardCapabilities(); Wire.State("connected", "login-complete"); } }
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
            closing = true; if (timer != null) timer.Stop(); PauseClipboard(); ReleaseInput(); CancelDialogs(); Visible = false;
            try { dynamic control = desktop.Ocx; if (control.Connected != 0) control.Disconnect(); } catch { }
            try { if (native != null) native.Password(""); } catch { }
            Application.RemoveMessageFilter(this);
            pasteTimer.Dispose();
            clipboardEnabled = false;
            desktop.Dispose(); if (clipboardSync != null) clipboardSync.Dispose(); if (native != null) { native.Dispose(); native = null; }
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
