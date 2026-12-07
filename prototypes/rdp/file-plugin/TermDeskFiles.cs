// User-mode Windows companion. The only transport is the current RDP session.
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

internal sealed class TermDeskFiles {
    [DllImport("wtsapi32.dll", CharSet=CharSet.Ansi, ExactSpelling=true, SetLastError=true)]
    static extern IntPtr WTSVirtualChannelOpenEx(int session, string name, uint flags);
    [DllImport("wtsapi32.dll", SetLastError=true)]
    static extern bool WTSVirtualChannelQuery(IntPtr channel, int query, out IntPtr buffer, out int length);
    [DllImport("wtsapi32.dll")] static extern void WTSFreeMemory(IntPtr buffer);
    [StructLayout(LayoutKind.Sequential)]
    struct ReadState {
        public UIntPtr Internal, InternalHigh;
        public uint Offset, OffsetHigh;
        public IntPtr Event;
    }
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool ReadFile(IntPtr file, IntPtr buffer, int size, IntPtr unused, IntPtr state);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool GetOverlappedResult(IntPtr file, IntPtr state, out int read, bool wait);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool CancelIoEx(IntPtr file, IntPtr state);
    [DllImport("wtsapi32.dll", SetLastError=true)]
    static extern bool WTSVirtualChannelWrite(IntPtr channel, byte[] buffer, int length, out int written);
    [DllImport("wtsapi32.dll")] static extern bool WTSVirtualChannelClose(IntPtr channel);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern bool CreateDirectory(string path, IntPtr security);

    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern bool MoveFile(string existing, string destination);

