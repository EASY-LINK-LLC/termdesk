# TermDesk Go/Wails 迁移验证版

本版运行时已移除 Node 和 Electron。分支为 `codex/wails-proof-of-concept`，对照版本为 Electron 0.2.13（`main` 的 `e25c3f7`）。原 Vue 页面、预加载接口、主分支和 Electron 打包入口保持原样。双平台全流程验收尚未完成，测试前请保留原安装包和数据库备份。

## 试用和工作区兼容

Mac 测试包在 `release/wails/0.2.14.2/`，Windows 测试包在 `release/wails/0.2.14.3/`，常规构建输出到 `release/wails/native/`。自本地测试版 0.2.14.2 起，正常启动直接使用 Electron 原工作区。测试前请先备份工作区，切换版本时先退出正在使用的客户端。两版使用独立的进程锁，不能同时编辑同一数据库。

- Mac ARM64 可挂载 DMG 后复制应用，或解压 ZIP。本地 ad hoc 签名，未公证。FIDO2 使用原版约定的 Homebrew ykman Python 环境。
- Windows x64 需要 WebView2、.NET Framework 4.8 和管理员安装权限。0.2.14.3 恢复原版 NSIS 安装向导、应用标识、图标和快捷方式，直接覆盖 `%ProgramFiles%\TermDesk\TermDesk.exe`，沿用 `TermDeskYubiKey` 服务。先退出原版和预览版，再运行未签名的安装包，无需手动卸载。更新保留个人数据库，正常卸载也默认保留。
- 检测到并行安装的旧预览版时，安装成功后由固定目录中的旧卸载器移除该程序、快捷方式和服务。若目录异常或旧程序仍在运行，则保留旧程序并提示。原版和预览版的数据目录均不参与清理。
- 工作库沿用原路径，macOS 为 `~/Library/Application Support/TermDesk/termdesk.db`，Windows 为 `%APPDATA%\TermDesk\termdesk.db`。已有工作区直接按原认证方式解锁，无需导出导入。检测到数据库被其他进程替换或修改时，Wails 停止保存，避免覆盖。旧版 Windows 系统密钥数据仍需原客户端、原用户完成迁移。
- 早期预览版的 `TermDesk-Wails` 目录保留原样，不自动合并、移动或清理。Windows WebView2 缓存位于 `%LOCALAPPDATA%\TermDesk\WebView2`。浏览器本地偏好不会从 Electron 自动复制。
- 包含测试用的 `--smoke` 和 `--check-desktop` 入口，均使用临时数据。正常启动走 Go 桌面服务。

## 体积对照

2026-12-17 在 Apple Silicon 上构建。下表按十进制 MB 计算，1 MB 等于 1,000,000 字节。

| 平台和口径 | Electron 0.2.13 | 上一版 Wails 含 Node | 当前 Wails | 相对 Electron 降幅 |
|---|---:|---:|---:|---:|
| Mac ARM64 ZIP | 117.06 | 54.72 | 17.69 | 84.89% |
| Mac ARM64 应用文件 | 267.34 | 159.35 | 43.08 | 83.89% |
| Windows x64 NSIS | 103.01 | 44.73 | 23.01 | 77.67% |
| Windows x64 应用文件 | 388.26 | 164.29 | 81.47 | 79.02% |

当前 Mac ULMO DMG 为 14.85 MB。没有同口径 Electron DMG，降幅采用 ZIP 对 ZIP。基线来自 `release/mac/size-test-0.2.13` 和 `release/win/size-test-0.2.13` 的实际归档。Mac 解压应用，Windows 提取两版安装包内的 app-64.7z。按普通文件长度合计，排除符号链接和安装器临时文件。未计系统 WebView、磁盘分配粒度、用户数据、卸载器和首次运行缓存。Windows 数字为解包实测，尚未测量真机安装后的磁盘占用。Windows 私有 FIDO2 目录占 40.51 MB。

## 运行架构

