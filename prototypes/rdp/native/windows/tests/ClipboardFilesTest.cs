using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;
using System.Text;
using TermDesk.RdpPrototype;
using ComDataObject = System.Runtime.InteropServices.ComTypes.IDataObject;
using ComStream = System.Runtime.InteropServices.ComTypes.IStream;
using STATSTG = System.Runtime.InteropServices.ComTypes.STATSTG;

// Compiles with ClipboardFiles.cs only. No RDP connection and no OS clipboard calls.
[ComVisible(true), ClassInterface(ClassInterfaceType.None)]
public sealed class FixtureStream : ComStream
{
    private readonly byte[] bytes;
    private int position;
    internal FixtureStream(byte[] value) { bytes = value; }
    public void Read(byte[] value, int count, IntPtr read)
    {
        int size = Math.Min(count, bytes.Length - position);
        Array.Copy(bytes, position, value, 0, size); position += size;
        if (read != IntPtr.Zero) Marshal.WriteInt32(read, size);
    }
    public void Write(byte[] value, int count, IntPtr written) { throw new NotSupportedException(); }
    public void Seek(long offset, int origin, IntPtr result)
    {
        long target = origin == 0 ? offset : origin == 1 ? position + offset : bytes.Length + offset;
        if (target < 0 || target > bytes.Length) throw new IOException();
        position = (int)target; if (result != IntPtr.Zero) Marshal.WriteInt64(result, target);
    }
    public void SetSize(long size) { throw new NotSupportedException(); }
    public void CopyTo(ComStream target, long count, IntPtr read, IntPtr written) { throw new NotSupportedException(); }
    public void Commit(int flags) { }
    public void Revert() { throw new NotSupportedException(); }
    public void LockRegion(long offset, long count, int type) { throw new NotSupportedException(); }
    public void UnlockRegion(long offset, long count, int type) { throw new NotSupportedException(); }
    public void Stat(out STATSTG stat, int flags) { stat = new STATSTG { cbSize = bytes.Length, type = 2 }; }
    public void Clone(out ComStream copy) { copy = new FixtureStream(bytes); }
}

