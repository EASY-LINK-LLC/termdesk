# Windows RDP 原型辅助程序

这是正式应用与独立原型共用的 Windows 原生后端，正式主机库、Vault 和 IPC 适配由 Electron 主进程负责。一个 helper 只拥有一个原生 RDP 控件和一条连接；画面由系统 `MsTscAx.dll` 在独立的无边框原生宿主中绘制，没有模拟桌面、外部 mstsc 窗口抓取或截图帧循环。

已用微软 Roslyn 4.8.0 和官方 .NET Framework 4.8 引用程序集在 Mac 交叉编译为 Windows x64 PE，兼容 C# 5 语法。用户反馈 0.2.7.4 在 Windows 真机上复测时，切换软件引起的黑屏暂未复现。其他功能仍按下列步骤分别验收。

## 构建与部署

在 Windows 10 1803+ / Windows 11 x64，使用系统 Windows PowerShell 执行：

```powershell
.\build.ps1
```

脚本使用 Windows 自带 .NET Framework 4.x `csc.exe`，引用 WinForms、System.Web.Extensions 和 Microsoft.CSharp；不安装 NuGet、.NET SDK、Windows App 或额外 RDP 客户端。不复制或重新注册系统 `mstscax.dll`。输出固定为 `out/termdesk-rdp-host.exe`。若系统编译器/已注册控件/API缺失，明确失败，不自动下载、安装或降低认证要求。

从 0.2.17 起，助手依次创建 `MsRdpClient10NotSafeForScripting`、9、8。仅当创建阶段返回类不可用（`0x80040111`）或未注册（`0x80040154`）时才释放失败的控件并尝试下一版。已注册的类也可能无法创建。诊断面板显示实际选用的控件。配置、证书、认证和连接错误均不会触发切换或重复登录。密码及非脚本属性仍通过系统类型库查询接口与 vtable 偏移。

## Mac 交叉编译

`npm run package:win` 会自动重编译助手和文件插件。交叉打包时用 `TERMDESK_RDP_TOOLCHAIN` 指定下述工具链的根目录，默认使用项目内的 `prototypes/rdp/native/windows/out/toolchain/`。未找到编译器时打包停止。

`node scripts/build-rdp-windows.mjs /path/to/toolchain` 使用已有工具链，只编译、不执行 Windows 程序。工具链目录含 `dotnet/`（Mac ARM64 .NET 8 runtime）、`compiler/`（微软 NuGet `Microsoft.Net.Compilers.Toolset` 4.8.0）及 `references/`（`Microsoft.NETFramework.ReferenceAssemblies.net48` 1.0.3）。脚本不自动下载工具、不新增 npm 或运行时依赖；输出仍为同一 `out/termdesk-rdp-host.exe`，带原生 manifest，目标 x64/.NET Framework、C# 5。Windows 最终只需系统 Framework 和 RDP 控件，不需要该临时工具链。

## 真机测试顺序

在 Windows 上安装项目 npm 依赖后，从 TermDesk 项目根目录执行以下命令。

```powershell
.\prototypes\rdp\native\windows\build.ps1
.\prototypes\rdp\native\windows\tests\run-clipboard-files.ps1
npm run rdp:prototype
```

这会启动独立原型；0.1.6 安装包包含 RDP，旧 0.1.5 不包含。交叉编译不替代 Windows 原生运行；需要原生复验时按以下步骤验证：

1. 分别连接 Windows 10 / Server 2019，检查普通/域账号、正确和错误密码；自签证书由系统原生窗口确认，取消后应保留明确失败状态。
2. 进入桌面后点击、输入、滚轮、中文输入和 Ctrl+Alt+Del；按住 Ctrl/Shift 后点击本地工具栏/诊断，返回远端检查没有遗留修饰键。Windows 的 Escape 保留远端键含义。
3. 拖动、双击或按住鼠标侧键时切标签、打开新连接表单或暂停，再恢复，检查没有遗留拖动/按钮按下；切换后台标签不显示其原生窗口。
4. 展开/收起工具栏和诊断、最大化/全屏；在 100%/125%/150% 及不同缩放显示器间移动，检查桌面区域与鼠标命中一致。
5. 断开、关闭标签及退出原型后，确认对应 `termdesk-rdp-host.exe` 结束；失败时记录界面诊断中的受控错误码。实际弱网/UDP/硬解仍须独立实测，不能由请求标志推断。

