# TermDesk Wails 第三阶段预览

目标是复用现有界面并逐步替换桌面运行时。Electron 基线为 `e25c3f7`，`npm run dev` 和 `npm run package:all` 仍使用 Electron。预览版已有真实网络连接和持久化能力。完成双平台验收前，日常工作继续使用 Electron。

## 试用与数据隔离

- Mac ARM64 在 `release/wails/preview/` 下打开 `TermDesk-Wails-mac-arm64.dmg`，将 TermDesk Wails.app 拷贝到应用程序目录。也可解压同名 ZIP。仅有本地临时签名，未公证。FIDO2 沿用原程序的 ykman Python 环境。
- Windows x64 使用 `release/wails/preview/TermDesk-Wails-windows-x64-setup.exe`，需要 WebView2 和管理员安装权限。安装包未签名，会写入独立的 `Program Files\TermDesk Wails` 并注册 `TermDeskWailsYubiKey` 服务。服务按固定路径、进程身份和运行时摘要校验调用。直接从构建目录启动 EXE 无法验证该服务。卸载保留用户数据库。
- 正常启动默认连接打包服务。工作库分别为 `~/Library/Application Support/TermDesk-Wails/termdesk.db` 和 `%APPDATA%\TermDesk-Wails\termdesk.db`。程序不自动打开原库，不共享 Electron 的 Chromium 配置，也不迁移原版的终端本地偏好。
- 建议先用测试主机和临时工作库。验证兼容性时，从 Electron 导出独立加密备份，在预览版首次启动页面选取备份并按原认证方式解锁。已建库时按原有合并规则处理，保留本地认证配置。不要覆盖原件。旧版 Windows safeStorage 密文须先在原客户端完成迁移。硬件保护的数据库仍需对应的实体钥匙。

## 运行架构

Go + Wails v3 负责窗口、文件选择、证书确认、剪贴板文本、系统锁定和进程生命周期。Vite 直接编译原 `src/renderer` 和 `src/preload/index.ts`，仅在此构建中把 Electron 导入映射到 `transport.js`。前端仍通过 `window.termdesk` 调用业务功能。

为保持认证、会话、文件传输和数据库行为，本阶段用随包的 Node 24.24.0 运行原 `src/main/index.ts` 编译出的本地服务。包内同名 electron 目录仅含 `service/desktop.cjs` 适配层。服务通过私有进程管道通信，不启动对外监听的 IPC 端口。窗口身份由 Go 绑定。RDP 像素通过二进制帧进入 Go，再由 WebView 解码并确认。Windows RDP 原生助手和 FIDO2 客户端由拥有窗口的 Go 进程直接启动，保留父进程校验。Electron 默认服务、管道、安装路径和浮动工具栏保持原配置。

### SSH 迁移范围

- 密码登录的普通工作区 SSH 和 SFTP 会话由 `ssh_transport.go` 负责 TCP、SSH 握手、保活、PTY、终端尺寸、命令和 SFTP 子系统。Go 把服务器公钥交给原有主机信任库与确认弹窗，通过后才接收登录密码。同一连接重新协商时只接受首次通过的公钥。认证失败不自动重试。
- `service/ssh-client.cjs` 只替换打包服务中 `src/main/ssh.ts` 对 Client 的引用。复用 ssh2 1.17.0 的 SFTP 编解码器和现有文件队列。每个通道最多在途 8 个 32 KiB 数据块，终端暂停时独立的 SFTP 通道仍可工作。升级 ssh2 时需重新核对 SFTP 内部接口和流量控制。
- 软件私钥、YubiKey 及代理转发、端口迁移、RDP 网关沿用原有 SSH 实现。旧服务器算法协商、慢速网络、长时间会话和远端运维功能仍需验收。生产主机请继续使用 Electron。

### 包体积

本阶段仍需 Node。2026-12-17 本地构建的 Mac LZMA 压缩 DMG 约 41.3 MB，同一应用的 ZIP 约 54.7 MB，Windows 安装包约 44.7 MB。DMG 已只读挂载并核对应用文件与签名，节省的是下载体积。按文件字节求和，Mac 和 Windows 展开后分别约 159.4 MB、164.3 MB，其中 Node 可执行文件分别约 122.8 MB、91.1 MB。第一阶段的 9.82 MB / 4.92 MB 仅涵盖隔离实验。后续缩减安装体积的主要工作是逐项用 Go 替换服务并移除 Node。

## 已验证和待验收

