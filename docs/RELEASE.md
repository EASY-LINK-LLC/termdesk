# 桌面打包与平台验收

## Electron 构建与发布

从 0.2.16 起，Windows x64 和 macOS ARM64 统一使用 Electron、Node.js 和原有 Vue 界面。Windows 主窗口和 VMRack 登录窗口都使用随包的 Chromium，无需 WebView2。Windows YubiKey 服务仍用 Go 构建，RDP 助手仍需要 .NET Framework 4.8。

推送 main 或 master 触发两个平台的 Electron 构建。与 package.json 版本一致的 v 标签会触发构建，两个 ZIP 校验通过后才发布 GitHub Release。[桌面工作流](../.github/workflows/desktop-build.yml)保留版本和压缩包内容检查。Windows ZIP 只包含安装程序。

[Go/Wails 原型](../prototypes/wails/README.md)保留用于历史对照与工作区互通测试。切换前请备份数据库并退出其他版本，两套客户端共用原工作区，但进程锁彼此独立。验证互通时可将 `TERMDESK_WAILS_TEST_RESOURCES` 设为旧版 Mac 解包后的 `TermDesk.app/Contents/Resources` 绝对路径，再按原型说明运行 interop.test.ts。

首次准备依赖时在项目目录执行 `npm ci`，已有依赖的重新打包不需要机械重复安装。`npm run package:mac` 在 macOS 上生成 Apple Silicon 分享 ZIP，校验成功后自动删除项目内本次打包的 TermDesk.app；`npm run package:win` 构建 Windows x64 NSIS 安装程序，可从 macOS 交叉打包；按用户要求不再生成 Windows 便携 zip；`npm run package:all` 在 Mac 上先完成一轮生产构建，再依次打包两平台。产物按 `release/${os}/` 分平台保存：macOS 为 `release/mac/`，Windows 为 `release/win/`；不发布、不自动覆盖系统中的已安装 App。

0.2.13 将 Windows YubiKey 服务、RDP 剪贴板和工作区改动合并发布。Windows 禁用向 RDP 画面及工具栏拖入文件，保留文本和文件复制粘贴。发布说明见 [v0.2.13](releases/v0.2.13.md)。

`config/electron-builder.json` 固定应用 ID `com.laya.termdesk`，应用名 `TermDesk`；首次使用需要下载对应 Electron 运行时及 NSIS 工具。包含 YubiKey 服务的安装包使用所有用户模式，程序目录固定为 `%ProgramFiles%\TermDesk`。安装、升级和卸载由 Windows 确认管理员权限，安装完成后从普通用户桌面启动主程序。卸载默认保留用户数据和主密码；新卸载选项可显式清理个人信息。安装范围不等于运行账号，主密码库继续属于实际运行的 Windows 用户。当前包未使用开发者证书签名或 Apple 公证。平台图标保存在 `build/`，修改图标可在 Mac 执行 `npm run icons`，无需新增依赖；Windows 打包直接使用生成好的 ICO。

包只包含生产 `out/`、清单及运行依赖，排除源码、测试、截图和真实用户数据。SSH 使用 ssh2 的 JavaScript/Node crypto 实现，排除本机构建的可选 cpu-features 和 sshcrypto 加速模块，避免 Mac 二进制混入 Windows 包；不改变支持的 SSH 认证流程。ssh2 的过滤仅针对 `crypto/build/`，必须保留 `crypto/poly1305.js` 等纯 JS/WASM 运行脚本。Finder 原生拖拽模块只通过 mac.extraResources 放入 App 的 `Contents/Resources/native/`，必须与 App 架构相同。`npm run build` 会先按本机架构检查/编译该模块，因此不要仅修改 builder 的目标架构进行跨架构 Mac 发布。

### 安装包体积

Mac 默认仍生成 ZIP。需要更小的离线包时，执行 `npm run package:mac:compact` 生成 `release/mac/TermDesk-<版本>-mac-arm64.tar.xz`。在空目录用 `tar -xf <压缩包路径>` 解压，得到同样的 TermDesk.app。两种压缩格式的安装占用相同。GitHub Release 继续使用 ZIP。

前端专用库放在 `devDependencies`，由 Vite 编译进渲染进程并在 `out/renderer/licenses/renderer.md` 生成许可清单。主进程直接加载的 SSH 和串口库保留在 `dependencies`。串口预编译模块在全局 `files` 中按目标架构筛选。避免在 `mac.files` 或 `win.files` 中只写排除项，这会让打包工具把项目目录也收进来。

