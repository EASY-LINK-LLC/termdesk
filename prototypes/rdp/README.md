# TermDesk 标签内 RDP 原型

独立实验入口，使用现有 Electron / Vue / UI 组件。Windows 使用系统 `MsTscAx.dll`，Mac 使用 FreeRDP 3.33.1。正式版 0.1.5 的主机库、SSH、SFTP、Vault、配置格式和发布包没有接入 RDP。

## 运行

以下命令从 TermDesk 项目根目录执行。首次在新平台运行时，先按[项目启动说明](../../README.md#启动)安装该平台的 npm 依赖。

Mac arm64：

```bash
bash prototypes/rdp/native/macos/build.sh
npm run rdp:prototype
```

Mac 原生构建需要 Command Line Tools、Python 3.12+、已有 OpenSSL 3；详细条件、固定依赖版本和实际绘图边界见 [Mac 后端](native/macos/README.md)。本机已经构建成功，重复运行原型不需要重复构建后端。

Windows x64，在 Windows PowerShell 执行：

```powershell
.\prototypes\rdp\native\windows\build.ps1
npm run rdp:prototype
```

使用 Windows 已安装的 .NET Framework 编译器及 RDP 控件，不要求另装 Windows App，不自动修改系统策略。缺少编译器/控件时明确失败；[Windows 后端](native/windows/README.md) 记录系统要求、COM、DPI、证书行为及真机测试顺序。当前开发机是 Mac，Windows 编译与原生嵌入尚待实机验证。

仅构建独立原型，不启动程序：

```bash
npm run rdp:prototype:build
```

这个命令写入 `prototypes/rdp/.generated/`，Mac 还会按需构建原型的 `native/macos/out/pasteboard.node`。不会构建或覆盖正式 App、项目根的 `out/`、`release/` 或已安装程序。

## 已接入的原型流程

- 手工输入主机、端口、账号、可选域和本次密码，开启多个 RDP 标签；账号留空或仅空白时默认使用 `administrator`，显式账号保留大小写；关闭 × 直接结束所属会话。
- 表单校验和操作提示复用应用 Tips 浮层，自动消失、可关闭，不插入顶栏下的占位行。表单/Canvas 使用窗口正中央的浮层；Windows 原生桌面可见时仅显示最近一条，固定在现有 48px 标题栏内并避开原生窗口按钮，不改变桌面区域或依赖 DOM 遮挡原生 HWND。必填和范围校验继续聚焦首个错误字段。
- 连接成功后自动展开工具栏，每个标签单独保留开关；右上按钮展开/收起，悬浮显示，开关时保持桌面尺寸。支持适应窗口、Ctrl+Alt+Del、全屏、断开及悬浮诊断面板。
- Windows 原生控件在所属标签的子 HWND 内直接绘图；布局随标签区域、侧栏、工具栏和显示器缩放更新。真实焦点与 DPI 仍需 Windows 验收。
- Mac 通过 headless FreeRDP 解码，二进制传递局部 RGBA 更新到标签内 Canvas。保留完整画面基底、最多一帧在途，消费后 ACK；隐藏/暂停停止帧推送，恢复完整帧。软件 GDI / Canvas 是本轮原型路径，不能称为最终 GPU 路径。
- 远程获焦后按键和应用快捷键优先远端，`Esc` 也发给远端；`Ctrl+Alt+Shift` 返回本机工具，点击桌面重新捕获。Mac Command 按 Ctrl 发送，中文通过输入法提交和 Unicode 键盘事件发送；Windows 使用系统控件的快捷键转发及原生 IME。系统保留键、真实 Windows 组合键及原生 IME 仍有真机验收边界。
- 文本和文件通过 CLIPRDR 双向互通；粘贴等待同步确认，远端文件复制按本次意图准备临时快照，避免晚到结果覆盖本机新复制的内容。Windows 使用 Ctrl+C / Ctrl+V 复制文件，禁用画面和工具栏拖入。macOS 仍可将文件拖到远程画面。工具栏保留可拖出的文件条。文件拖入是粘贴到当前远端窗口；远端任意图标直接跨窗口拖出未实现，先复制后使用文件条/本机粘贴。完整操作和限制见 [输入与文件互通](../../docs/RDP_INTERACTION.md)。
- 诊断只展示实际取得的数据；未知 RTT、硬解、UDP 等保持未知，不用配置参数填充成实测值。

当前不接入正式主机保存、已保存凭据、音频、磁盘重定向、RemoteApp 或 RD Gateway；剪贴板仅实现文本与文件。Mac 的 RDP 工具栏支持按会话开启和关闭智能卡共享，详见[智能卡共享](../../docs/RDP.md#智能卡共享)。原型暂停只是遮挡与停止输入/画面的功能检查，不是正式主密码功能。

## 数据与进程边界

启动器为每次运行创建 `termdesk-rdp-prototype-*` 临时用户目录，关闭后清理；直接启动 main 时也不会回退到正式 TermDesk 的目录。不读取现有主机、凭据或主密码。连接表单提交后清空密码，不保存连接历史或秘密。已确认的 RDP 证书指纹单独保存在 Electron `appData/TermDesk RDP Prototype/known-rdp-certificates-v1.json`，不随临时目录删除，不与正式 SSH 信任库混用。

Renderer 继续隔离 Node 并启用 sandbox，只暴露原型白名单 IPC；主进程校验所属主框架、会话、输入范围、画面尺寸和队列上限。父 HWND、辅助程序路径及进程选择由主进程持有，Renderer 不能指定可执行路径。密码经 stdin 进入原生后端，不通过 argv 或日志。

Mac 证书须经过正常验证，或首次由用户点击“信任并连接”确认指纹后原子保存。相同地址、端口和 SHA256 后续重连及原型重启不再询问；证书变化仍需“更新信任并连接”，取消不改旧记录，读取或保存失败停止连接。Windows 保留系统原生证书确认。后台/暂停时不弹前台认证确认。隐藏、关闭、页面崩溃、stdin EOF、应用退出均处理所属原生进程；输入/画面队列超限按明确失败关闭，不能默默丢失 key-up 或控制消息后继续。

## 验证入口与范围

```bash
node --test prototypes/rdp/tests/protocol.check.cjs
node --test prototypes/rdp/tests/windows-bridge.check.cjs prototypes/rdp/tests/model.check.cjs
node --test prototypes/rdp/tests/input.check.cjs prototypes/rdp/tests/clipboard.check.cjs prototypes/rdp/tests/file-drag.check.cjs
node --test prototypes/rdp/tests/certificate-trust.check.cjs prototypes/rdp/tests/certificate-flow.check.cjs
node --test prototypes/rdp/testing/weaknet.check.mjs
./node_modules/.bin/vue-tsc --noEmit -p prototypes/rdp/tsconfig.json
python3 prototypes/rdp/native/macos/tests/smoke.py
python3 prototypes/rdp/native/macos/tests/clipboard-smoke.py
node prototypes/rdp/testing/clipboard-controller.check.mjs
python3 prototypes/rdp/testing/rdp-loopback-weaknet.py
```

- 协议检查验证分片、包长上限、画面越界、UTF-8、输入校验与无秘密诊断白名单。
- Windows 桥接和会话模型检查使用内存 Electron/helper 替身，覆盖受控错误码、原始网络指标与布尔请求结果、跨屏缩放更新、暂停/关闭、空表单取消、默认账号和证书终态。这些检查没有运行 Windows 控件，不能代替 Windows 编译、焦点/鼠标、证书或远端连接验收。
- 提示与布局另有 800/1440px 隔离浏览器证据，覆盖空账号实际提交、提示出现前后表单/桌面尺寸不变、Windows 标题栏浮层及工具栏点击。浏览器使用内存后端，不连接真实远端或运行 Windows 控件。
- 最新输入与互通检查：64 项定向检查、类型检查和独立前端构建通过；`testing/renderer-input.check.mjs` 可复验 4 场隔离 DOM 流程。Mac `testing/clipboard-controller.check.mjs` 联合实际 helper/peer 与内存 OS 剪贴板，验证失焦复制、晚到保护和发布确认后的粘贴；原生 `clipboard-smoke.py` 检查 Unicode 与双向分块文件内容，未访问用户剪贴板或真实服务器。Windows 原生仍待真机验收。
- 弱网代理使用真实 loopback TCP/UDP socket，检查延迟、抖动、限速、暂停/恢复和资源清理；详见 [模拟链路工具](testing/README.md)。它是应用层代理，不能模拟 TCP 包级重传/拥塞，RDP UDP 协商可能绕过端口代理。
- Mac smoke 使用临时证书、随机密码和真实本机 FreeRDP peer，验证证书拒绝/本次批准、NLA/NTLM 认证、错误密码拒绝、实际 BitmapUpdate 像素与键鼠收发。测试数据运行时生成并清理，不进入应用默认配置。
- 实际 Electron 界面已检查独立 userData、正常显示、工具栏隐藏及 42px 展开/收起、手动暂停/恢复、输入秘密清空和受控的 loopback 连接失败；这不代表已验收 Windows 控件。
- [Electron 正向检查](testing/electron-smoke.mjs) 已用真实 loopback RDP/NLA peer 验证精确临时指纹确认、画面脏区进入 Canvas、真实前台首点击/键盘/鼠标释放、表单与暂停隐藏恢复、关闭 helper 和数据隔离。运行 `node prototypes/rdp/testing/electron-smoke.mjs`；需已有 Playwright，可用 `TERMDESK_PLAYWRIGHT_MODULE` 指定其模块位置，不新增生产依赖。

### 本轮模拟结果

[结果 JSON](testing/rdp-loopback-weaknet-result.json) 记录四档真实本机 RDP 协议测试：基线、250ms/5Mbps、350ms/2Mbps，以及暂停/恢复。每档 4 秒、20Hz、80 次 16×16 合成 bitmap 标记均能在收到的画面基底中观察到；最大在途帧为 1，未出现意外断线或不完整帧，暂停后恢复到最新像素。

这些条件只覆盖 Mac FreeRDP、TCP、320×240 桌面的小块更新，消费方是 Python 即时 ACK。帧间隔不是输入到光子延迟，也不是 Windows 内核、UDP/H.264、1080p 全屏或跨洋流畅度；输入到光子指标保持 `null`。数值和约束均保存在 JSON，不转换为未验证的“丝滑”结论。

后续的 RDP 弱网脚本只使用真实本机 RDP 协议加合成小矩形，结果需保留场景与传输限制，不能当成全屏 Windows 桌面、跨洋线路或微软内核性能结果。真实 Windows Server 2019 / Windows 10 及跨洋线路验收已按用户要求留到后续。

## 关键文件

| 范围 | 入口 |
| --- | --- |
| 启动 / 独立数据 | `run.mjs`、`main.cjs` |
| 权限与协议 | `preload.cjs`、`protocol.cjs`、`tests/protocol.check.cjs` |
| 标签 / 输入 / 画面 | `renderer/App.vue`、`model.ts`、`input.ts`、`inputQueue.ts`、`frames.ts` |
| Windows 后端 | `native/windows/RdpHost.cs`、`build.ps1` |
| Mac 后端 | `native/macos/helper.mm`、`build.sh`、`bundle.py` |
| 输入与互通 | `renderer/input.ts`、`clipboard.cjs`、`file-drag.cjs`、`native/macos/clipboard_bridge.hpp`、`clipboard_files.hpp`、`pasteboard.mm`；Windows `ClipboardFiles.cs` |
| 模拟链路 | `testing/weaknet.mjs`、`testing/README.md` |

选型与正式接入的兼容边界仍见项目 [RDP 方案](../../docs/RDP_PROPOSAL.md)。


## 正式发布原生资源

正式应用自 0.1.6 包含 RDP，与本原型共用运行时。Windows helper 可按 Windows build.ps1 或 [Mac 交叉编译说明](native/windows/README.md) 构建；交叉编译不能代替 Windows 原生体验验收。Mac 发布使用 macOS 12 兼容的私有 OpenSSL，先运行 `python3 prototypes/rdp/native/macos/build-openssl.py`，再运行 `bash prototypes/rdp/native/macos/build.sh`，并构建 pasteboard 桥。FreeRDP 禁用不在支持范围内的 AAD/JSON，避免引入 Homebrew 的较高系统版本依赖。打包门禁验证 ARM64、所有 RDP Mach-O 的最低系统版本以及 Windows x64 PE；最新交付状态见项目 RELEASE 和 handoff。