internal sealed class FixtureFiles : ComDataObject
{
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern uint RegisterClipboardFormat(string name);
    [DllImport("kernel32.dll")] private static extern IntPtr GlobalAlloc(uint flags, UIntPtr bytes);
    [DllImport("kernel32.dll")] private static extern IntPtr GlobalLock(IntPtr memory);
    [DllImport("kernel32.dll")] private static extern bool GlobalUnlock(IntPtr memory);
    private readonly byte[] descriptor;
    private readonly byte[][] contents;
    private readonly uint descriptorFormat, contentFormat;
    internal int ContentRequests;
    internal bool GlobalContents;
    internal FixtureFiles(string[] names, bool[] directories, byte[][] data, bool includeSizes)
    {
        descriptorFormat = RegisterClipboardFormat("FileGroupDescriptorW");
        contentFormat = RegisterClipboardFormat("FileContents");
        contents = data; descriptor = new byte[4 + names.Length * 592];
        Array.Copy(BitConverter.GetBytes((uint)names.Length), descriptor, 4);
        for (int index = 0; index < names.Length; index++)
        {
            int offset = 4 + index * 592;
            uint flags = 4u | (includeSizes && !directories[index] ? 0x40u : 0u);
            Array.Copy(BitConverter.GetBytes(flags), 0, descriptor, offset, 4);
            Array.Copy(BitConverter.GetBytes(directories[index] ? 0x10u : 0x80u), 0, descriptor, offset + 36, 4);
            if (!directories[index] && data[index] != null) Array.Copy(BitConverter.GetBytes((uint)data[index].Length), 0, descriptor, offset + 68, 4);
            byte[] name = Encoding.Unicode.GetBytes(names[index]);
            Array.Copy(name, 0, descriptor, offset + 72, Math.Min(name.Length, 518));
        }
    }
    public int QueryGetData(ref FORMATETC format)
    {
        uint id = unchecked((ushort)format.cfFormat);
        if (id == descriptorFormat && (format.tymed & TYMED.TYMED_HGLOBAL) != 0) return 0;
        if (id == contentFormat && (format.tymed & (GlobalContents ? TYMED.TYMED_HGLOBAL : TYMED.TYMED_ISTREAM)) != 0 && format.lindex >= 0 && format.lindex < contents.Length && contents[format.lindex] != null) return 0;
        return unchecked((int)0x80040064);
    }
    public void GetData(ref FORMATETC format, out STGMEDIUM result)
    {
        if (QueryGetData(ref format) != 0) throw new COMException("fixture format", unchecked((int)0x80040064));
        if (unchecked((ushort)format.cfFormat) == descriptorFormat)
        {
            IntPtr handle = GlobalAlloc(2, new UIntPtr((uint)descriptor.Length));
            IntPtr pointer = GlobalLock(handle); Marshal.Copy(descriptor, 0, pointer, descriptor.Length); GlobalUnlock(handle);
            result = new STGMEDIUM { tymed = TYMED.TYMED_HGLOBAL, unionmember = handle, pUnkForRelease = null };
        }
        else
        {
            ContentRequests++;
            if (GlobalContents)
            {
                byte[] bytes = contents[format.lindex];
                IntPtr handle = GlobalAlloc(2, new UIntPtr((uint)bytes.Length + 16));
                IntPtr pointer = GlobalLock(handle); Marshal.Copy(bytes, 0, pointer, bytes.Length); GlobalUnlock(handle);
                result = new STGMEDIUM { tymed = TYMED.TYMED_HGLOBAL, unionmember = handle, pUnkForRelease = null };
            }
            else result = new STGMEDIUM { tymed = TYMED.TYMED_ISTREAM, unionmember = Marshal.GetComInterfaceForObject(new FixtureStream(contents[format.lindex]), typeof(ComStream)), pUnkForRelease = null };
        }
    }
    public void GetDataHere(ref FORMATETC format, ref STGMEDIUM medium) { throw new NotSupportedException(); }
    public int GetCanonicalFormatEtc(ref FORMATETC format, out FORMATETC output) { output = format; output.ptd = IntPtr.Zero; return 1; }
    public void SetData(ref FORMATETC format, ref STGMEDIUM medium, bool release) { throw new NotSupportedException(); }
    public IEnumFORMATETC EnumFormatEtc(DATADIR direction) { throw new NotSupportedException(); }
    public int DAdvise(ref FORMATETC format, ADVF flags, IAdviseSink sink, out int connection) { connection = 0; return unchecked((int)0x80040003); }
    public void DUnadvise(int connection) { }
    public int EnumDAdvise(out IEnumSTATDATA values) { values = null; return unchecked((int)0x80040003); }
}