两端只保留 Electron 的简体中文、繁体中文和英文资源。Windows 通过完整 NSIS 安装程序分发，关闭差分打包以提高压缩率。接入差分更新时需重新评估此选项。

## Windows FIDO2 组件

构建机需要 Python 3（Windows 使用 `python`，macOS 使用 `python3`）。Windows x64 打包时，`scripts/pack-windows-fido.py` 按 `native/fido2/windows-x64.lock` 下载嵌入版 Python 和依赖，校验 SHA256 后缓存到 `native/fido2/out/downloads/`。缓存完整时可以离线组装。Windows 构建机还会使用包内解释器加载凭据脚本和 PC/SC 模块，检查原生依赖。

构建 Windows 包还需要 `native/fido2/service/go.mod` 指定的 Go 工具链。打包钩子先检查 app.asar，发现开发环境的 VMRack 测试地址或缺失 YubiKey 服务客户端时停止构建。通过后编译 x64 的 `termdesk-yubikey.exe`，同时将随包 Python 运行时、依赖和脚本的完整文件清单摘要写入服务。安装及服务启动时均校验。修改脚本后需要重新构建，不能只替换单个文件。服务的进程通信、输入校验、中断和运行时完整性测试可在该模块执行 `go test -race ./...`。

NSIS 注册自动启动的 `TermDeskYubiKey` 服务，运行账户为 LocalSystem。卸载及升级移除旧文件之前停止并注销服务。服务只接受本地控制台当前已解锁用户的请求，检查客户端和父进程所在路径，客户端核对服务控制管理器中的进程 ID。服务只运行随包的固定凭据脚本，不接收外部命令、环境变量或脚本路径。Windows 开发环境和 macOS 沿用直接运行凭据脚本的流程。

Windows 实机验收需检查首次安装、覆盖升级、重启和卸载。用普通用户启动应用，通过 `Get-Service TermDeskYubiKey` 查看服务，验证读取钥匙、两次独立的 SSH 登录及 SFTP 登录不再弹 UAC。等待触摸时分别测试锁屏、休眠、关闭窗口和取消。确认旧请求不会重放，已建立的连接可继续使用。

## 工作区安全组件

`native/security/` 提供 PIV 制卡、0x84 工作区解锁和 SQLCipher 读写辅助程序。使用 go.mod 指定的 Go 版本及 vendored 依赖。在该目录执行 `go test -mod=vendor ./...`。macOS ARM64 使用 `MACOSX_DEPLOYMENT_TARGET=12.0 go build -mod=vendor -trimpath -ldflags="-s -w -extldflags=-mmacosx-version-min=12.0" -o ../resources/darwin-arm64/termdesk-security .`。Windows x64 使用 `CGO_ENABLED=0 GOOS=windows GOARCH=amd64 go build -mod=vendor -trimpath -ldflags="-s -w" -o ../resources/win32-x64/termdesk-security.exe .`。

- macOS 使用 SQLCipher 4.19.0 和系统 CommonCrypto。官方 v4.19.0 源码归档 SHA256 为 `7075f96cbabe45b4ecfc2e6b1745a625f856f695b0827a5506ce9ed85b906aa0`。使用 `./configure --disable-load-extension`、`make sqlite3.c` 生成 amalgamation。编译动态库时启用 `SQLITE_HAS_CODEC`、`SQLCIPHER_CRYPTO_CC`、`SQLITE_TEMP_STORE=2`、`SQLITE_THREADSAFE=1`、`SQLITE_OMIT_LOAD_EXTENSION`、`SQLITE_EXTRA_INIT=sqlcipher_extra_init` 和 `SQLITE_EXTRA_SHUTDOWN=sqlcipher_extra_shutdown`，链接 Security、CoreFoundation，安装名称为 `@loader_path/libsqlcipher.0.dylib`。最低系统版本设为 12.0。
- Windows 使用 MSYS2 的 mingw-w64-x86_64-sqlcipher 4.19.0-2 与 openssl 4.1.0-1，原包 SHA256 分别为 `ac1eb8b9d30aa5b8c91c4748a4a0906b3fd51504f7abadb536abebe23581afd0`、`e4b35719e68c9d27ec0c36b6f38a16970dd875554401ef35e14c6d35ad2a9429`。实际运行库名见资源清单。
- 原生依赖和许可证按平台放入 `native/resources/`。组件更新后，先完成 Mac 原生签名，再将产物 SHA256 同步到 `src/main/security-resources.json`。发布时从 ZIP 和 NSIS 内嵌归档解出资源，与清单逐项比对。

