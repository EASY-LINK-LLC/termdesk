using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;
using ComDataObject = System.Runtime.InteropServices.ComTypes.IDataObject;
using ComStream = System.Runtime.InteropServices.ComTypes.IStream;

namespace TermDesk.RdpPrototype
{
    [ComVisible(true), Guid("00000121-0000-0000-C000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IClipboardDropSource
    {
        [PreserveSig] int QueryContinueDrag([MarshalAs(UnmanagedType.Bool)] bool escape, uint keyState);
        [PreserveSig] int GiveFeedback(uint effect);
    }
    [ComVisible(true), ClassInterface(ClassInterfaceType.None)]
    public sealed class ClipboardDropSource : IClipboardDropSource
    {
        private readonly Func<bool> cancelled;
        internal ClipboardDropSource(Func<bool> shouldCancel) { cancelled = shouldCancel; }
        public int QueryContinueDrag(bool escape, uint keyState)
        {
            bool stop = escape;
            try { stop = stop || cancelled != null && cancelled(); } catch { stop = true; }
            if (stop) return 0x00040101; // DRAGDROP_S_CANCEL
            return (keyState & 3) == 0 ? 0x00040100 : 0;
        }
        public int GiveFeedback(uint effect) { return 0x00040102; }
    }
    // Called only on the host STA after an explicit user file-copy/export action.
    // Never modifies the source clipboard or acknowledges a cut/move operation.
    internal static class ClipboardFiles
    {
        internal const int MaximumRoots = 64, MaximumEntries = 512, ChunkBytes = 65536;
        private const int DescriptorBytes = 592;
        private const uint CfHDrop = 15, FileAttributeDirectory = 0x10, FileAttributeReparse = 0x400;
        private static readonly UnicodeEncoding StrictUnicode = new UnicodeEncoding(false, false, true);

        [DllImport("ole32.dll")] private static extern int OleGetClipboard(out ComDataObject value);
        [DllImport("ole32.dll")] private static extern int OleInitialize(IntPtr reserved);
        [DllImport("ole32.dll")] private static extern void OleUninitialize();
        [DllImport("ole32.dll")] private static extern void ReleaseStgMedium(ref STGMEDIUM value);
        [DllImport("ole32.dll")] private static extern int DoDragDrop(ComDataObject data, IClipboardDropSource source, uint allowed, out uint effect);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern uint RegisterClipboardFormat(string name);
        [DllImport("kernel32.dll")] private static extern UIntPtr GlobalSize(IntPtr memory);
        [DllImport("kernel32.dll")] private static extern IntPtr GlobalLock(IntPtr memory);
        [DllImport("kernel32.dll")] private static extern bool GlobalUnlock(IntPtr memory);
        [DllImport("shell32.dll", CharSet = CharSet.Unicode)] private static extern uint DragQueryFile(IntPtr drop, uint index, StringBuilder name, uint count);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern SafeFileHandle CreateFile(string name, uint access, uint sharing, IntPtr security, uint creation, uint flags, IntPtr template);
        [DllImport("kernel32.dll", SetLastError = true)] private static extern bool GetFileInformationByHandle(SafeFileHandle handle, out NativeFileInfo info);
        [StructLayout(LayoutKind.Sequential)]
        private struct NativeFileInfo
        {
            internal uint Attributes;
            internal System.Runtime.InteropServices.ComTypes.FILETIME Creation, Access, Write;
            internal uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
        }


        private sealed class Item
        {
            internal string Source, Relative;
            internal bool Directory;
            internal long? Size;
            internal int Index;
        }
        internal sealed class Description
        {
            public int index;
            public string name;
            public long size;
            public bool directory;
        }

        private sealed class Budget
        {
            internal readonly string Root;
            internal readonly long Maximum;
            internal readonly Func<bool> Cancelled;
            internal long Written;
            internal int Entries;
            internal readonly List<string> CreatedFiles = new List<string>();
            internal readonly List<string> CreatedDirectories = new List<string>();
            internal Budget(string directory, long maximum, Func<bool> cancelled)
            {
                if (maximum <= 0) throw Failure("clipboard-files-budget");
                Root = ValidateDestination(directory); Maximum = maximum; Cancelled = cancelled;
                CheckSpace(Math.Min(ChunkBytes, maximum));
            }
            internal void CheckCancelled() { if (Cancelled != null && Cancelled()) throw Failure("clipboard-files-cancelled"); }
            internal void Count() { CheckCancelled(); if (++Entries > MaximumEntries) throw Failure("clipboard-files-entry-limit"); }
            internal void CheckSpace(long count)
            {
                CheckCancelled();
                if (count < 0 || count > Maximum - Written) throw Failure("clipboard-files-budget");
                string drive = Path.GetPathRoot(Root);
                if (new DriveInfo(drive).AvailableFreeSpace < count) throw Failure("clipboard-files-disk-space");
            }
            internal void Write(FileStream destination, byte[] bytes, int count)
            {
                CheckSpace(count); destination.Write(bytes, 0, count); Written += count;
            }
            internal string PathFor(string relative)
            {
                string value = Path.GetFullPath(Path.Combine(Root, relative));
                if (!value.StartsWith(Root + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase)) throw Failure("clipboard-files-path");
                return value;
            }
            internal void DirectoryFor(string directory)
            {
                if (String.Equals(directory, Root, StringComparison.OrdinalIgnoreCase)) return;
                if (Directory.Exists(directory)) { EnsureNoReparseChain(directory); return; }
                DirectoryFor(Path.GetDirectoryName(directory)); Count();
                Directory.CreateDirectory(directory); CreatedDirectories.Add(directory);
                EnsureNoReparseChain(directory);
            }
            internal void CleanPartial()
            {
                foreach (string file in CreatedFiles) try { File.Delete(file); } catch { }
                for (int index = CreatedDirectories.Count - 1; index >= 0; index--) try { Directory.Delete(CreatedDirectories[index], false); } catch { }
            }
        }

        private static InvalidDataException Failure(string code) { return new InvalidDataException(code); }
        private static FORMATETC Format(uint id, TYMED medium, int index)
        {
            return new FORMATETC { cfFormat = unchecked((short)id), dwAspect = DVASPECT.DVASPECT_CONTENT, lindex = index, ptd = IntPtr.Zero, tymed = medium };
        }
        private static bool Has(ComDataObject data, uint id, TYMED medium)
        {
            FORMATETC format = Format(id, medium, -1);
            try { return data.QueryGetData(ref format) == 0; } catch { return false; }
        }
        internal static string[] Export(string directory, long budgetBytes) { return Export(directory, budgetBytes, null); }
        internal static string[] Export(string directory, long budgetBytes, Func<bool> cancelled)
        {
            if (Thread.CurrentThread.GetApartmentState() != ApartmentState.STA) throw Failure("clipboard-files-sta-required");
            Marshal.ThrowExceptionForHR(OleInitialize(IntPtr.Zero));
            try
            {
                ComDataObject data;
                Marshal.ThrowExceptionForHR(OleGetClipboard(out data));
                if (data == null) throw Failure("clipboard-files-unavailable");
                try { return ExportDataObject(data, directory, budgetBytes, cancelled); }
                finally { if (Marshal.IsComObject(data)) Marshal.ReleaseComObject(data); }
            }
            finally { OleUninitialize(); }
        }
        internal static bool BeginDrag() { return BeginDrag(null); }
        internal static bool BeginDrag(Func<bool> cancelled)
        {
            if (Thread.CurrentThread.GetApartmentState() != ApartmentState.STA) throw Failure("clipboard-files-sta-required");
            Marshal.ThrowExceptionForHR(OleInitialize(IntPtr.Zero));
            try
            {
                ComDataObject data;
                Marshal.ThrowExceptionForHR(OleGetClipboard(out data));
                if (data == null) throw Failure("clipboard-files-unavailable");
                try
                {
                    uint descriptor = RegisterClipboardFormat("FileGroupDescriptorW");
                    if (!(descriptor != 0 && Has(data, descriptor, TYMED.TYMED_HGLOBAL)) && !Has(data, CfHDrop, TYMED.TYMED_HGLOBAL)) throw Failure("clipboard-files-unavailable");
                    uint effect; int result = DoDragDrop(data, new ClipboardDropSource(cancelled), 1, out effect);
                    Marshal.ThrowExceptionForHR(result);
                    return result == 0x00040100 && (effect & 1) != 0;
                }
                finally { if (Marshal.IsComObject(data)) Marshal.ReleaseComObject(data); }
            }
            finally { OleUninitialize(); }
        }
        internal static Description[] Describe()
        {
            if (Thread.CurrentThread.GetApartmentState() != ApartmentState.STA) throw Failure("clipboard-files-sta-required");
            Marshal.ThrowExceptionForHR(OleInitialize(IntPtr.Zero));
            try
            {
                ComDataObject data;
                Marshal.ThrowExceptionForHR(OleGetClipboard(out data));
                if (data == null) throw Failure("clipboard-files-unavailable");
                try { return DescribeDataObject(data); }
                finally { if (Marshal.IsComObject(data)) Marshal.ReleaseComObject(data); }
            }
            finally { OleUninitialize(); }
        }
        internal static Description[] DescribeDataObject(ComDataObject data)
        {
            uint descriptor = RegisterClipboardFormat("FileGroupDescriptorW");
            List<Description> result = new List<Description>();
            Dictionary<string, Description> roots = new Dictionary<string, Description>(StringComparer.OrdinalIgnoreCase);
            if (descriptor != 0 && Has(data, descriptor, TYMED.TYMED_HGLOBAL))
            {
                foreach (Item item in ReadDescriptorItems(data, descriptor))
                {
                    string name = item.Relative.Split(Path.DirectorySeparatorChar)[0];
                    Description root;
                    if (!roots.TryGetValue(name, out root))
                    {
                        if (result.Count >= MaximumRoots) throw Failure("clipboard-files-root-limit");
                        root = new Description { index = result.Count, name = name, directory = item.Directory || name.Length != item.Relative.Length };
                        roots.Add(name, root); result.Add(root);
                    }
                    if (item.Size.HasValue) { if (item.Size.Value > Int64.MaxValue - root.size) throw Failure("clipboard-files-budget"); root.size += item.Size.Value; }
                }
            }
            else
            {
                if (!Has(data, CfHDrop, TYMED.TYMED_HGLOBAL)) throw Failure("clipboard-files-unavailable");
                foreach (string source in ReadDropPaths(data))
                {
                    string path = ValidateSource(source), name = ValidateRelative(Path.GetFileName(path));
                    if (roots.ContainsKey(name)) throw Failure("clipboard-files-name-collision");
                    bool directory = (File.GetAttributes(path) & FileAttributes.Directory) != 0;
                    Description root = new Description { index = result.Count, name = name, directory = directory, size = directory ? 0 : new FileInfo(path).Length };
                    roots.Add(name, root); result.Add(root);
                }
            }
            return result.ToArray();
        }

        // Also used by the isolated Windows fixture; it never opens the OS clipboard.
        internal static string[] ExportDataObject(ComDataObject data, string directory, long budgetBytes)
        { return ExportDataObject(data, directory, budgetBytes, null); }
        private static string[] ExportDataObject(ComDataObject data, string directory, long budgetBytes, Func<bool> cancelled)
        {
            if (data == null) throw Failure("clipboard-files-unavailable");
            Budget budget = new Budget(directory, budgetBytes, cancelled);
            try
            {
                uint descriptor = RegisterClipboardFormat("FileGroupDescriptorW");
                if (descriptor != 0 && Has(data, descriptor, TYMED.TYMED_HGLOBAL))
                    return ExportVirtual(data, descriptor, budget);
                if (!Has(data, CfHDrop, TYMED.TYMED_HGLOBAL)) throw Failure("clipboard-files-unavailable");
                return CopyPaths(ReadDropPaths(data), budget);
            }
            catch { budget.CleanPartial(); throw; }
        }

        internal static string[] ExportPaths(IEnumerable<string> sources, string directory, long budgetBytes)
        {
            Budget budget = new Budget(directory, budgetBytes, null);
            try { return CopyPaths(sources, budget); }
            catch { budget.CleanPartial(); throw; }
        }
        private static List<string> ReadDropPaths(ComDataObject data)
        {
            FORMATETC format = Format(CfHDrop, TYMED.TYMED_HGLOBAL, -1);
            STGMEDIUM medium; data.GetData(ref format, out medium);
            try
            {
                if (medium.tymed != TYMED.TYMED_HGLOBAL || medium.unionmember == IntPtr.Zero) throw Failure("clipboard-files-format");
                uint count = DragQueryFile(medium.unionmember, UInt32.MaxValue, null, 0);
                if (count == 0 || count > MaximumRoots) throw Failure("clipboard-files-root-limit");
                List<string> result = new List<string>();
                for (uint index = 0; index < count; index++)
                {
                    uint length = DragQueryFile(medium.unionmember, index, null, 0);
                    if (length == 0 || length > 4096) throw Failure("clipboard-files-path");
                    StringBuilder path = new StringBuilder((int)length + 1);
                    if (DragQueryFile(medium.unionmember, index, path, length + 1) != length) throw Failure("clipboard-files-path");
                    result.Add(path.ToString());
                }
                return result;
            }
            finally { ReleaseStgMedium(ref medium); }
        }
        private static string ValidateSource(string source)
        {
            if (String.IsNullOrEmpty(source) || source.Length > 4096 || !Path.IsPathRooted(source) || source.StartsWith("\\\\?\\", StringComparison.Ordinal) || source.StartsWith("\\\\.\\", StringComparison.Ordinal)) throw Failure("clipboard-files-path");
            bool drivePath = source.Length >= 3 && Char.IsLetter(source[0]) && source[1] == ':' && (source[2] == '\\' || source[2] == '/');
            if (!drivePath && !source.StartsWith("\\\\", StringComparison.Ordinal)) throw Failure("clipboard-files-path");
            foreach (char character in source) if (Char.IsControl(character)) throw Failure("clipboard-files-path");
            string path = Path.GetFullPath(source).TrimEnd(Path.DirectorySeparatorChar);
            EnsureNoReparseChain(path); return path;
        }
        private static string[] CopyPaths(IEnumerable<string> sources, Budget budget)
        {
            List<Item> items = new List<Item>(); List<string> roots = new List<string>();
            HashSet<string> names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (string source in sources)
            {
                if (roots.Count >= MaximumRoots) throw Failure("clipboard-files-root-limit");
                string path = ValidateSource(source);
                string name = ValidateRelative(Path.GetFileName(path));
                if (!names.Add(name)) throw Failure("clipboard-files-name-collision");
                if (budget.Root.StartsWith(path + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase)) throw Failure("clipboard-files-path");
                Collect(path, name, items, 0);
                roots.Add(budget.PathFor(name));
            }
            if (roots.Count == 0) throw Failure("clipboard-files-unavailable");
            long known = 0;
            foreach (Item item in items) if (item.Size.HasValue) { if (item.Size.Value > budget.Maximum - known) throw Failure("clipboard-files-budget"); known += item.Size.Value; }
            budget.CheckSpace(known);
            foreach (Item item in items)
            {
                string target = budget.PathFor(item.Relative);
                if (item.Directory) { budget.DirectoryFor(target); continue; }
                budget.DirectoryFor(Path.GetDirectoryName(target)); budget.Count();
                EnsureNoReparseChain(item.Source); EnsureNoReparseChain(Path.GetDirectoryName(target));
                using (FileStream input = OpenSource(item.Source))
                using (FileStream output = CreateFile(target, budget))
                {
                    byte[] buffer = new byte[ChunkBytes]; long copied = 0; int count;
                    while ((count = input.Read(buffer, 0, buffer.Length)) > 0) { budget.Write(output, buffer, count); copied += count; }
                    if (item.Size.HasValue && copied != item.Size.Value) throw Failure("clipboard-files-source-changed");
                }
            }
            return roots.ToArray();
        }
        private static void Collect(string source, string relative, List<Item> items, int depth)
        {
            if (depth > 16 || items.Count >= MaximumEntries) throw Failure("clipboard-files-entry-limit");
            relative = ValidateRelative(relative); EnsureNoReparseChain(source);
            FileAttributes attributes = File.GetAttributes(source);
            bool directory = (attributes & FileAttributes.Directory) != 0;
            items.Add(new Item { Source = source, Relative = relative, Directory = directory, Size = directory ? (long?)null : new FileInfo(source).Length });
            if (directory) foreach (string child in Directory.EnumerateFileSystemEntries(source)) Collect(child, Path.Combine(relative, Path.GetFileName(child)), items, depth + 1);
        }
        private static FileStream CreateFile(string target, Budget budget)
        {
            FileStream output = new FileStream(target, FileMode.CreateNew, FileAccess.Write, FileShare.None, ChunkBytes);
            budget.CreatedFiles.Add(target); return output;
        }
        private static FileStream OpenSource(string path)
        {
            SafeFileHandle handle = CreateFile(path, 0x80000000, 1, IntPtr.Zero, 3, 0x00200000 | 0x08000000, IntPtr.Zero);
            try
            {
                NativeFileInfo info;
                if (handle.IsInvalid || !GetFileInformationByHandle(handle, out info)) throw Failure("clipboard-files-source-unavailable");
                if ((info.Attributes & (FileAttributeReparse | FileAttributeDirectory)) != 0) throw Failure("clipboard-files-reparse");
                return new FileStream(handle, FileAccess.Read, ChunkBytes, false);
            }
            catch { handle.Dispose(); throw; }
        }

        private static string[] ExportVirtual(ComDataObject data, uint descriptorFormat, Budget budget)
        {
            List<Item> items = ReadDescriptorItems(data, descriptorFormat);
            HashSet<string> rootNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            List<string> roots = new List<string>(); long known = 0;
            foreach (Item item in items)
            {
                string name = item.Relative.Split(Path.DirectorySeparatorChar)[0];
                if (rootNames.Add(name)) { if (rootNames.Count > MaximumRoots) throw Failure("clipboard-files-root-limit"); roots.Add(budget.PathFor(name)); }
                if (item.Size.HasValue) { if (item.Size.Value > budget.Maximum - known) throw Failure("clipboard-files-budget"); known += item.Size.Value; }
            }
            budget.CheckSpace(known);
            uint contents = RegisterClipboardFormat("FileContents");
            if (contents == 0) throw Failure("clipboard-files-format");
            foreach (Item item in items)
            {
                string target = budget.PathFor(item.Relative);
                if (item.Directory) { budget.DirectoryFor(target); continue; }
                budget.DirectoryFor(Path.GetDirectoryName(target)); budget.Count();
                EnsureNoReparseChain(Path.GetDirectoryName(target));
                FORMATETC request = Format(contents, TYMED.TYMED_ISTREAM, item.Index);
                if (data.QueryGetData(ref request) != 0) request.tymed = TYMED.TYMED_HGLOBAL;
                STGMEDIUM content; data.GetData(ref request, out content);
                try
                {
                    using (FileStream output = CreateFile(target, budget))
                    {
                        long copied;
                        if (content.tymed == TYMED.TYMED_ISTREAM && content.unionmember != IntPtr.Zero) copied = CopyStream(content.unionmember, output, budget);
                        else if (content.tymed == TYMED.TYMED_HGLOBAL && content.unionmember != IntPtr.Zero) copied = CopyGlobal(content.unionmember, output, budget, item.Size);
                        else throw Failure("clipboard-files-stream-unavailable");
                        if (item.Size.HasValue && copied != item.Size.Value) throw Failure("clipboard-files-size-mismatch");
                    }
                }
                finally { ReleaseStgMedium(ref content); }
            }
            return roots.ToArray();
        }
        private static List<Item> ReadDescriptorItems(ComDataObject data, uint descriptorFormat)
        {
            FORMATETC request = Format(descriptorFormat, TYMED.TYMED_HGLOBAL, -1);
            STGMEDIUM medium; data.GetData(ref request, out medium);
            try
            {
                if (medium.tymed != TYMED.TYMED_HGLOBAL || medium.unionmember == IntPtr.Zero) throw Failure("clipboard-files-format");
                ulong length = GlobalSize(medium.unionmember).ToUInt64();
                if (length < 4 || length > 4 + MaximumEntries * DescriptorBytes + 16) throw Failure("clipboard-files-descriptor-limit");
                IntPtr memory = GlobalLock(medium.unionmember);
                if (memory == IntPtr.Zero) throw Failure("clipboard-files-format");
                try { byte[] descriptor = new byte[(int)length]; Marshal.Copy(memory, descriptor, 0, descriptor.Length); return ParseDescriptors(descriptor); }
                finally { GlobalUnlock(medium.unionmember); }
            }
            finally { ReleaseStgMedium(ref medium); }
        }
        private static long CopyStream(IntPtr pointer, FileStream output, Budget budget)
        {
            ComStream stream = (ComStream)Marshal.GetObjectForIUnknown(pointer);
            IntPtr read = Marshal.AllocCoTaskMem(4); long copied = 0;
            try
            {
                byte[] buffer = new byte[ChunkBytes];
                for (;;)
                {
                    Marshal.WriteInt32(read, 0); stream.Read(buffer, buffer.Length, read);
                    int count = Marshal.ReadInt32(read);
                    if (count < 0 || count > buffer.Length) throw Failure("clipboard-files-stream-length");
                    if (count == 0) return copied;
                    budget.Write(output, buffer, count); copied += count;
                }
            }
            finally { Marshal.FreeCoTaskMem(read); if (Marshal.IsComObject(stream)) Marshal.ReleaseComObject(stream); }
        }
        private static long CopyGlobal(IntPtr handle, FileStream output, Budget budget, long? expectedSize)
        {
            // GlobalSize includes allocator padding; FILEDESCRIPTOR's logical
            // size is required for HGLOBAL so padding never becomes file data.
            if (!expectedSize.HasValue || expectedSize.Value < 0) throw Failure("clipboard-files-length-unavailable");
            ulong size = (ulong)expectedSize.Value;
            if (GlobalSize(handle).ToUInt64() < size) throw Failure("clipboard-files-stream-length");
            if (size > (ulong)(budget.Maximum - budget.Written) || size > Int64.MaxValue) throw Failure("clipboard-files-budget");
            budget.CheckSpace((long)size);
            IntPtr memory = GlobalLock(handle);
            if (memory == IntPtr.Zero && size != 0) throw Failure("clipboard-files-stream-unavailable");
            try
            {
                byte[] buffer = new byte[ChunkBytes];
                for (long offset = 0; offset < (long)size;)
                {
                    int count = (int)Math.Min(buffer.Length, (long)size - offset);
                    Marshal.Copy(new IntPtr(checked(memory.ToInt64() + offset)), buffer, 0, count); budget.Write(output, buffer, count); offset += count;
                }
                return (long)size;
            }
            finally { if (memory != IntPtr.Zero) GlobalUnlock(handle); }
        }
        private static List<Item> ParseDescriptors(byte[] bytes)
        {
            uint count = BitConverter.ToUInt32(bytes, 0);
            if (count == 0 || count > MaximumEntries || 4L + count * DescriptorBytes > bytes.Length) throw Failure("clipboard-files-descriptor-limit");
            List<Item> result = new List<Item>(); Dictionary<string, bool> names = new Dictionary<string, bool>(StringComparer.OrdinalIgnoreCase);
            for (int index = 0; index < count; index++)
            {
                int offset = 4 + index * DescriptorBytes, length = 0;
                while (length < 260 && BitConverter.ToUInt16(bytes, offset + 72 + length * 2) != 0) length++;
                if (length == 0 || length == 260) throw Failure("clipboard-files-path");
                string relative = ValidateRelative(StrictUnicode.GetString(bytes, offset + 72, length * 2));
                uint flags = BitConverter.ToUInt32(bytes, offset), attributes = BitConverter.ToUInt32(bytes, offset + 36);
                if ((flags & 4) != 0 && (attributes & FileAttributeReparse) != 0 || (flags & 0x8000) != 0) throw Failure("clipboard-files-reparse");
                bool directory = (flags & 4) != 0 && (attributes & FileAttributeDirectory) != 0;
                if (names.ContainsKey(relative)) throw Failure("clipboard-files-name-collision");
                names.Add(relative, directory);
                ulong size = ((ulong)BitConverter.ToUInt32(bytes, offset + 64) << 32) | BitConverter.ToUInt32(bytes, offset + 68);
                if (!directory && (flags & 0x40) != 0 && size > Int64.MaxValue) throw Failure("clipboard-files-budget");
                result.Add(new Item { Relative = relative, Directory = directory, Index = index, Size = !directory && (flags & 0x40) != 0 ? (long?)size : null });
            }
            foreach (Item item in result)
            {
                string parent = Path.GetDirectoryName(item.Relative);
                while (!String.IsNullOrEmpty(parent)) { bool directory; if (names.TryGetValue(parent, out directory) && !directory) throw Failure("clipboard-files-name-collision"); parent = Path.GetDirectoryName(parent); }
            }
            return result;
        }
        private static string ValidateRelative(string value)
        {
            if (String.IsNullOrEmpty(value) || value.Length > 259 || Path.IsPathRooted(value) || value.IndexOf('/') >= 0) throw Failure("clipboard-files-path");
            string[] parts = value.Split('\\');
            if (parts.Length > 17) throw Failure("clipboard-files-entry-limit");
            foreach (string part in parts)
            {
                if (part.Length == 0 || part == "." || part == ".." || part.EndsWith(".", StringComparison.Ordinal) || part.EndsWith(" ", StringComparison.Ordinal) || part.IndexOfAny(new[] { ':', '<', '>', '"', '|', '?', '*' }) >= 0) throw Failure("clipboard-files-path");
                foreach (char character in part) if (Char.IsControl(character)) throw Failure("clipboard-files-path");
                string stem = part.Split('.')[0].ToUpperInvariant();
                if (stem == "CON" || stem == "PRN" || stem == "AUX" || stem == "NUL" || stem.Length == 4 && (stem.StartsWith("COM", StringComparison.Ordinal) || stem.StartsWith("LPT", StringComparison.Ordinal)) && stem[3] >= '0' && stem[3] <= '9') throw Failure("clipboard-files-path");
            }
            return String.Join(Path.DirectorySeparatorChar.ToString(), parts);
        }
        private static string ValidateDestination(string directory)
        {
            if (String.IsNullOrEmpty(directory) || directory.Length > 4096 || !Path.IsPathRooted(directory)) throw Failure("clipboard-files-destination");
            string root = Path.GetFullPath(directory).TrimEnd(Path.DirectorySeparatorChar);
            string temporary = Path.GetFullPath(Path.GetTempPath()).TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar;
            if (!root.StartsWith(temporary, StringComparison.OrdinalIgnoreCase)) throw Failure("clipboard-files-destination");
            string relative = root.Substring(temporary.Length);
            string first = relative.Split(Path.DirectorySeparatorChar)[0];
            if (!first.StartsWith("termdesk-rdp-", StringComparison.OrdinalIgnoreCase) || first.Length == "termdesk-rdp-".Length) throw Failure("clipboard-files-destination");
            EnsureNoReparseChain(root);
            if (!Directory.Exists(root)) throw Failure("clipboard-files-destination-not-empty");
            foreach (string entry in Directory.EnumerateFileSystemEntries(root)) throw Failure("clipboard-files-destination-not-empty");
            return root;
        }
        private static void EnsureNoReparseChain(string path)
        {
            string current = Path.GetFullPath(path);
            while (!String.IsNullOrEmpty(current))
            {
                FileAttributes attributes = File.GetAttributes(current);
                if ((attributes & FileAttributes.ReparsePoint) != 0) throw Failure("clipboard-files-reparse");
                string parent = Path.GetDirectoryName(current);
                if (String.Equals(parent, current, StringComparison.OrdinalIgnoreCase)) break;
                current = parent;
            }
        }
    }
}