- `build.mjs` 用 Vite 直接编译原 Vue 和 preload，只有 Wails 构建将 Electron 导入指向 `transport.js`。Go 从 Wails 调用上下文识别窗口。构建和测试驱动仍使用 Node。原 JS 服务子进程、Node 二进制、ssh2 和原生 Node 扩展均已移出 Wails 包。
- `service.go` 管理窗口、会话、操作取消和安全状态。`database.go` 通过校验摘要的原生 SQLCipher 助手读写，校验 MAC、解密文档、轮换数据密钥，并在替换数据库前回读临时文件。`rules.mjs` 和 `session-build.mjs` 在构建时复用原有 TypeScript 校验、合并、主机运维和平台规则，由 Go 内嵌的 goja 执行。应用仍含这些 JavaScript 规则及 Vue。
- SSH 传输、密码及软件私钥、硬件签名校验、PTY、受限的单次提权签名与端口验证走 Go。SFTP 由 pkg/sftp 编解码。Finder 文件承诺使用 AppKit，拖入文件先暂存再传输。远端运维脚本仍要求目标系统具备相应工具及 Python。
- PIV 使用原生安全助手。FIDO2 复用原 Python 助手，Windows 使用随包的私有运行环境和受保护服务。RDP 继续使用 Mac FreeRDP 和 Windows ActiveX 助手。VMRack 官网操作使用单独的临时 WKWebView 或 WebView2 登录窗口，页面不加载桌面绑定。
- `record-rules.ts` 复用原版 Vault、Snippets、HostSystems 和私钥来源检查。Go 负责文件令牌、私钥解析、生成、二次验证、用户确认及原子写库。跨窗口共享同一服务，安全操作持有者关闭窗口后释放占用。
- SFTP 每个窗口按提交顺序最多运行两项传输。已提交的传输保留到任务结束或取消，锁屏期间需要确认的覆盖操作等待解锁。RDP 目录复制单独受会话限制，在同一传输面板展示进度并支持取消。Mac RDP 使用系统剪贴板，在前台且焦点位于已连接的远程桌面时同步。切换会话、失焦和锁屏后停止轮询。

## 验证边界

以下结果基于 2026-12-17 的本地构建。Go 竞态检查、模块校验、静态检查、17 组服务集成测试和 2 项 Electron 互通测试通过。parity.mjs 从 preload 提取出 172 个不同的调用和事件通道，均能在 Wails 实现中找到对应名称。该检查只核对名称，不能推断所有参数、错误分支或页面行为一致。

| 范围 | 本机已验证 | 仍需验收 |
|---|---|---|
| 界面 | 解压后的 Mac 应用在仅系统目录的 PATH 下通过下方双尺寸对照和双窗口联动。另用内存测试端验证 xterm 320 KiB 回显 | 其他页面及异常分支、原生窗口装饰、鼠标拖动、快捷键、高 DPI 和辅助功能。没有逐像素或全流程一致性结论 |
| SSH、SFTP | Mac 临时回环 SSH 服务器验证指纹拒绝、错密、密码、加密 Ed25519 和从凭据库读取的加密 PuTTY v2 RSA、握手取消、终端流控和锁屏恢复。系统 OpenSSH SFTP 子系统完成 2,097,289 字节随机文件和中文目录往返、预览、改名、拖入后端和链接拒绝。另测 SFTP 子通道关闭后重新列目录、缺失路径、二进制及超大文本提示、空目录删除确认与取消、历史去重、同一回环服务器两条独立 SSH 会话之间的文件复制。单元测试覆盖队列并发、排队取消、路径冲突和跨会话保护 | 系统拖放手势、跨服务器复制、大文件、断线恢复、其他服务器及私钥格式、长时间运行 |
| 数据库 | 临时 SQLCipher 文件双向互通，Mac 在默认目录加载 Electron 测试库并原样解锁，另一个实例保存后旧实例拒绝覆盖。Electron 重新打开 Wails 导出数据。主机、凭据去重及编辑冲突、取消删除或解除引用、私钥文件授权、片段排序、错密、损坏库保护、主机变更清除失效的 root 密码、多窗口安全任务隔离及备份合并 | 未解锁个人原库。历史系统密钥与真实硬件加密库待验证 |
| YubiKey、提权 | 原生测试读卡器模拟 PIV，双设备显式选择、优先主钥匙、等待期间切换备用、改名及授权过期、主钥匙授权移除、禁止移除最后一把、密码切换、取消与冷却。软件 SK 签名、软件提权确认、错误口令、重放及锁屏拒绝 | 实体设备、PIN、触摸、热插拔、FIDO2 驻留凭据、实际 sudo、服务安装和设备权限 |
| 远程桌面 | Mac FreeRDP 连接本机 TLS fixture，收到 800×600 帧并应答。独立 NSPasteboard 实测文本、文件 URL 和过期写入保护。模拟文件插件验证目录收发、分页、取消、共享变更和大小变化。焦点与剪贴板联动、Windows 布局、全屏事件、输入边界、错误及诊断事件为模拟测试。临时数据库下切换标签后，旧证书确认结果未能写入信任记录 | 真 Windows 服务器、ActiveX、NLA、网关、文件插件、剪贴板联动、全屏和焦点切换。Windows 使用原 Vue 工具栏，在 ActiveX 窗口上排除控件占用的矩形，保持远程视口尺寸。与 Electron 独立浮窗的显示和交互差异待真机对照 |
| 其他 | 模拟平台签名读取、登录域名限制、运维规则及分段终端回执。原项目类型检查通过。43 个测试文件中 587 项通过，依赖专用账户测试镜像的 4 项跳过。原 RDP 140 项通过 | 未连接真实云账号，未下单，未执行服务器账户变更、端口迁移、软件安装或防火墙变更。串口硬件待测。原版测试不能代替 Wails 端到端测试 |
| 交付 | ZIP 完整性和解包差异检查、DMG 只读挂载与签名校验、Windows 交叉编译、NSIS 解包和应用目录逐文件比对，核对原版升级 GUID、三页向导及安装器、卸载器、主程序的七种尺寸图标 | Windows 真机安装、运行、升级、卸载保留数据以及签名公证 |