## Windows 卸载与个人信息

Windows 数据库和终端外观设置保存在 %APPDATA%\TermDesk。运行临时文件放在 %TEMP%\TermDesk，主进程正常退出时清理。Code Cache、GPUCache、Network 等会话文件放在 %LOCALAPPDATA%\TermDesk，平时退出保留。正式卸载会清理发起卸载用户的临时目录和本地缓存目录。原位升级保留可复用缓存。

`build/windows-upgrade.nsh` 校验原安装标识和升级范围，检查桌面进程，保留旧预览版的迁移逻辑。安装程序与卸载程序共用 `build/termdesk-installer.nsh` 中的 DPI 清单，优先使用 Per-Monitor V2，旧系统回退到系统 DPI 感知。已有安装需用包含此清单的安装包覆盖安装，才能更新卸载程序。Windows 实机验收时检查 125%、150%、200% 缩放下的安装与卸载文字、按钮及清理选项，以及不同缩放比例的双屏切换。

`build/termdesk-installer.nsh` 通过 NSIS 的原生卸载组件页提供“清理个人信息”可选项，默认未勾选。保留时不修改用户数据目录，主密码配置、系统加密状态和凭据一起保留；勾选后删除该用户整个 `%APPDATA%/TermDesk`，包括主密码、`Local State`、凭据、主机/分组、服务器信任、系统识别记录、命令片段和界面设置，重新安装后从新库初始化。清理无法恢复原凭据，不改变 Windows 系统账号或其他用户的数据。

清理代码只在普通交互卸载中、应用卸载阶段完成后执行；取消或未勾选不清理，静默卸载和 `--updated` 升级保持数据。需要 UAC 提权时在发起卸载的原用户进程清理固定目录，不能回退到管理员账号目录。为避免模板旧参数绕过勾选和用户归属，`--delete-app-data` 参数被拒绝，需使用交互卸载选项。删除不完整会显示提示，不宣称已全部清理。

自 0.1.7 起安装包包含该卸载选项，安装新版后使用对应卸载器；Windows 原生运行验收尚未完成。

## 平台边界

- 未找到 `termdesk.db` 时进入首次设置，可创建空主机库和空分组或导入数据库备份。历史演示样本仅保存在 tests/fixtures/，不进入发布包。
- macOS 使用内嵌标题栏、交通灯留白、Cmd 提示与 Finder 文件承诺拖出；Windows 将原生窗口按钮合入 48px 应用顶栏，移除额外系统标题栏和默认菜单，使用 Ctrl 提示，保留文件对话框、资源管理器拖入、应用内两栏传输和默认应用打开。原生按钮位置、缩放、全屏和锁屏拖动须在 Windows 真机检查；窗口配置变更需重新构建 Windows 包后生效。选择指定打开应用目前仅 macOS 可见。
- 本机路径按当前系统处理，远程路径始终使用 POSIX。Windows 下载拒绝保留名、非法字符、尾部空格/点及同一目录的大小写冲突；详情见 [文件管理](FILES.md)。
- 默认 userData：Mac 为 `~/Library/Application Support/TermDesk`，Windows 为 `%APPDATA%/TermDesk`。跨设备恢复可导出并导入加密数据库，用备份原主密码或配对钥匙验证。发布包不含用户工作区。

## 免校验打包约定

日常开发、修复和文档更新完成后，默认只做相关验证，不自动打包。仅在用户明确要求本次打包时执行以下步骤。

在 OpsDesk 的 Apple Silicon Mac 上，从 `termdesk/` 执行 `npm run package:local`。它并行生成 `release/mac/<版本>-local-<时间戳>/mac-arm64/TermDesk.app` 和 `release/win/<版本>-local-<时间戳>/TermDesk-<版本>-windows-x64-setup.exe`。本地 Windows 包不压缩，体积较大。正式发布继续使用原有脚本。

缓存位于 `../.codex/termdesk/build/`。本地脚本复用已解压的 Electron、打包工具、Go 编译缓存和原生依赖。保留 `out/` 和原生模块输出可跳过未变化的编译步骤。Windows 交叉编译仍需预置工具链或指定 `TERMDESK_RDP_TOOLCHAIN`。首次构建和依赖升级可能需要下载文件。