internal static class ClipboardFilesTest
{
    private static string root;
    private static int stage;
    private static void Check(bool condition, string name) { if (!condition) throw new Exception(name); }
    private static string Target() { string path = Path.Combine(root, "stage-" + (++stage)); Directory.CreateDirectory(path); return path; }
    private static void Reject(Action action, string name)
    {
        bool rejected = false;
        try { action(); } catch (InvalidDataException) { rejected = true; }
        Check(rejected, name);
    }
    [STAThread]
    private static int Main()
    {
        if (Environment.OSVersion.Platform != PlatformID.Win32NT) return 2;
        root = Path.Combine(Path.GetTempPath(), "termdesk-rdp-clipboard-test-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(root);
        try
        {
            byte[] payload = new byte[200123];
            for (int index = 0; index < payload.Length; index++) payload[index] = (byte)(index % 251);
            string source = Path.Combine(root, "source"); Directory.CreateDirectory(source);
            File.WriteAllBytes(Path.Combine(source, "中文 文件.bin"), payload);
            Directory.CreateDirectory(Path.Combine(source, "empty"));
            string target = Target();
            string[] paths = ClipboardFiles.ExportPaths(new[] { source }, target, 8L * 1024 * 1024 * 1024);
            Check(paths.Length == 1 && paths[0] == Path.Combine(target, "source"), "CF_HDROP roots remain staged");
            Check(Convert.ToBase64String(File.ReadAllBytes(Path.Combine(paths[0], "中文 文件.bin"))) == Convert.ToBase64String(payload), "chunked physical file bytes");
            Check(Directory.Exists(Path.Combine(paths[0], "empty")), "empty directory");

            FixtureFiles virtualFiles = new FixtureFiles(new[] { "目录", "目录\\内容.bin", "零.txt" }, new[] { true, false, false }, new[] { (byte[])null, payload, new byte[0] }, true);
            ClipboardFiles.Description[] metadata = ClipboardFiles.DescribeDataObject(virtualFiles);
            Check(metadata.Length == 2 && metadata[0].name == "目录" && metadata[0].directory && metadata[0].size == payload.Length && metadata[1].name == "零.txt", "root-only Unicode file metadata");
            Check(virtualFiles.ContentRequests == 0, "metadata never requests file contents");
            target = Target();
            paths = ClipboardFiles.ExportDataObject(virtualFiles, target, 8L * 1024 * 1024 * 1024);
            Check(paths.Length == 2 && File.ReadAllBytes(Path.Combine(target, "目录", "内容.bin")).Length == payload.Length, "virtual stream directory bytes");
            Check(new FileInfo(Path.Combine(target, "零.txt")).Length == 0, "virtual empty file");

            FixtureFiles globalFile = new FixtureFiles(new[] { "padded.bin" }, new[] { false }, new[] { payload }, true) { GlobalContents = true };
            target = Target();
            ClipboardFiles.ExportDataObject(globalFile, target, 1024 * 1024);
            Check(Convert.ToBase64String(File.ReadAllBytes(Path.Combine(target, "padded.bin"))) == Convert.ToBase64String(payload), "HGLOBAL allocator padding is not file contents");
            target = Target();
            FixtureFiles unknownGlobal = new FixtureFiles(new[] { "unknown-global.bin" }, new[] { false }, new[] { payload }, false) { GlobalContents = true };
            Reject(delegate { ClipboardFiles.ExportDataObject(unknownGlobal, target, 1024 * 1024); }, "HGLOBAL requires logical length");
            Check(Directory.GetFileSystemEntries(target).Length == 0, "unknown HGLOBAL length cleanup");

            foreach (string invalid in new[] { "..\\escape.txt", "C:\\escape.txt", "dir/escape.txt", "CON.txt", "a:stream", "trailing. ", "\\absolute" })
            {
                string empty = Target();
                FixtureFiles malicious = new FixtureFiles(new[] { invalid }, new[] { false }, new[] { payload }, true);
                Reject(delegate { ClipboardFiles.ExportDataObject(malicious, empty, 1024 * 1024); }, "invalid descriptor " + invalid);
                Check(Directory.GetFileSystemEntries(empty).Length == 0, "invalid descriptor does not write");
            }
            target = Target();
            FixtureFiles collision = new FixtureFiles(new[] { "A.txt", "a.txt" }, new[] { false, false }, new[] { payload, payload }, true);
            Reject(delegate { ClipboardFiles.ExportDataObject(collision, target, 1024 * 1024); }, "case collision");
            Check(Directory.GetFileSystemEntries(target).Length == 0, "collision does not write");

            target = Target();
            FixtureFiles unknown = new FixtureFiles(new[] { "unknown.bin" }, new[] { false }, new[] { payload }, false);
            Reject(delegate { ClipboardFiles.ExportDataObject(unknown, target, 100000); }, "unknown stream budget");
            Check(Directory.GetFileSystemEntries(target).Length == 0, "partial stream cleanup");

            target = Target(); File.WriteAllText(Path.Combine(target, "keep.txt"), "keep");
            Reject(delegate { ClipboardFiles.ExportPaths(new[] { source }, target, 1024 * 1024); }, "nonempty staging");
            Check(File.ReadAllText(Path.Combine(target, "keep.txt")) == "keep", "existing staging content retained");

            ClipboardDropSource drop = new ClipboardDropSource(delegate { return false; });
            Check(drop.QueryContinueDrag(false, 1) == 0 && drop.QueryContinueDrag(false, 0) == 0x40100 && drop.QueryContinueDrag(true, 1) == 0x40101, "drag held/released/escape state");
            Check(new ClipboardDropSource(delegate { return true; }).QueryContinueDrag(false, 1) == 0x40101, "cancel drag when session invalidates");
            Console.WriteLine("Windows clipboard file fixtures passed; no OS clipboard or RDP connection was used.");
            return 0;
        }
        finally { Directory.Delete(root, true); }
    }
}