### 页面和入口核对

对照的是本地 Electron 主分支 e25c3f7。开启 `TERMDESK_VIEW_AUDIT=1` 后，打包脚本按原版配置在内存编译 renderer，再和 Wails 的 Vue 模块清单比较。Mac ARM64 和 Windows x64 两次均得到相同的 97 个模块。99 个受跟踪的 Vue 文件中，`components/operations/Logs.vue` 及 `Network.vue` 在两版中都没有进入构建。静态检查同时对照 renderer、preload、共享类型和原版 RDP 组件的源码。模块清单相同不能证明原生控件、真实 API 返回或每项交互相同。

| 页面与流程 | 本轮核对方式 | 仍需实际操作 |
|---|---|---|
| 主机库、分组、窗口、凭据、设置、安全入口 | 双端 Vue 表单、数据回读、Mac 双窗口与锁屏、临时数据库导入导出 | 原生文件选择、跨应用复制、快捷键组合与高 DPI |
| SSH 连接、身份与密钥、SFTP 双栏、RDP 登录 | 双端表单和取消，另用独立回环服务测试协议 | 带真实会话的整套前端操作、拖放和重连 |
| YubiKey 注册、管理、登录与提权 | 两端登记入口，模拟 PIV 和 CTAP、错误与切换竞态测试 | 实体设备、拔插、Windows 服务 |
| 串口、终端、片段 | 串口设置表单、终端回显、服务端片段读写、原版回归 | 串口硬件、终端长时间负载、片段面板全部交互 |
| Linux 账号、软件、服务、网络、性能、日志、防火墙 | Vue 模块、原版规则测试和本地模板流程 | 变更服务器配置、账户初始化和安装软件均未执行 |
| VMRack 账号、服务器、资源、订单、支付、控制台 | Vue 模块、空账号和添加表单、原版模拟请求与规则测试 | 登录真实云账号及提交业务操作均未执行 |

### Mac 桌面交互对照

在 1440×920 和 900×640 两种窗口尺寸下，`compare-ui.mjs` 各启动一次原版 Electron 主进程和解包后的 Wails 程序。双方均使用新建的临时工作区，通过同一个 `ui-flows.js` 操作 Vue。每种尺寸比较 49 个检查点，控件数量、顺序和结构指纹均相符，所选容器取整后的宽高差为 0 CSS 像素。检查点编号对应下表。

| 检查点编号 | 覆盖行为 |
|---|---|
| 30–32 | 启动、主密码创建、空主机库 |
| 33–38 | 新增和编辑 SSH、RDP、串口主机。检查默认用户名、端口、RDP 域、波特率和保存后回读。取消 RDP 草稿后重开，确认无残留 |
| 40–42 | 创建分组，返回未分组主机，切换列表和卡片 |
| 43–46 | 密钥管理、私钥导入和生成弹窗、密码凭据新增。通过 preload 检查绑定、验证后导出及命令片段存取 |
| 47–49、56、82–84、88–89、91–92 | 本地防火墙模板创建、回读、编辑取消与删除，核对弹窗头尾和表格。VMRack 空账号列表和添加账号弹窗，取消后不发起远程请求 |
| 70–74、90 | SSH 协议切换、身份选择、编辑侧栏、密码显隐、私钥口令以及未选私钥时的提交状态 |
| 75–76、85–87 | RDP 登录表单、标题、输入区、按钮区、密码显隐及关闭重开后的清空 |
| 77–81 | SFTP 双栏、主机选择、无结果筛选与重置、独立 SSH 连接入口、身份选择和关闭。左侧仅访问临时测试目录 |
| 50–55 | 设置、导入数据库及 YubiKey 登记弹窗，修改主密码，锁定后用新密码解锁，回读主机和凭据 |