| 范围 | 截至 2026-12-17 的本地结果 | 尚未验证或存在差异 |
|---|---|---|
| Mac 桌面 | 仓库外解压后签名和文件校验通过。WKWebView 创建密码库、主机卡片、SSH 会话创建和关闭、RDP 可用性、锁定解锁通过 | 未逐页做视觉比对。系统锁屏、休眠、多窗口和连续运行待真机验收 |
| SSH | 真实回环通过拒绝未知指纹、错误密码、复用已确认指纹、密码与加密 Ed25519 私钥登录、终端尺寸调整、中文回显和取消卡住的握手。Go 通道暂停恢复后 384 KiB 顺序一致，独立命令通道识别预设的系统信息 | 测试端仅返回固定信息或回显，无外部主机、提权、跳板或弱网测试 |
| SFTP | 终端暂停时同一 SSH 连接可以列目录。通过 macOS OpenSSH 子系统上传和下载中文文件名的 2,097,289 字节随机文件，逐字节一致 | 待大文件、断线、并发和拖放验收 |
| RDP | Mac FreeRDP 在回环服务上核对临时 TLS 证书指纹，收到 800×600 帧并确认呈现。另有 WebView 合成帧像素校验 | 未接入实际 Windows 桌面。Windows 使用系统标题栏和内嵌工具栏，原生窗口、缩放、输入焦点、双向文件及文本剪贴板需真机测试 |
| YubiKey | 保留 PIV、FIDO2 业务路径。Windows 两种服务编译、运行时打包、服务协议、取消和迟到事件的软件测试通过 | 未在 Windows 安装服务，未验证实体钥匙、PIN、触摸、拔插、SSH 硬件签名及硬件库解锁 |
| 数据库 | 原 Electron 数据层生成的临时 SQLCipher 备份在打包服务导入，添加命令片段后导回原数据层。8 台测试主机、凭据和新旧片段一致。拒绝错误口令，重启后可解锁 | 仅测合成数据和密码模式。未读取真实用户数据库，未覆盖所有历史版本和文档组合 |
| Windows | x64 交叉构建，安装包解压及内容比对。构建机上模拟 win32 入口验证服务启动与 RDP 发现 | 不涵盖安装、WebView2、ActiveX 和系统服务运行 |
| 其他 | 复用原 Vue 页面、样式、组件和业务通道 | 原生文件拖放和 VMRack 隔离网页窗口尚未接入。串口与运维操作尚未逐项验收 |

回环测试覆盖打包后的服务和助手。图形自动检查另用内存 SSH 回显 320 KiB 至 xterm。两项结果不能用来推断真实网络吞吐、长时间内存占用或高分辨率 RDP 延迟。

## 构建和复测

在 Apple Silicon 仓库根目录使用已安装的前端依赖，或先执行 `npm ci`。Go 工具链由本目录 go.mod 指定。沿用 Electron 项目所需的 SQLCipher、RDP 助手、插件和网关资源。Mac 环境参考 [FreeRDP 构建文档](../rdp/native/macos/README.md)。首次构建按固定摘要下载对应平台 Node 压缩包，Windows 沿用原 FIDO2 打包脚本。两个目标共用前端输出，须依次构建。

```sh
node prototypes/wails/build.mjs darwin
node prototypes/wails/check.mjs
ditto -c -k --keepParent --norsrc 'release/wails/preview/mac-arm64/TermDesk Wails.app' release/wails/preview/TermDesk-Wails-mac-arm64.zip
(cd release/wails/preview && hdiutil create -ov -format ULMO -fs HFS+ -volname 'TermDesk Wails' -srcfolder mac-arm64 TermDesk-Wails-mac-arm64.dmg && hdiutil verify TermDesk-Wails-mac-arm64.dmg)
node prototypes/wails/build.mjs win32
makensis -V2 prototypes/wails/installer.nsi
```

桌面检查可传入解压后的可执行文件路径。它依次运行 `--smoke` 的内存实验和 `--check-desktop` 的打包服务检查，都使用临时工作区并要求收到完成标记。Windows 需在对应系统单独运行桌面检查。

```sh
(cd prototypes/wails && go test -race ./... && go vet ./... && go mod verify)
(cd native/fido2/service && go test -race ./...)
node --test prototypes/wails/service/*.test.cjs prototypes/rdp/tests/{windows-bridge,certificate-flow,surface-switch,protocol,clipboard}.check.cjs
TERMDESK_WAILS_INTEROP=1 TERMDESK_WAILS_SERVICE_TEST=1 ./node_modules/.bin/vitest run prototypes/wails/interop.test.ts
./node_modules/.bin/vitest run tests/fido-service.test.ts tests/fido-cancel.test.ts tests/ssh-protocol.test.ts tests/sftp-protocol.test.ts tests/file-access.test.ts tests/host-systems.test.ts tests/remote-system.test.ts tests/workspace-database.test.ts tests/rdp-package.test.ts
```

Mac 回环测试使用 `/usr/libexec/sftp-server`、Homebrew OpenSSL 3 和项目自己的 FreeRDP fixture。若尚未生成 `.cache/fixture-server`，先运行第一条命令。跨端数据库测试由上面的 Vitest 单独提供临时备份。

```sh
python3 prototypes/rdp/native/macos/tests/smoke.py
(cd prototypes/wails && TERMDESK_WAILS_SERVICE_TEST=1 go test -race -count=1 -run '^TestService(Database|SSHAndSFTP|SSHCancelHandshake|RDP)$' -timeout 150s -v .)
```