Windows 0.2.11 实机已确认文字与文件 Ctrl+C / Ctrl+V 可用。0.2.13 移除原生 OLE 拖入目标，同时禁用画面和工具栏的 DOM 文件投放。保留原生剪贴板、文件条拖出、插件及内部文件发送功能。见 [输入与文件互通](../../../../docs/RDP_INTERACTION.md)。

### Windows 首次粘贴验收

1. 打开远端记事本，先复制一个旧标记。切回本机记事本复制不同的中文文本，切回远端立即按一次 Ctrl+V。检查只出现一次新内容。换新标记并等几秒再粘贴，结果应一致。
2. 在本机资源管理器复制一个新文件和一个子目录，切回远端已打开的可写目录，先检查右键菜单，确认可以粘贴。换一组样本立即按一次 Ctrl+V。验证拖到画面和工具栏均不写剪贴板、不发送粘贴键。再验证远端复制到本机。核对名称、文件数和哈希。失败时查看「诊断」里的「Windows 剪贴板」「最近同步」。
3. 同时打开两个远程会话。粘贴等待期间切换会话、锁定工作区或重新复制，确认两个远端都没有迟到的粘贴。解锁后再从本机复制新样本测试。
4. 运行 `tests/run-display-size.ps1` 可复测原生状态转换。测试替身不自动补发失焦期间的变化，覆盖先按键、后授权和先授权、后按键两种顺序。

## 窗口与焦点

0.2.7.4 测试包使用工作区拥有的 WS_POPUP 宿主。安装包由正式应用管理，原型使用相同的 Windows 辅助程序。主窗口移动时发送不带坐标的 `position`，原生端从已校验的所有者读取物理屏幕坐标和客户区边界。切换应用不改变显示状态。`desktop-focus` 只报告宿主激活状态，用于区分点击远程桌面和切到其他软件。远程键鼠及剪贴板操作还要检查实际焦点和输入权限。

建议真机复测覆盖窗口相互遮挡、切换连接搜索、最小化恢复、锁定、跨屏拖动及键鼠焦点，详见 [正式 RDP 说明](../../../../docs/RDP.md)。

## JSONL 协议

Electron **主进程直接启动 exe**，不经过 PowerShell/Shell，`windowsHide:true`、stdin/stdout 重定向。helper 不接受 argv 配置。父窗口必须属于直接启动 helper 的进程，否则 `parent-owner-mismatch`。主进程持有会话与窗口所有权，不将 PID/HWND 选择权交给渲染页。

首包为单行 UTF-8 JSON：

```json
{"type":"connect","host":"rdp.example.invalid","port":3389,"username":"operator","domain":"","password":"<runtime stdin only>","width":1600,"height":900,"parentHandle":"0x1234","rect":{"x":0,"y":48,"width":1200,"height":700},"network":"auto"}
```

`parentHandle` 是父窗口 HWND 的十六进制文本。`rect` 使用父 HWND 客户区的**物理像素**，不是未转换的 CSS DIP；由主进程将经过校验的实际标签区域转换后提交。初始宿主隐藏并报告 `connecting/awaiting-bounds`；收到活动前台标签的 visible/focused bounds 后才真正调用 Connect，避免证书窗口先于标签意图到达。后台新标签可保持待启动，激活后开始连接。等待视口稳定至少 150 ms，按实际物理像素设置初始分辨率，宽度取偶数，单边不超过 8192，总像素不超过 16Mi。等待登录时宿主仅露出一个像素，手动登录或登录成功后展示完整区域。

视口变化稳定约 250 ms 后通过 IMsRdpClient9.UpdateSessionDisplaySettings 请求远程分辨率，失败后 1 秒重试一次。连续尺寸合并为最新值并去重，隐藏、最小化、锁定取消待发更新。控件与视口宽高各相差不超过 4 像素时按原始像素居中，差距更大时保留 SmartSizing。尺寸计算回归可执行 tests/run-display-size.ps1。

诊断保留初始 desktopWidth/desktopHeight、当前 viewportWidth/viewportHeight 和最近请求 requestedDesktopWidth/requestedDesktopHeight。displayUpdateAccepted 表示 HRESULT 为 S_OK，失败码记录在 displayUpdateError。remoteWidth/remoteHeight 来自 OnRemoteDesktopSizeChange，未收到时为空，pixelAligned 先按初始尺寸判断。

后续支持：

```json
{"type":"bounds","rect":{"x":0,"y":48,"width":1200,"height":700},"visible":true,"focused":true}
{"type":"key","action":"ctrl-alt-del"}
{"type":"clipboard-enable","enabled":true}
{"type":"release-capture"}
{"type":"release-input"}
{"type":"sync-focus"}
{"type":"suspend","locked":true}
{"type":"disconnect"}
```

