using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;
using System.Text;

namespace TermDesk.RdpPrototype
{
    [StructLayout(LayoutKind.Sequential)]
    public struct DropPoint { public int X, Y; }

    [ComVisible(true), Guid("00000122-0000-0000-C000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface INativeFileDropTarget
    {
        [PreserveSig] int DragEnter([MarshalAs(UnmanagedType.Interface)] IDataObject data, uint keys, DropPoint point, ref uint effect);
        [PreserveSig] int DragOver(uint keys, DropPoint point, ref uint effect);
        [PreserveSig] int DragLeave();
        [PreserveSig] int Drop([MarshalAs(UnmanagedType.Interface)] IDataObject data, uint keys, DropPoint point, ref uint effect);
    }

    // AxHost intentionally does not expose WinForms drag events. Register a
    // separate OLE target only if the control has no existing target of its own.
    [ComVisible(true), ClassInterface(ClassInterfaceType.None)]
    public sealed class NativeFileDropTarget : INativeFileDropTarget, IDisposable
    {
        [DllImport("ole32.dll")] private static extern int OleInitialize(IntPtr reserved);
        [DllImport("ole32.dll")] private static extern void OleUninitialize();
        [DllImport("ole32.dll")] private static extern int RegisterDragDrop(IntPtr window, [MarshalAs(UnmanagedType.Interface)] INativeFileDropTarget target);
        [DllImport("ole32.dll")] private static extern int RevokeDragDrop(IntPtr window);
        [DllImport("ole32.dll")] private static extern void ReleaseStgMedium(ref STGMEDIUM medium);
        [DllImport("shell32.dll", CharSet = CharSet.Unicode)] private static extern uint DragQueryFile(IntPtr drop, uint index, StringBuilder file, uint length);

        private readonly IntPtr window;
        private readonly Func<bool> allowed;
        private readonly Action<string[]> received;
        private bool initialized, available, offered;

        internal NativeFileDropTarget(IntPtr value, Func<bool> canDrop, Action<string[]> onDrop)
        {
            window = value; allowed = canDrop; received = onDrop;
            int initializedResult = OleInitialize(IntPtr.Zero);
            initialized = initializedResult >= 0;
            if (initialized) available = RegisterDragDrop(window, this) == 0;
        }

        internal bool Available { get { return available; } }
        private static FORMATETC Format() { return new FORMATETC { cfFormat = 15, dwAspect = DVASPECT.DVASPECT_CONTENT, lindex = -1, tymed = TYMED.TYMED_HGLOBAL }; }
        private bool CanOffer(IDataObject data)
        {
            if (!available || !allowed() || data == null) return false;
            FORMATETC format = Format();
            try { return data.QueryGetData(ref format) == 0; } catch { return false; }
        }

        public int DragEnter(IDataObject data, uint keys, DropPoint point, ref uint effect)
        {
            offered = CanOffer(data); effect = offered && (effect & 1) != 0 ? 1U : 0U; return 0;
        }
        public int DragOver(uint keys, DropPoint point, ref uint effect) { effect = offered && allowed() && (effect & 1) != 0 ? 1U : 0U; return 0; }
        public int DragLeave() { offered = false; return 0; }
        public int Drop(IDataObject data, uint keys, DropPoint point, ref uint effect)
        {
            bool copyOffered = (effect & 1) != 0; effect = 0; offered = false;
            if (!copyOffered || !CanOffer(data)) return 0;
            STGMEDIUM medium = new STGMEDIUM(); bool acquired = false;
            try
            {
                FORMATETC format = Format(); data.GetData(ref format, out medium); acquired = true;
                if (medium.tymed != TYMED.TYMED_HGLOBAL || medium.unionmember == IntPtr.Zero) return 0;
                uint count = DragQueryFile(medium.unionmember, UInt32.MaxValue, null, 0);
                if (count == 0 || count > 64) return 0;
                string[] paths = new string[count]; int totalBytes = 0;
                for (uint index = 0; index < count; index++)
                {
                    uint length = DragQueryFile(medium.unionmember, index, null, 0);
                    if (length == 0 || length > 4096) return 0;
                    StringBuilder path = new StringBuilder((int)length + 1);
                    if (DragQueryFile(medium.unionmember, index, path, length + 1) != length) return 0;
                    string text = path.ToString();
                    if (!Path.IsPathRooted(text)) return 0;
                    foreach (char character in text) if (Char.IsControl(character)) return 0;
                    totalBytes += Encoding.UTF8.GetByteCount(text);
                    if (totalBytes > 24 * 1024) return 0;
                    paths[index] = text;
                }
                if (allowed()) { received(paths); effect = 1; }
            }
            catch { /* An invalid/drop-cancelled data object never reaches the main process. */ }
            finally { if (acquired) ReleaseStgMedium(ref medium); }
            return 0;
        }
        public void Dispose()
        {
            if (available) { RevokeDragDrop(window); available = false; }
            if (initialized) { OleUninitialize(); initialized = false; }
        }
    }
}