用户明确要求仅重新打包、不校验时，直接执行生产构建与平台封装，跳过测试、typecheck、验包、成品哈希和应用启动；不要调用内含 typecheck 的 `npm run build`、`package:mac`、`package:win` 或 `package:all`。用户已明确交付时不启动 Mac 程序重复研发验证。

要求“版本 +1”时先执行：

```bash
npm version patch --no-git-tag-version --ignore-scripts
```

已有同架构 Finder 模块且无需更新时，执行：

```bash
./node_modules/.bin/electron-vite build
./node_modules/.bin/electron-builder --config config/electron-builder.json --mac --publish never
./node_modules/.bin/electron-builder --config config/electron-builder.json --win --x64 --publish never
```

Finder 源码/目标架构变化时仍须完成必要的原生模块构建，不能携带错误架构旧模块。封装命令成功退出且两平台新包均存在后，再清理已知旧包及中间产物；未知文件不盲删。同步 package/lock 版本、使用说明及文档中的当前产物路径，不自动提交、打标签或替换已安装 App。

离线重打包可在两条 electron-builder 命令中追加 `--config.electronDist=/path/to/electron-cache`，目录内需有与 lockfile 对应、按标准名称保存的 Electron ZIP（例如 `electron-v43.8.10-darwin-arm64.zip` / `electron-v43.8.10-win32-x64.zip`）。该参数直接复用本机运行时归档；Windows 仍需已有 NSIS 工具缓存，不因 Electron ZIP 存在就保证全流程离线。

## 单独安排的发布验收

以下为用户另行要求验收时可选用的能力，不是日常修改或免校验打包的必跑流程，也不因 handoff 自动执行。按明确授权选择类型检查、定向测试与生产构建；检查 App/EXE 的目标架构、asar 中的 main/preload/renderer、两份终端字体与许可证，确认 Windows 包没有 Mac 原生模块。Mac App 在独立 userData 下启动检查，避免读写现用配置。

`scripts/check-packaged-ssh.cjs` 用产物自身的 Electron Node runtime 和指定 `app.asar` 验证密码、私钥、加密私钥与错误密码拒绝、中文回显及 PTY 尺寸变化；仅用临时生成的密钥和内存流，禁止真实网络。Mac 示例：

```bash
(
  set -e
  stage=$(mktemp -d)
  trap 'rm -rf "$stage"' EXIT
  version=$(node -p "require('./package.json').version")
  ditto -x -k "release/mac/TermDesk-${version}-mac-arm64.zip" "$stage"
  ELECTRON_RUN_AS_NODE=1 "$stage/TermDesk.app/Contents/MacOS/TermDesk" scripts/check-packaged-ssh.cjs "$stage/TermDesk.app/Contents/Resources/app.asar"
)
```

同一 Mac runtime 可加载 Windows asar 检查 JS 载荷，但这不代表 Windows EXE、DPAPI 或原生对话框已在 Windows 上运行通过。

交叉打包不能替代 Windows 真机验收。Windows 发布后需在 Windows 10/11 x64 验收安装/升级、主密码设置与重启解锁、SSH 密码/私钥、SFTP 盘符/中文路径/大小写冲突/覆盖、剪贴板/Ctrl 快捷键以及卸载保留数据。Mac 则需验证同架构 App 的启动、解锁与 Finder 拖出。


## RDP 原生资源

0.2.18 的公钥预览功能需要 Mac 和 Windows 两个测试包并重新建立 RDP 连接。Mac 构建机会检查智能卡补丁和构建参数。已有旧版 FreeRDP 编译目录时首次打包会重编依赖，后续运行 `build-helper.sh` 重新编译当前助手。CI 可使用按全部 Mac 原生源码计算缓存键的完整产物。打包前会检查助手是否包含公钥和智能卡通道。

两个平台将共用 CJS 运行时放入 app.asar，将原生后端放入 `resources/rdp/`。Mac 包携带 helper、动态库、剪贴板桥和许可证。Windows 包依赖系统已安装的 RDP 控件，不复制系统 DLL。