上述仅为基础控制示例；剪贴板/文件命令字段与回复以 [RdpHost.cs](RdpHost.cs) 为准，操作规则与授权边界见 [输入与文件互通](../../../../docs/RDP_INTERACTION.md)。中文输入走系统控件原生 IME，不使用 Mac 的 Unicode 输入 IPC。

- `bounds.focused` 表示主进程允许当前选中、可见的 surface 接收输入，不表示 Chromium DOM 已有焦点；不能仅依赖 `document.hasFocus()` 或 Electron 焦点事件判断宿主焦点。helper 仍校验工作区或原生宿主实际处于前台、工作区可见、未最小化、未被原生模态窗口禁用。bounds 更新不调用 Focus，键鼠消息只由用户点击后实际命中的控件处理，避免工具栏操作或布局更新强抢焦点。侧栏、全屏、显示器 DPI、DOM 弹窗/菜单遮挡或标签变化时，调用方负责同步物理矩形和显隐；CSS 遮罩无法覆盖原生子 HWND。
- `suspend` 锁定时释放跟踪中的按键/鼠标、隐藏宿主并禁用控件，并关闭 helper 线程的可见原生认证对话。释放失败则明确断开，防止恢复后保留修饰键。解锁不会自行夺焦点，需主进程重新下发 focused bounds。原生输入每 500ms 至多发一次 `activity`，主进程可据此更新原型的闲置状态。
- `ctrl-alt-del` 通过非脚本 `SendKeys` 发送一组控件内的原子扫描码序列，不使用系统全局 SendInput；远端实际效果仍待 Windows 验收。
- `release-input` 幂等释放已跟踪按键/鼠标，不改变正常会话连接状态；用于窗口失焦、隐藏或证书对话引起的焦点切换。若控件拒绝释放，沿用 `input-release-failed` 明确断开，避免遗留修饰键。
- 本地工具栏与诊断的指针按下主动释放远端输入；helper 另复用 250ms 定时器检查实际桌面 HWND/后代的焦点，释放已按输入。鼠标跟踪包括左/右/中键双击及两个侧键，释放保留当前客户区坐标（查询失败退回末次位置）与侧键身份，不统一向 `(0,0)` 释放。该原生路径尚待上述真机场景验证。
- 当前前台会话使用 Windows 控件自动同步剪贴板。通过 `ManualClipboardSyncEnabled` 的读写验证和进程间互斥锁隔离其他会话。首次可见布局前授权，建立连接时若已有独占授权则直接启用原生自动同步。锁屏时助手暂停同步并回复匹配的 `clipboard-paused`。切回原桌面后仅在恢复自动模式前尝试一次手动补发。手动补发不可用时继续自动同步，插件发送保留自动同步。首次 Ctrl+V 若早于授权则延迟一次，粘贴前复核焦点和剪贴板变化计数。其他复制粘贴快捷键由系统控件处理。显式文件发送和插件使用变化计数保护的单次粘贴。磁盘、打印、智能卡、串口、设备及音频重定向仍关闭。主进程只把经用户操作取得和验证的文件清单交给固定命令，不提供任意执行入口。
- `KeyboardHookMode=1`、Windows 键和加速键设置优先发送远端；`Ctrl+Alt+Shift` 释放输入到本机，不因普通 bounds 更新自动重捕获。保留原生 IME，Windows 11 23H2+ 额外请求 `RedirectTextProcessing`；旧系统依赖控件自身 IME，尚无原生验收证据。
- 文件剪贴板支持 CF_HDROP 与虚拟 `FileGroupDescriptorW` / `FileContents`，描述符只读元数据，明确导出时才在独立 STA 分块落盘。原生 OLE 拖出保留系统 IDataObject 的按需读取；不注册拖入目标。详细操作、限额、平台限制见 [输入与文件互通](../../../../docs/RDP_INTERACTION.md)。
- 每行最多 32Ki 字符，待处理命令最多 32 条；初始分辨率每边 200–8192、总像素不超过 16Mi。stdin EOF 不等待 stdout 或 UI 线程，立即终止整个 helper，即使原生对话阻塞；因此 EOF 不保证再输出 closed 包，由主进程观察子进程退出。父 HWND 消失也关闭会话。主进程另须在关闭标签、窗口销毁、崩溃及退出时终止对应子进程，不能只移除 DOM。