指纹由控件类别、角色、可访问标签、类型、占位文案和普通按钮文本按显示顺序计算。检查不保存输入值或页面正文。仅比较选定页面区域，未对每个子控件的坐标、字体渲染和图标逐像素比对。另在 Wails 中通过“新建工作区窗口”打开第二个真实窗口，验证主机、凭据、改名同步和两窗口联动锁屏。

### 本轮修复

- SSH 主机指纹弹窗排队显示。区分认证被拒绝、用户取消、名称解析失败、连接被拒绝和超时。历史文件读取失败会反馈错误。
- SFTP 通道关闭时清除对应缓存，下一次请求重新打开。配置预览和本地副本限制并发，检查文件类型、大小和锁定状态。打开副本沿用原版的随机名称和受限扩展名。
- RDP 复用原版错误码、诊断字段及剪贴板阶段文案。证书确认限定在前台选中会话，切换后旧结果失效。补全全屏状态、帧应答超时、输入边界检查和失焦保护。Mac 专用样式对齐 RDP 复选框和模板删除框。
- PIV 切换设备时同步取消旧请求，回收旧读卡进程后再请求新设备。提权验证弹窗显示本次目标。串口输入按会话排队，设备不存在时恢复原版提示。

### 私钥格式

Go 读取已有的 PuTTY v2 RSA、DSA 文件，校验完整性并支持原来的 AES-256-CBC 加密格式。PPK v2 的旧算法仅限兼容读取，应用继续生成 Ed25519 密钥。用临时生成的密钥对照原版 ssh2 公钥解析，并以 Go 签名验签，覆盖这两种 PPK、传统 PEM RSA、P-256、P-384、P-521 和加密 OpenSSH Ed25519。错口令和损坏的 PPK 被拒绝。仅部分格式做了回环 SSH 登录。没有使用个人私钥或真实服务器。

### FIDO2 登录验证

`TestServiceFIDO` 在 Mac 上运行应用包内的 `credentials.py`，仅替换设备枚举和 CTAP 通信。测试在临时目录中模拟两把钥匙，读取 Ed25519 驻留凭据，创建 P-256 凭据，拒绝无效序列号和重复 PIN 提交，检查列表隐藏内部引用，再绑定主备凭据。Go 客户端与本机 SSH 服务完成签名和验签，覆盖仅触摸、选择备用钥匙、设备强制 PIN、服务器拒绝仅触摸签名后重新确认公钥并追加一次 PIN 验证。

另测了错 PIN、系统锁屏后拒绝旧 PIN、等待触摸时关闭标签、跨登录与凭据管理共享 15 秒冷却且重复尝试不延期，以及仅移除本地记录。原版 Python 的 14 项凭据测试和 22 项模拟 Windows 读卡测试通过。这些结果不覆盖 USB、实体触摸、设备固件或运行中的 Windows 服务。

## 真机对照顺序

1. 在独立用户目录分别启动 Electron 和 Wails。使用同一份脱敏备份和一致的系统缩放，逐页对照主题、字号、布局、弹窗、快捷键、全屏与多窗口。分别检查取消、重试、锁定、应用重启和错误提示。
2. 使用测试库覆盖首次创建、导入合并、跨窗口修改冲突、旧密钥迁移、恢复备份与旧版重新打开。导出前验证主密码或硬件，取消后确认不会继续导出。
3. 使用测试服务器覆盖首次信任及指纹变化、密码和加密私钥、FIDO2 登录、多设备切换和取消、主备钥匙配对及撤销、SFTP 跨服务器与拖放。单独验证串口热插拔和锁屏恢复。
4. 在 Windows 分别验证全新安装、原版覆盖、旧预览版升级、两者并存升级和默认卸载。核对安装向导、桌面及开始菜单快捷方式、任务栏图标、单一卸载项、YubiKey 服务和实际安装后占用。用测试库确认覆盖后可直接解锁，默认卸载后库文件仍在。用测试 RDP 服务器验证两端登录、焦点、展开与隐藏工具栏、文件插件、剪贴板及锁屏后恢复。跨系统测试使用无敏感信息的独立剪贴板环境。

## 构建和复查