从 0.2.17 起，测试包也用 `npm run package:win`。它从当前工作区重新构建主进程、预加载和界面，包含已保存且未提交的修改。`scripts/prepare-desktop-package.cjs` 在每次打 Windows 包时重新编译 RDP 助手和文件插件，Windows 使用 `build.ps1`，Mac 使用[交叉工具链](../prototypes/rdp/native/windows/README.md#mac-交叉编译)。编译失败会中止打包。打包后核对原生程序、前端构建文件和 RDP 运行时内容。交叉编译后仍需在 Windows 上验收实际连接。

Mac RDP 发布组件以 macOS 12 为目标构建；FreeRDP 及私有 OpenSSL 的 Mach-O 最低版本均不高于 12.0，禁用范围外的 AAD/JSON，避免 Homebrew 动态库提高系统下限。打包门禁同时校验 ARM64/Mach-O、最低系统版本、许可证与 Windows x64 PE。Mac 旧系统实际运行仍需实际使用确认。


## Windows 0.1.8 RDP 显示修复

当前 Windows 安装包为 `release/win/TermDesk-0.1.8-windows-x64-setup.exe`；Mac 保持 0.1.7。Windows 初次连接按首个实际物理视口确定桌面分辨率，不再依赖连接表单的 1024×768 回退；AxHost 显式填充容器。重新编译 helper 后完成 85 项 RDP 回归、显示尺寸纯计算、类型/构建、安装包完整性及包内原生哈希检查。关闭旧标签后重新连接生效，Windows 原生视觉效果仍需用户复验。


## 当前 Windows 真机测试包 0.1.10

Windows 最新为 `release/win/TermDesk-0.1.10-windows-x64-setup.exe`，Mac 保持 0.1.7。包含已复查的 RDP 真实视口尺寸、动态分辨率请求/本地缩放回退、切标签和锁定恢复、输入捕获撤销、原生焦点及子窗口层级修复。最新 helper 重新交叉编译，类型/生产构建、NSIS 封装、归档完整性、包内文件哈希及 SHA256 复验通过。不自动安装；Windows 真机效果由用户复验。

## Windows 0.1.11

2026-11-18 按用户要求从 0.1.10 升至 0.1.11，Windows x64 NSIS 安装包生成完成，包含 SSH 切换焦点补强和凭据内容/名称去重。类型检查、生产构建及封装通过，包内版本和 RDP helper 哈希匹配，安装包 SHA256 已生成并复验。未执行 Windows 原生运行验收，未签名，未自动安装。发布目录仅保留最新安装包、使用说明和 SHA256。Mac 不变。

### 0.1.11 Windows 实机验证（2026-11-19）

Windows x64（10.0.17763.3650）上校验安装包 SHA256 后完成所有用户安装。实际操作通过分组创建、右键改名、空组确认删除、主机保存、SSH 回环服务登录和终端输入、SFTP 双向文件复制、主题切换和手动锁定。包内 SSH 运行时的密码、私钥、加密私钥及错误密码四项用例通过。

默认卸载后重装，错误主密码被拒绝，原主密码能解锁，已保存的分组、主机及密码条目可见。两次默认卸载前后，workspace、security、credentials 和 known-hosts 四个数据文件各自的 SHA256 相同。最终卸载后安装目录已移除。

Windows 原生显示尺寸和剪贴板文件组件用例通过。剪贴板用例显式使用 ComTypes.STATSTG 以兼容系统 .NET Framework 编译器。Windows 客户端连接第二台 RDP 主机、跨会话剪贴板、文件拖放和动态分辨率仍待双机实测。

## 0.1.12 团队内部 Mac 发行

Apple Silicon 发行包采用 ad-hoc 签名，解压后用 `codesign --verify --deep --strict TermDesk.app` 验证完整性。未使用 Developer ID 或 Apple 公证。Mac 端 FreeRDP 的网络质量检测在纯 TCP 下也保持启用，使客户端能够响应 Windows 的持续 RTT 请求。UDP 仍由传输选项控制。

- 在隔离配置的正式应用中连接已验证指纹的 Linux，完成密码库登录、终端输入、SFTP 创建目录、上传、Unicode 重命名、下载及删除。下载的 1 MiB + 19 字节文件与原件一致。
- 安装版独立配置完成分组创建、右键显示菜单、改名、取消删除与确认删除；右键本身不会打开删除确认。
- 从安装后的 Mac 客户端连接 Windows Server，验证桌面、鼠标焦点、键盘、双向文本剪贴板及资源管理器双向文件复制，核对回传内容。
- 381 项应用测试、95 项 RDP 回归通过。RDP/SSH 桌面集成测试覆盖窗口尺寸、锁定与恢复、保存的连接重连及 SSH 标签切换。
- Windows x64 同版本 NSIS 包已生成；Windows 上的安装、默认卸载及重装保留数据实测版本为 0.1.11。Windows 作为客户端连接另一台 RDP 主机尚未双机实测。

## 0.1.13 团队内部 Mac 发行

本次团队内部 Mac 分发验收覆盖现有 SSH、SFTP 和 RDP。SSH 跳板机和端口转发保留为后续候选。

本版增加 Mac RDP 动态分辨率。在独立打包应用中使用支持 Display Control 的回环服务器，三次改变窗口大小，分别核对 1070×692、1190×772、980×662 的服务端布局与客户端画布。另通过协议层新帧尺寸、剪贴板、拒绝证书和错误密码回归。Linux 真机通过 SFTP 主机选择、目录路径编辑、过滤、双击进入及前进后退。2026-11-20 Windows 测试机恢复 RDP 协商，验证已信任的证书后，同一连接实际返回 1326×848、1088×704、1390×858 的桌面帧。

同一候选包还通过 Linux 真机命令片段新建、筛选、悬停填入、显式回车执行，以及第二个 SSH 会话的水平分屏与单终端恢复；终端搜索输入框可接受查询。候选版 381 项应用测试、95 项 RDP 回归通过。Mac 包 SHA256 为 `5f0753f6bed11ad0ad85744b5b9206bf7988984cef5672d32060f8062263b1da`。


Windows x64 同版 NSIS 安装包已生成，SHA256 为 `5a10c174efb5584bad4e2d3fe7b064d0c9ce6be4ba851ed5a283e018a1bceb55`。从安装包提取内嵌归档验证完整性，包内 app.asar 和原生 RDP helper 与构建产物一致。用 Mac Electron 加载 Windows 包内纯 JS SSH 实现，密码、私钥、加密私钥及错误密码场景通过。Windows 操作系统级安装卸载验收仍对应 0.1.11。

Linux 同机的两个独立 SFTP 会话完成含中文文件名的整目录复制，下载后逐字节比对一致。另验证取消上传后，目标目录没有最终文件或部分传输文件。

0.1.13 的 Linux 权限复测逐次批准测试文件的 0640 和 0600 更改，同时断言调用成功，并重新读取远端权限位确认两次结果。较早的 0.1.12 测试没有断言 chmod 的结果。

Linux 真机通过 stty 读取远端 PTY，调整窗口后从 42 行 114 列变为 31 行 77 列。Ctrl+C 能中断当前前台命令；退出远程 Shell 后在终端按 Enter 可重连，再次执行命令成功。

已从归档替换 /Applications/TermDesk.app，确认版本 0.1.13、深度签名完整性和包内 helper 一致。安装版使用独立配置连接 Windows，画布从首次协商的 1024×768 更新至实际视口 1420×862；在远端资源管理器实测鼠标选中、键盘输入和双向文本剪贴板。测试文件粘贴到 Windows 后，再从远端复制回 Mac，核对得到新的本机文件且内容逐字节一致，随后清理远端测试文件。

## 0.1.15 主密码独立加密

Mac ARM64 与 Windows x64 共用新的本地加密格式。日常启动、解锁、读写凭据及命令片段不调用 Electron safeStorage。旧版只在用户选择“迁移并进入”后使用原系统保护读取旧密文，验证原主密码后切换格式。Mac 关闭最后一个窗口也会锁定。格式、重试与备份规则见 [主密码与自动锁定](SECURITY.md)。

## 0.1.16 主密码解锁

移除 Mac 和 Windows 的系统密钥迁移入口。新版工作区继续使用原主密码；遇到尚未转换的旧密文时保留原文件并显示版本兼容提示。

## 0.1.17 连接标签排序

Mac ARM64 和 Windows x64 版支持在同一窗口拖动 SSH、RDP 标签名称排序。聚焦标签后也可使用 Alt+Shift+左右方向键移动。

## 0.1.18 顶栏标签拖动预览

按住 SSH 或 RDP 标签主体左右拖动时，整枚标签跟随指针，相邻标签让出插入位置。栏内松手确定顺序，栏外松手取消。拖动后台标签时保留当前会话。

## Windows 0.1.19 旧工作区迁移

Windows 锁屏支持输入原主密码并点击“迁移并解锁”，迁移旧系统密钥保护的工作区。日常解锁使用原主密码。迁移前提与中断恢复见[已有工作区迁移说明](SECURITY.md#已有工作区)。