## 状态、证书与诊断

stdout 仅为受控 JSONL，包括 `state`、`activity`、`metrics`、输入捕获/释放状态和 `clipboard-*`；不输出异常原文、连接 host、username、domain、密码或原始命令。剪贴板数据仅按会话互通协议传递。收到 `OnLoginComplete` 才报告 `connected`。退出码 0 为正常结束，2 为受控失败；认证对象只经 stdin 进入内存，传入 COM 后清除引用，BSTR 副本用 `ZeroFreeBSTR` 释放。托管字符串和控件内部内存不承诺全部擦除。

主进程保留白名单内的 COM、父窗口、DPI、证书等错误码，以及有界的 `rdp-disconnected-数字` / `activex-fatal-数字`；中文消息由主进程生成，不转发任意原生错误原文。`qualityLevel`、`rttRaw`、`bandwidthRaw` 和布尔请求结果经受控白名单原样传到诊断，原始值不转换为未经确认的单位或协商结果。相关内存桥接测试通过，仍未执行 Windows 原生编译/运行。

认证使用 NLA/CredSSP，`AuthenticationLevel=2`：服务器认证失败时由**系统原生证书警告**让用户明确选择，不配置静默忽略。`UIParentWindowHandle` 指向所属 Electron 窗口；认证警告事件报告 `connecting/certificate-confirmation`。警告后取消或已知证书错误报告 `error/certificate-required`，其他断开保留受控数字原因，密码失败不会统一伪装为证书错误。Windows 系统控件后端不提供“忽略所有证书”或绕过系统判定的重试参数，也未接入 TermDesk 自有指纹库/批准证书 IPC；Mac 的主进程持久信任机制不适用于此后端。主进程须保留原生确认流程，不能把“certificate-required”当成认证已通过。

`network:auto` 遵循系统 RDP 策略，并尝试公开 `UseURCP` / `EnableHardwareMode`；返回的 `urcpRequested` / `hardwareDecodeRequested` 仅表示属性设置成功，不表示已协商 UDP 或已经使用 GPU。`network:tcp` 返回 `unavailable-network-mode`：本原型未找到可靠的公开逐会话强制 TCP 控件接口，不修改用户注册表/组策略。模拟弱网应由原型外层隔离代理负责，不能冒充真实 UDP 弱网结果。

`OnNetworkStatusChanged` 可报告 `qualityLevel`、`rttRaw` 和 `bandwidthRaw`。这版 ActiveX 文档未明确这两个数值的单位，故 `rttMs`、`bandwidthKbps` 保持 null；没有可靠逐会话 UDP 协商查询，`udp` / `transport` 同样为 null。未收到事件时不制造 RTT、帧率或丢包数字。

## 官方接口依据

- [控件及 Windows 要求](https://learn.microsoft.com/en-us/windows/win32/termserv/msrdpclient10notsafeforscripting)
- [非脚本密码接口只能经 vtable 调用](https://learn.microsoft.com/en-us/windows/win32/termserv/imstscnonscriptable-interface)
- [服务器认证等级](https://learn.microsoft.com/en-us/windows/win32/termserv/imsrdpclientadvancedsettings4-authenticationlevel)
- [原生认证对话及窗口归属](https://learn.microsoft.com/en-us/windows/win32/termserv/imstscaxevents-onauthenticationwarningdisplayed)
- [控件事件及 DISPIDs](https://learn.microsoft.com/en-us/windows/win32/termserv/imstscaxevents-interface)
- [SendKeys 参数为 WM_KEYDOWN lParam 数据](https://learn.microsoft.com/en-us/windows/win32/termserv/imsrdpclientnonscriptable-sendkeys)
- [网络状态事件](https://learn.microsoft.com/en-us/windows/win32/termserv/imstscaxevents-onnetworkstatuschanged)
- [URCP 与硬件解码请求](https://learn.microsoft.com/en-us/windows/win32/termserv/imsrdpextendedsettings-property)


## 可见性与焦点恢复

隐藏视图保留最后的控件尺寸，但释放按键与捕获，取消待提交的分辨率更新；恢复时先等 Renderer 提交最新可见 bounds。sync-focus 用原生前台根窗口和实际控件焦点区分“进入 RDP 宿主”与“切到其他应用”，不主动设焦点。捕获失去通过 input-capture-lost 上报；显式返回本机的组合键仍使用 input-released，后台迟到事件不能激活另一标签。Windows COM/IME/DPI/层级实际效果仍须实机验证。