    readonly JavaScriptSerializer json = new JavaScriptSerializer { MaxJsonLength=32000, RecursionLimit=8 };
    readonly string root;
    readonly string share = Guid.NewGuid().ToString();
    volatile bool stopping;
    readonly ManualResetEvent stopEvent=new ManualResetEvent(false);
    volatile string channelStatus="等待 RDP 文件通道";
    IntPtr channel;
    FileStream transfer;
    string temporary, destination, transferId;
    DateTime lastUse;
    const int Chunk = 8192;
    TermDeskFiles(string path) { root = Path.GetFullPath(path); CheckParents(root); }
    static void CheckParents(string path) {
        for (var dir = new DirectoryInfo(path); dir != null; dir = dir.Parent)
            if ((File.GetAttributes(dir.FullName) & FileAttributes.ReparsePoint) != 0) throw new IOException("不能访问重解析点");
    }
    static string Field(Dictionary<string,object> request, string key) { return request[key] as string ?? ""; }
    static bool IsDevice(string name) {
        string part = name.Split('.')[0].TrimEnd().ToUpperInvariant();
        return part == "CON" || part == "PRN" || part == "AUX" || part == "NUL" || part == "CONIN$" || part == "CONOUT$" ||
            (part.Length == 4 && (part.StartsWith("COM") || part.StartsWith("LPT")) && "0123456789¹²³".Contains(part[3]));
    }
    string ResolvePath(string relative, bool create) {
        if (!relative.StartsWith("/") || relative.Length > 4096) throw new IOException("无效目录路径");
        CheckParents(root);
        string path = root;
        if (relative == "/") {
            if (create) throw new IOException("请选择目标文件名");
            return path;
        }
        string[] parts = relative.Substring(1).Split('/');
        for (int i=0; i<parts.Length; i++) {
            string name=parts[i];
            if (name.Length==0 || name.IndexOfAny(Path.GetInvalidFileNameChars())>=0 ||
                name.EndsWith(".") || name.EndsWith(" ") || IsDevice(name)) throw new IOException("无效文件名");
            path = Path.Combine(path, name);
            if (create && i==parts.Length-1) break;
            if ((File.GetAttributes(path) & FileAttributes.ReparsePoint)!=0) throw new IOException("不能访问重解析点");
        }
        return path;
    }
    void Reply(string id, object value, bool more) {
        string text = Convert.ToBase64String(Encoding.UTF8.GetBytes(json.Serialize(new { id=id, value=value, more=more, share=share, fileEdits=true, rootLabel=(!more && value is List<object>) ? root : null })));
        byte[] data=Encoding.Unicode.GetBytes(text);
        int written;
        if (data.Length>64000 || !WTSVirtualChannelWrite(channel,data,data.Length,out written) || written!=data.Length)
            throw new IOException("RDP 文件通道写入失败");
    }
    void Reset() {
        try { if (transfer!=null) transfer.Dispose(); } finally {
            transfer=null; transferId=null; destination=null;
            if (temporary!=null) { try { File.Delete(temporary); } catch (IOException) {} temporary=null; }
        }
    }
    void Dispatch(Dictionary<string,object> request) {
        string id=Field(request,"id"), op=Field(request,"op");
        Guid parsed;
        if (!Guid.TryParse(id,out parsed)) return;
        try {
            if ((op!="list" || request.ContainsKey("share")) && Field(request,"share")!=share)
                throw new IOException("共享目录已更换，请刷新文件栏");
            if (op=="list") {
                channelStatus="正在读取目录";
                var elapsed=System.Diagnostics.Stopwatch.StartNew();
                string path=ResolvePath(Field(request,"path"),false);
                var batch=new List<object>(); int count=0;
                foreach(var entry in new DirectoryInfo(path).EnumerateFileSystemInfos()) {
                    if (stopping || ++count>50000) throw new IOException("目录超过 50000 项");
                    var attrs=entry.Attributes;
                    bool link=(attrs&FileAttributes.ReparsePoint)!=0, dir=(attrs&FileAttributes.Directory)!=0;
                    batch.Add(new { name=entry.Name, kind=link?"symlink":dir?"directory":"file", size=link||dir?0:((FileInfo)entry).Length,
                        modified=(long)(entry.LastWriteTimeUtc-new DateTime(1970,1,1,0,0,0,DateTimeKind.Utc)).TotalMilliseconds });
                    if (batch.Count==16) { Reply(id,batch,true); batch.Clear(); }
                }
                Reply(id,batch,false);
                channelStatus="最近目录响应 "+DateTime.Now.ToString("HH:mm:ss")+" · "+count+" 项 · "+elapsed.ElapsedMilliseconds+" ms";
                return;
            }
            if (op=="mkdir") {
                if (!CreateDirectory(ResolvePath(Field(request,"path"),true),IntPtr.Zero))
                    throw new IOException("创建目录失败，请检查权限及是否存在同名目录");
                Reply(id,true,false); return;
            }
            if (op=="rename" || op=="delete") {
                if (transfer!=null) throw new IOException("已有文件正在传输");
                string relative=Field(request,"path");
                if (relative=="/") throw new IOException("不能修改共享根目录");
                string path=ResolvePath(relative,false);
                if (op=="rename") {
                    string name=Field(request,"name");
                    if (name.IndexOfAny(Path.GetInvalidFileNameChars())>=0) throw new IOException("无效文件名");
                    string target=ResolvePath(relative.Substring(0,relative.LastIndexOf('/')+1)+name,true);
                    if (path!=target && !MoveFile(path,target)) throw new Win32Exception(Marshal.GetLastWin32Error());
                } else if ((File.GetAttributes(path)&FileAttributes.Directory)!=0) Directory.Delete(path,false);
                else File.Delete(path);
                Reply(id,true,false); return;
            }
            if (op=="read" || op=="write") {
                if (transfer!=null) throw new IOException("已有文件正在传输");
                bool writing=op=="write";
                string path=ResolvePath(Field(request,"path"),writing);
                if (writing) {
                    if (File.Exists(path)||Directory.Exists(path)) throw new IOException("目标已存在同名项目");
                    string tmp=Path.Combine(Path.GetDirectoryName(path),".termdesk-"+Guid.NewGuid().ToString("N")+".partial");
                    transfer=new FileStream(tmp,FileMode.CreateNew,FileAccess.Write,FileShare.None);
                    temporary=tmp; destination=path;
                } else transfer=new FileStream(path,FileMode.Open,FileAccess.Read,FileShare.Read);
                transferId=id; lastUse=DateTime.UtcNow;
                Reply(id,writing?0:transfer.Length,false); return;
            }
            if (transfer==null || transferId!=Field(request,"token")) throw new IOException("文件传输已结束");
            lastUse=DateTime.UtcNow;
            if (op=="next" && transfer.CanRead) {
                byte[] data=new byte[Chunk]; int n=transfer.Read(data,0,data.Length);
                Reply(id,Convert.ToBase64String(data,0,n),false);
            } else if (op=="append" && transfer.CanWrite) {
                byte[] data=Convert.FromBase64String(Field(request,"data"));
                if (data.Length>Chunk) throw new IOException("文件块过大");
                transfer.Write(data,0,data.Length); Reply(id,true,false);
            } else if (op=="finish") {
                if (temporary!=null) {
                    transfer.Dispose(); CheckParents(Path.GetDirectoryName(destination));
                    File.Move(temporary,destination); temporary=null;
                }
                Reset(); Reply(id,true,false);
            } else if (op=="cancel") { Reset(); Reply(id,true,false); }
            else throw new IOException("无效文件操作");
        } catch(Exception error) {
            if (transferId==id || (request.ContainsKey("token") && transferId==Field(request,"token"))) Reset();
            Reply(id,new { error=error.Message },false);
            if(op=="list")channelStatus="已返回目录读取错误";
        }
    }
    // The queried file handle is borrowed from WTS. Keep exactly one read
    // outstanding even while idle, and drain it before releasing its buffers.
    void ReadChannel() {
        const int WtsVirtualFileHandle=1, IoPending=997, capacity=4096;
        IntPtr info; int infoSize;
        if (!WTSVirtualChannelQuery(channel,WtsVirtualFileHandle,out info,out infoSize))
            throw new Win32Exception(Marshal.GetLastWin32Error());
        IntPtr file;
        try {
            if(infoSize!=IntPtr.Size)throw new IOException("无法获取文件通道句柄");
            file=Marshal.ReadIntPtr(info);
        } finally { WTSFreeMemory(info); }

        var bytes=new byte[capacity]; var chars=new char[capacity/2+1];
        var decoder=Encoding.Unicode.GetDecoder(); var line=new StringBuilder();
        using(var ready=new ManualResetEvent(false)) {
            var signals=new WaitHandle[]{stopEvent,ready};
            IntPtr state=Marshal.AllocHGlobal(Marshal.SizeOf(typeof(ReadState)));
            IntPtr buffer=Marshal.AllocHGlobal(capacity);
            bool pending=false;
            try {
                channelStatus="文件通道已打开，等待客户端请求";
                while(!stopping) {
                    ready.Reset();
                    Marshal.StructureToPtr(new ReadState { Event=ready.SafeWaitHandle.DangerousGetHandle() },state,false);
                    if(!ReadFile(file,buffer,capacity,IntPtr.Zero,state)) {
                        int error=Marshal.GetLastWin32Error();
                        if(error!=IoPending)throw new Win32Exception(error);
                        pending=true;
                        int signal;
                        do {
                            int timeout=transfer==null?Timeout.Infinite:Math.Max(0,(int)(45000-(DateTime.UtcNow-lastUse).TotalMilliseconds));
                            signal=WaitHandle.WaitAny(signals,timeout);
                            if(signal==WaitHandle.WaitTimeout)Reset();
                        } while(signal==WaitHandle.WaitTimeout);
                        if(signal==0)return;
                    }
                    int read;
                    bool ok=GetOverlappedResult(file,state,out read,false);
                    pending=false;
                    if(!ok)throw new Win32Exception(Marshal.GetLastWin32Error());
                    if(read==0)throw new EndOfStreamException();
                    Marshal.Copy(buffer,bytes,0,read);
                    int length=decoder.GetChars(bytes,0,read,chars,0,false);
                    for(int i=0;i<length;i++) {
                        if(chars[i]=='\n') {
                            string msg=Encoding.UTF8.GetString(Convert.FromBase64String(line.ToString()));
                            line.Clear(); Dispatch(json.Deserialize<Dictionary<string,object>>(msg));
                        } else if(chars[i]!='\0') {
                            if(line.Length>=30000)throw new InvalidDataException();
                            line.Append(chars[i]);
                        }
                    }
                }
            } finally {
                if(pending) {
                    CancelIoEx(file,state);
                    int ignored; GetOverlappedResult(file,state,out ignored,true);
                }
                Marshal.FreeHGlobal(buffer); Marshal.FreeHGlobal(state);
            }
        }
    }
    void Listen() {
        while(!stopping) {
            try {
                channel=WTSVirtualChannelOpenEx(-1,"TDFILES",0);
                if(channel==IntPtr.Zero)throw new Win32Exception(Marshal.GetLastWin32Error());
                ReadChannel();
            } catch(Win32Exception error) {
                channelStatus="文件通道等待重连（系统错误 "+error.NativeErrorCode+"）";
            } catch(Exception) { channelStatus="文件通道等待重连"; }
            finally {
                if(channel!=IntPtr.Zero){WTSVirtualChannelClose(channel);channel=IntPtr.Zero;}
                Reset();
            }
            if(!stopping)stopEvent.WaitOne(1000);
        }
    }
    [STAThread] static void Main() {
        Application.EnableVisualStyles();
        bool first;
        using(var instance=new Mutex(false,@"Local\TermDeskFiles.TDFILES",out first)) {
            if(!first){MessageBox.Show("TermDesk 文件共享已在运行，可从 Windows 系统托盘查看状态或退出。","TermDesk 文件共享");return;}
            Run();
        }
    }
    static void Run() {
        try {
            string profile=Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
            if (String.IsNullOrWhiteSpace(profile) || !System.Text.RegularExpressions.Regex.IsMatch(profile,@"^[a-zA-Z]:\\") || !Directory.Exists(profile))
                throw new IOException("无法打开当前 Windows 用户的本机个人目录。");
            var agent=new TermDeskFiles(profile);
            using(var context=new ApplicationContext())
            using(var menu=new ContextMenuStrip())
            using(var tray=new NotifyIcon { Icon=SystemIcons.Application,Text="TermDesk 文件共享",ContextMenuStrip=menu }) {
                var status=menu.Items.Add(agent.channelStatus);
                status.Enabled=false;
                menu.Items.Add(agent.root).Enabled=false;
                menu.Items.Add(new ToolStripSeparator());
                menu.Items.Add("停止共享并退出",null,delegate { context.ExitThread(); });
                menu.Opening+=delegate { status.Text=agent.channelStatus; };

                var worker=new Thread(agent.Listen) { IsBackground=true };
                tray.Visible=true;
                worker.Start();
                try { Application.Run(context); }
                finally {
                    tray.Visible=false;
                    agent.stopping=true;
                    agent.stopEvent.Set();
                    if(worker.Join(2000))agent.stopEvent.Dispose();
                }
            }
        } catch(Exception ex) { MessageBox.Show(ex.Message,"TermDesk 文件共享"); }
    }
}