以下命令从项目根目录运行。先准备项目 npm 依赖、go.mod 指定的 Go 工具链、原版 SQLCipher 和 RDP 资源。Mac 需要 Xcode 命令行工具，FreeRDP 参见 [原生构建说明](../rdp/native/macos/README.md)。两个平台共用前端输出，顺序构建。Windows 交叉编译沿用 [RDP 构建脚本](../../scripts/build-rdp-windows.mjs) 约定的 Roslyn 和 .NET Framework 4.8 参考程序集目录。官网登录助手依赖 [Microsoft.Web.WebView2 1.0.2903.40 SDK](https://www.nuget.org/packages/Microsoft.Web.WebView2/1.0.2903.40)，构建脚本校验固定 SHA-256。

```sh
export TERMDESK_VIEW_AUDIT=1
node prototypes/wails/build.mjs darwin
node prototypes/wails/check.mjs
# 对照需要本仓库的原版 Electron 编译输出 out/。缺失时先运行 npm run build。
node prototypes/wails/compare-ui.mjs
export TERMDESK_RDP_TOOLCHAIN=/path/to/rdp-toolchain
export TERMDESK_WEBVIEW_SDK=/path/to/microsoft.web.webview2.1.0.2903.40.nupkg
node prototypes/wails/build.mjs win32
node prototypes/wails/audit.mjs release/wails/native/mac-arm64 release/wails/native/windows-x64
node prototypes/wails/package-windows.mjs
# 指定本地测试版时，两步使用相同的版本号。
# node prototypes/wails/build.mjs win32 0.2.14.3
# node prototypes/wails/package-windows.mjs 0.2.14.3
(
  cd release/wails/native
  ditto -c -k --keepParent --norsrc 'mac-arm64/TermDesk Wails.app' TermDesk-Wails-mac-arm64.zip
  hdiutil create -ov -format ULMO -fs HFS+ -volname 'TermDesk Wails' -srcfolder mac-arm64 TermDesk-Wails-mac-arm64.dmg
  hdiutil verify TermDesk-Wails-mac-arm64.dmg
  shasum -a 256 TermDesk-* >SHA256SUMS
)
```

先构建以生成嵌入资源。Mac 回环测试需要系统 SFTP 子系统、Homebrew OpenSSL 3、ykman 的 Python 环境和 FreeRDP fixture。缺少 fixture 时执行 `python3 prototypes/rdp/native/macos/tests/smoke.py`。

```sh
npm run typecheck
(cd prototypes/wails && go vet ./... && go mod verify && go test -race -count=1 ./...)
(cd prototypes/wails && TERMDESK_WAILS_SERVICE_TEST=1 go test -race -count=1 -run '^TestService(Database|SSHAndSFTP|SSHCancelHandshake|MergeCredentials|PIV|RDP|Approval|CredentialFlows|KeySources|Remember|SnippetFlows|Recovery|MultiWindow|PIVChoices|NeverLock|FIDO|RDPCertificate)$' -timeout 240s -v .)
(cd prototypes/wails && TERMDESK_WAILS_SERVICE_TEST=1 go test -race -count=1 -run '^TestKeyCompatibility$' -v .)
TERMDESK_WAILS_INTEROP=1 TERMDESK_WAILS_SERVICE_TEST=1 ./node_modules/.bin/vitest run prototypes/wails/interop.test.ts
/opt/homebrew/opt/ykman/libexec/bin/python -I -B tests/fido_credentials_test.py
/opt/homebrew/opt/ykman/libexec/bin/python -I -B tests/windows_fido_reader_test.py
(cd native/fido2/service && go test -race ./...)
(cd native/security && go test -mod=vendor -run 'Test(PairTouchAndDualEnvelope|SingleRecipient|MultiDeviceSelection|EnrollmentLimitAndLegacyRecipients)$' .)
stage=$(mktemp -d /private/tmp/termdesk-board.XXXXXXXX)
clang -Os -framework AppKit -mmacosx-version-min=12.0 prototypes/wails/service/ClipboardCheck.m -o "$stage/check" && "$stage/check"
node --test prototypes/rdp/tests/*.check.cjs
./node_modules/.bin/vitest run tests/{file-access,host-systems,remote-system,sftp-protocol,ssh-protocol,fido-cancel,fido-service,workspace-database,rdp-package}.test.ts
./node_modules/.bin/vitest run tests/{vault,vault-input,piv-selection,security,serial,workspace-merge,rdp-connection,rdp-keys,terminal-reconnect,terminal-tabs,resize-scheduler}.test.ts
```
