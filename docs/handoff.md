# TermDesk 当前交接

更新于 2026-12-19。**当前版本为 0.2.21，Windows 安装升级和实体钥匙联测待验收。** 自 0.2.16 起，Mac 和 Windows 均使用根目录的 Electron + Node.js 实现，Wails 留作历史对照。

## 当前代码与安装包

| 项目 | 交接状态 |
| --- | --- |
| Windows x64 | `release/win/0.2.21/TermDesk-0.2.21-windows-x64-setup.exe`，未签名。 |
| Mac ARM64 | `release/mac/0.2.21/mac-arm64/TermDesk.app`，已校验临时签名，未公证。 |
| 构建与发布 | 本地打包，GitHub 仅推送源码，不推送版本标签或安装包，不发布 Release。 |

升级前备份工作区并退出旧客户端。Windows 使用安装程序更新服务和运行时。两端升级后重新连接 RDP，再建立新的 SSH 或 SFTP 会话。写入含凭据摘要的记录后，原版 0.2.20 无法读取该工作区的硬件凭据。

## 0.2.21 改动与验收

- **Windows 凭据管理**　远程读取经确认后自动保存 SSH 公钥、名称、用户名和凭据 ID 摘要。再次读取保留主机关联和已选登录方式。同一把钥匙在本机和 RDP 中分别保存，卡片标明来源。原先绑定本机凭据的主机不会自动切换。
- **登录授权**　同一账号可绑定多把远程钥匙。客户端匹配已插入的钥匙，SSH 服务端确认对应公钥后才签名。Windows 异步等待授权，取消时撤回对应请求。测试时先等待 10 秒再确认，在 90 秒内完成 PIN 和触摸。分别验证 SSH、SFTP、取消重试及锁屏。
- **运维账号与提权**　创建前用目标机的 ssh-keygen 检查公钥。对已配置 TermDesk PAM 的普通账号，通过「客户端授权」登录后分别执行 `su`、`su root` 和 `sudo -i`，每次独立确认。取消时保留普通账号权限。共享智能卡和 SFTP 不参与提权。代理转发不可用时应有提示。
- **输入和粘贴**　Mac 提交 PIN 时释放密码框焦点，结束后只恢复原桌面的输入。英文按键直接转发，中文在选词后发送。Windows 终端处理 Ctrl+V 和 Ctrl+Shift+V。连续新开多个 SSH 标签完成授权，不切换本地应用，检查字母、数字、中文、回车及粘贴有无遗漏或重复。
- **打包与密钥生成**　Windows 打包前核对 RDP 组件和 YubiKey 脚本，随后绑定运行时摘要。修复 ssh2 生成 Ed25519 密钥时可能丢失公钥首字节的问题。安装和升级仍需在 Windows 实机验证服务启动、普通用户登录及旧工作区读取。

本次在 Mac 上完成生产构建、相关测试、Windows 服务交叉编译与静态检查。解开 Windows 安装程序后，409 个应用文件与打包目录一致，已核对 x64 组件和 YubiKey 服务内置的运行时摘要。用 Mac Electron 分别加载两端包内的 ssh2，密码、密钥、加密密钥和错误密码四种内存握手场景均通过。Windows 安装、覆盖升级、服务启动和实体 YubiKey 联测仍需实机验证。

详见[凭据说明](CREDENTIALS.md)、[构建文档](RELEASE.md)和[桌面 CI](../.github/workflows/desktop-build.yml)。

## 0.2.20 历史验证记录

**两端都应使用修复包。** 首包和修复包的版本号相同。首包在 Electron 主进程加载时报告 `Named export 'utils' not found`。[远程登录模块](../src/main/rdpLogin.ts)已改用默认导入的 `ssh2.utils.parseKey`。[打包检查](../scripts/verify-desktop-package.cjs)现在会拦截不受支持的命名导出，已验证旧包会被拒绝，两端新包的主进程一致。此检查不代表应用已通过实机启动验证。

1. **重新连接 RDP。** 两端更新后新建连接以协商签名通道。在远程 Windows 的「密钥管理」点击「读取钥匙」。检查凭据是否自动保存、默认使用「客户端授权」。在「密钥详情」切换到「共享智能卡」并保存，复查主机关联、再次读取和锁屏解锁后的登录方式。目标服务器需要已授权该公钥。
2. **优先验收客户端授权。** 保持智能卡共享关闭，分别新建 SSH 和 SFTP 连接。Mac 应显示来源、账号和服务器指纹，核对后在 Mac 输入 PIN 并触摸。已知指纹改变时拒绝签名。复测取消、切换标签和锁屏后迟到的触摸无效。
3. **单独验收智能卡触摸。** 仅在可信 Windows 上开启「共享智能卡」，选用兼容 FIDO over CCID 的 YubiKey 5.8。Mac 需另行确认向 Windows 提供凭据 ID，远端可保留该 ID。若设备、凭据或服务器要求用户验证，改用客户端授权，Windows 不收集 PIN。完成后关闭共享。详见[两种登录方式](CREDENTIALS.md#从远程-windows-使用-mac-上的-yubikey-登录-ssh-和-sftp)。
4. **复验焦点与输入。** 0.2.19 上已复现切回 Mac 窗口时误报传输失败。修复后自动同步异常只进「诊断」，主动操作失败仍提示。实测切换应用、中文输入法切换、嵌套桌面缩放及双向复制。

已通过类型检查、生产构建、模拟 SSH 和 SFTP 握手、加密工作区绑定、界面模拟和 Mac FreeRDP 回环测试。回环测试覆盖文件、公钥和登录三个通道。真实 Windows 与实体钥匙的端到端结果待确认。

本地测试包默认直接交付 Mac 的 `.app` 和 Windows 的安装 `.exe`，不额外生成 ZIP 或独立校验文件。Mac 如只需要应用，生产构建后使用 `node_modules/.bin/electron-builder --mac dir --arm64 --publish never`。用户自行安装和测试，除非另行要求，不启动应用或覆盖已安装版本。

## 0.2.18 双端测试

- 后续用户截图确认 0.2.17 在另一目标上成功显示嵌套桌面，内层文字和图标偏小。0.2.18 同步 Windows 初始与动态桌面的 DPI 请求，真实高分屏效果待复验。
- Mac 上的钥匙由 Mac 读取。Windows 远程会话使用独立的 TDPUB 通道临时预览 SSH 公钥，保留本机服务的控制台限制。[操作流程与范围](CREDENTIALS.md#在远程-windows-查看-mac-上的-yubikey-ssh-公钥)。Mac 回环通道及模拟数据测试通过，真实 Windows 接收和实体钥匙联测待验收。

## 0.2.17 Windows 测试包

- Windows Server 2019 上第 10 版 RDP 控件已注册，实际创建返回 `0x80040111`。第 9 和 8 版均可在本机创建。新版按 10 → 9 → 8 尝试，仅在控件类不可用或未注册时切换。
- 已在上述 Windows 上覆盖安装 0.2.17，解锁后原主机条目保留。嵌套 RDP 诊断确认自动选中 `MsRdpClient9`。连接目标时报 `rdp-disconnected-516`，同机系统远程桌面连接同一地址和端口也失败。尚未验证登录或桌面交互。
- `npm run package:win` 从工作区构建并自动重编原生 RDP 助手和文件插件。控件选择测试和 134 项相关测试通过。已解开安装包核对程序、RDP 运行时和前端资源。

## 0.2.16 验证

- 生产构建和类型检查通过。12 个文件 245 项定向测试通过，另有 14 项跳转和账号测试通过，其中 OpenSSH、SFTP 和账号变更使用一次性断网 Rocky 容器。浏览器模拟验证 A → B → C → B → A、PIN、取消及失败。
- 使用 0.2.15 Mac 包中的安全助手和临时工作区，通过两项 Electron 与 Wails 互通测试，覆盖主机、凭据和命令片段。未打开个人数据库。
- 使用 Mac 包内 Electron 分别加载两平台 app.asar，通过密码、私钥、加密私钥和错误密码拒绝四种内存 SSH 场景。Windows 真机覆盖安装、实体 YubiKey、RDP 和现场服务器仍待验证。

## SSH 和 YubiKey 待复验

- **运维账号**　[账号创建](../src/main/linuxAccount.ts)在公钥检查前调用 [AllowUsers 检查](../src/main/ssh-allow-users.sh)，与 root 策略共用[配置校验和回滚](../src/main/ssh-config-update.sh)。未启用时不创建全局白名单，已有限制按[账号说明](CREDENTIALS.md#权限与默认值)处理。失败停在白名单步骤，原会话可重试。Rocky 9.9 临时容器已通过自动补齐、双模拟 YubiKey 公钥检查、普通密钥实际登录和模拟重载失败回滚。尚未在用户服务器或 Windows 实体钥匙上验收新代码。
- **直接登录**　另一张截图已通过指纹校验，显示「等待插入 YubiKey」后失败。核对新包是否出现 PIN 或触摸提示，以及最后显示的是公钥未确认、已签名但登录未通过、还需要额外认证，还是连接中断。保留原有主机指纹校验和硬件确认流程。[登录诊断](../src/main/sshLogin.ts) · [连接页](../src/renderer/src/components/ConnectionSetup.vue)
- **排查边界**　收到反馈后先对照项目调试日志和实际版本，记录脱敏后的错误文案和阶段。此前本地日志未覆盖用户的 Windows 现场。未连接截图中的主机。不要记录 PIN、密钥、密码、终端正文或原始 IPC 内容。

## 0.2.15 系列历史验证记录

- 93 项 Vitest 测试、前端类型检查、Go 静态检查和 12 组 Go 竞态测试通过。Mac 本机回环 SSH、SFTP 及模拟双 YubiKey 覆盖签名前后失败、PIN、触摸和重试。Windows x64 测试程序已交叉编译，并检查了 Windows 网络错误码映射。
- 0.2.15.1 已按用户要求做本地打包。Windows 真机覆盖安装、原数据库读取、实体 YubiKey 以及用户服务器上的登录结果仍待反馈。未重新构建 Mac 安装包。
- 交接时使用本地已有的 Wails 内嵌资源复跑 9 组 Go 定向测试，覆盖账号步骤、错误提示、登录阶段、内存 SSH 和文件诊断，全部通过。链接器提示 macOS 目标版本不一致和重复链接 `-lobjc`，未在旧版 macOS 验收。
- Mac 和 Windows 的 0.2.15 共四份归档与各自的 `SHA256SUMS.txt` 一致。单独计算的 Windows 0.2.15.1 安装包 SHA-256 为 `1564c2bd1610286259d83ba50c0fc9f39c8faacf0f7b6ec526a63034d09821f6`，可用于核对现场拿到的文件。

---

## 多级 SSH 跳转

[使用说明](OPERATIONS.md#多级-ssh-跳转) · [会话切换](../src/renderer/src/components/SshWorkspace.vue) · [Electron 转发](../src/main/sshJump.ts)。只有受管跳转会切换面板，原生嵌套 SSH 保留前台保护。账号验证及防火墙复核沿用同一路径。已纳入 0.2.16。

在本地隔离 Rocky Linux 环境验证过三级 OpenSSH、SFTP、性能采样和逐级退出。Wails 回环测试用相同逻辑地址区分 B、C，并用模拟设备验证签名。浏览器测试使用模拟桥接。Windows 实机、实体 YubiKey 和现场转发策略待验收。

## SSH 机器性能

- **入口**　登录或重连后默认展开「机器性能」。波形图标在盾牌和扳手之间。当前布局以 [ConnectionView.vue](../src/renderer/src/components/ConnectionView.vue) 和[运维说明](OPERATIONS.md) 为准，早期预览图中的工具顺序已经变化。
- **采集**　远端 Linux 需要 Python 3 和 procfs。[性能面板](../src/renderer/src/components/operations/MachinePerformance.vue) 约每 2 秒只读采样一次，保留最近 60 秒的 CPU、内存和所选网卡收发趋势。CPU 和网速从第二次采样开始显示。暂停、收起侧栏、切走工具、隐藏会话或锁定后停止轮询。[采集脚本](../src/main/linux-metrics.py) · [速率计算](../src/shared/machinePerformance.ts)
- **磁盘**　挂载点容量、inode 使用率和目录扫描已整合到「磁盘使用率」。复验时进入子目录，等两次刷新，确认路径和选中项保留，目录不会自动重扫。再检查从右键菜单跳转到 SFTP。[磁盘组件](../src/renderer/src/components/operations/Disk.vue)
- **验证范围**　本次交接复跑了 [3 项采样计算测试](../tests/performance.test.ts) 和 [3 项 Linux 采集测试](../tests/test_linux_metrics.py)，均通过。此前以无特权用户在 Debian、Ubuntu、Rocky 和 CentOS 容器验证过采集；[侧栏测试](../tests/integration/performance-toolbar.mjs) 使用模拟 SSH 数据。新增的 AlmaLinux 9 尚未在本会话验证，可按[实验环境说明](SSH_LAB.md) 在现有容器补测。
- **终端输入与监控**　旧版在采样前检查前台进程，检查期间的按键会触发「终端正在使用或会话已变化」。现有 [SSH 会话逻辑](../src/main/ssh.ts) 让只读性能采样使用独立执行通道，忽略输入变化，仍检查连接、终端通道和嵌套 SSH。Wails 通过 [session-build.mjs](../prototypes/wails/session-build.mjs) 复用该逻辑。排查时按窗口和同一请求编号对照日志中的 `ssh:operation` 与 `performance`。
- **待实机复验**　SSH 登录后保持「机器性能」可见，连续输入、停在半条命令上、再按回车，观察多个约 2 秒的采样周期。曲线应持续更新，输入应完整保留。进入未接管的原生嵌套 SSH 后应暂停，退出后可恢复。交接时重跑 `npm test -- tests/ssh.test.ts tests/performance.test.ts`，共 43 项通过，覆盖模拟输入、断线和嵌套 SSH。
- **侧栏**　「磁盘使用率」内可扫描目录，双击只更新目录区域，「在 SFTP 中打开」与扫描操作同栏。扳手页保留「常用功能」和「常用软件」，软件状态进入详情后查看。「Linux 参数优化」默认两项设置、三项只读指标，逐项展开，修改需确认。此前已用[模拟页面](../tests/integration/software-shortcuts.mjs)验证交互，未向真实主机写入参数。参见[运维说明](OPERATIONS.md)。

## Windows RDP 剪贴板待验收

用户此前确认 Windows YubiKey 读取修复有效。RDP 双向复制、拖入文件和 SFTP「准备 Windows 插件」仍需单独验收。同一主机使用 mstsc 时文本和文件复制均正常。真机复验时分别在本机复制文本和文件，切回 TermDesk 后直接按第一次 Ctrl+V，再测反向复制和插件发送。向远程桌面拖入文件应被拒绝，剪贴板内容应保持不变。打开第二个会话并锁屏，检查剪贴板隔离与锁屏保护。

[Windows 文件互通](RDP_INTERACTION.md)保留文字和文件双向 Ctrl+C / Ctrl+V，SFTP 拖放独立保留。Windows 作为 RDP 客户端时，[原生控件](../prototypes/rdp/native/windows/RdpHost.cs) 的 `RedirectSmartCards` 仍为 `false`。Mac 作为客户端时已支持[智能卡共享](RDP.md#智能卡共享)，适用于第一层 Windows 会话。

---

## 2026-12-16 运维工具交接

以下功能已随 `e25c3f7` 进入当前 `main`。后续从 [Electron SSH 会话](../src/main/ssh.ts) 和 [运维操作](../src/main/operations.ts) 跟进。

| 入口 | 接手时保留的行为 |
| --- | --- |
| [一键初始化与账号管理](CREDENTIALS.md#一键初始化仅执行一次) | 已初始化的主机禁止再次初始化。保留当前会话处理待完成步骤，后续变更走同级的运维账号管理、SSH 端口、root 登录策略或 root 密码入口。sudo 和 su 授权跟随目标账号。 |
| [Supervisor 与 Docker](OPERATIONS.md) | 区分服务整体和单个进程或容器的启停。Supervisor 支持全局模板、配置文件编辑和手动重载。Docker 直接管理容器。独立 SSH 通道跟随日志，需借用提权终端时等空闲再读，不能打断用户输入。 |
| [Nginx 站点](OPERATIONS.md#nginx-站点) | HTTP、HTTP 转 HTTPS、HTTPS、双协议分别支持静态网站与反向代理，八套模板按组合跨主机保存。编辑已有站点核对文件版本。写入时用 `nginx -T` 校验，错误或新增域名冲突会回滚。手动重载才应用变更。 |
| [MySQL、PostgreSQL、Redis](OPERATIONS.md#数据库容器) | 单机 Compose 默认绑定服务器回环地址。支持健康检查、运行指标、日志、启停和重启。数据库页对外部容器只读。移除托管容器保留数据和凭据，重新部署已有数据要用原镜像版本。 |

**此前验证**　100 项 Vitest、40 项 Python 定向测试、类型检查和[模拟会话界面测试](../tests/integration/software-shortcuts.mjs)通过。隔离容器中验证了八套 Nginx 配置的语法、HTTP 和 HTTPS 响应、301 跳转保留路径和查询参数，以及错误配置回滚。MySQL 8.4、PostgreSQL 17、Redis 8 实测启动、健康检查、目录复用和指标读取。未在生产服务器部署，未验证高可用或备份恢复。

**下一轮运维验收**　用当前 Electron 客户端连接可恢复的测试机，分别验证直接 root 登录和普通用户提权后的站点写入与重载、数据库启停和终端输入期间的日志跟随。可按[五台 SSH 实验环境说明](SSH_LAB.md)先检查现有容器。重建会清空实验机上的变更，仅在用户要求重建时执行。

## 2026-12-09 及更早的历史记录

下文保留此前各页面的验收说明和历史待办。版本和提交状态以上文为准。

## 主机库、SSH 与 SFTP

| 操作 | 预期结果 |
| --- | --- |
| 正常启动并解锁 | 进入主机库，选中「未分组」。所有有子分组的节点默认收起，展开父节点后，其下的子节点仍保持收起。 |
| 从密钥管理、防火墙模板或 VMRack 切到 SSH 或 SFTP，再点顶部「主机库」 | 一次返回离开前的页面。SSH → SFTP → 主机库也一样。密钥搜索条件与 VMRack 当前账号、资源页及服务器筛选条件保留。 |
| 想回主机列表或更换 VMRack 账号 | 点左侧「主机」回到主机列表。点控制台内的「返回账号列表」更换账号。 |

返回位置只保存在当前窗口内。维护入口是 [App.vue](../src/renderer/src/App.vue) 中的 `libraryPage` 和 `returnToLibrary()`。锁定工作区会卸载已保留的管理页面。密钥管理离开时清除密码、口令和私钥输入草稿。[密钥管理](../src/renderer/src/components/VaultManager.vue)

## VMRack 控制台与购买

- 顶栏在账号编号旁显示平台返回的邮箱，保留平台脱敏。长邮箱在窄窗口省略，悬停可看完整返回值。[控制台](../src/renderer/src/components/VmrackConsole.vue)
- 云服务器和裸金属共用公网线路卡片。名称和说明各占一行，文字截断时在当前配置弹窗内浮出全文。裸金属硬件表显示 CPU、内存、存储和规格自带的基础 IPv4 数量。带宽支持拖动和输入。[网络与硬件配置](../src/renderer/src/components/VmrackVpsConfig.vue)
- 系统镜像在卡片内显示选中版本，默认窗口每行三个。获取报价后保留左侧配置页，右侧在费用上方显示购买时长。裸金属点「核对并下单」会先打开最终确认窗，取消不会下单。[购买面板](../src/renderer/src/components/VmrackPurchasePanel.vue) · [裸金属确认窗](../src/main/vmrackMetalConfirm.ts)

本轮已通过 `npm run build`。[主机库浏览器测试](../tests/integration/host-create.mjs) 覆盖重载后的默认分组和嵌套折叠。[Electron 集成测试](../tests/integration/vmrack-electron.mjs) 使用模拟账号，覆盖三个管理页面分别经 SSH、SFTP 和 SSH → SFTP 返回，检查密钥搜索、云硬盘资源页和请求次数，也检查线路提示能在弹窗前被鼠标命中。没有使用真实账号下单或扣费。上述改动仍在工作区，本轮未提交或制作新安装包。

## 历史代码与测试包（0.2.3）

- 本地 `main` 与本地记录的 `origin/main` 均指向 `2ffed0c`（版本 0.2.2）。此前推送的 `cce7de5` 已包含「新增 Linux SSH」「新增 Windows RDP」「新增串口」三个独立弹窗。新建 Linux SSH 默认使用密码，编辑已有主机保留原认证方式。
- 防火墙自动读取的修改和两个回归测试仍在工作区，尚未提交或推送。工作区还包含 VMRack、工作区数据库测试及升至 0.2.3 的变更。单独提交防火墙修复时核对差异，保留这些并行改动。
- [Windows x64 安装包 0.2.3](../release/win/test-0.2.3/TermDesk-0.2.3-windows-x64-setup.exe) 在本地构建，未签名、未发布、未打 Git 标签。已核对安装包内的应用版本，交接时复核 SHA-256 为 `0810f8e281fc650251e78c6da3cc1a37710db5a16811ee25214bf703cff65087`。版本号改动尚未提交，打包后工作区仍有并行开发，不能用此包验收之后的改动。先前的 0.2.1 测试包早于主机弹窗拆分和防火墙修复。

## VMRack USDT 充值弹窗

- 入口在「VMRack 控制台 → 交易 → USDT 充值」。主页选择整数美元金额和网络，点击「获取收款信息」只打开转账须知。此时可返回修改，点击「已知晓，获取收款信息」才向平台请求充值单。[充值页面](../src/renderer/src/components/VmrackRecharge.vue) · [双步骤弹窗](../src/renderer/src/components/VmrackRechargeDialog.vue)
- 收款页展示平台返回的实际 USDT 金额、网络、完整地址、订单号和有效期。平台可能返回已有订单，其网络与本次所选网络可能不同。二维码由 `uqr` 在本地编码订单地址，复制金额保留平台返回的小数位。[充值接口与返回值校验](../src/main/vmrackRecharge.ts)
- 关闭弹窗不会取消订单。在当前账号的充值页面仍保留该订单时，点「查看收款信息」会直接重开，不会再次请求。过期后隐藏地址、二维码及复制按钮。跨应用重启恢复弹窗不在这次验证范围内。
- **验证记录（2026-12-09）**　实现时 `npm run build` 通过，Vitest 55 个文件共 657 项通过。[接口测试](../tests/vmrack-recharge.test.ts)及 [Electron 模拟流程](../tests/integration/vmrack-electron.mjs)覆盖确认前不下单、选择 TRON 后收到已有 Ethereum 订单、二维码与订单地址一致、复制、重看及过期。复验时先构建，再运行 `node tests/integration/vmrack-electron.mjs`。若项目环境没有 Playwright，可用 `TERMDESK_PLAYWRIGHT_MODULE` 指向已安装的 Playwright 模块入口。
- **交付边界**　充值弹窗仍在工作区，尚未发布。未使用真实资金验证钱包扫码、链上转账或平台到账。下次提交时一并核对页面、弹窗、共享 Dialog、充值接口、测试和 `uqr` 锁文件，保留其他并行改动。

## VMRack 库存、订单与接口提示

- **账号与导航**　进入控制台时读取一次用户信息，成功后更新加密的本地记录。查看资源转移 Token 只从本地解密。各资源页右上角打开对应的购买弹窗，导航底部保留「订单列表」和「USDT 充值」。充值页展示当前账号、余额和更新时间，TermDesk 只获取收款信息，不发起链上转账。
- **购买与订单**　先询价并展示配置和金额，修改配置会使报价失效。用户确认后，主进程再次询价，价格变化则停止提交。成功后可直接查看订单状态。提交结果不明时先核对订单和资源，避免重复扣款。完整流程见[操作说明](OPERATIONS.md)。
- **规格、线路与库存**　VPS 支持流量计费和固定带宽，裸金属使用固定带宽。地域线路目录可能包含其他机房的同名线路，须按规格 ID 和线路 ID 配对。官网公开 VPS 产品目录中的 `stock_status = 3` 表示规格售罄，`bandwidth_configs[].status = 2` 表示该规格下对应线路售罄。每次打开弹窗都刷新库存，已售罄的配置可查看，询价和下单入口禁用。确认后若再次检查发现售罄，也不会发送购买请求。公开目录不可用时不推断库存，最终以平台购买接口为准。[目录合并与下单检查](../src/main/vmrackPurchase.ts) · [规格与线路界面](../src/renderer/src/components/VmrackVpsConfig.vue)
- **接口提示**　VMRack 接口失败时优先显示已脱敏的平台 `message`，普通页面和弹窗都使用窗口正中央的全局 Tips，同次失败只提示一次。字段校验和可重试入口保留在控件旁。[响应解析](../src/main/vmrack.ts) · [Tips](../src/renderer/src/components/ui/Tips.vue)

**验证与接手**　12 月 9 日库存修复完成时，`npm test` 通过 55 个文件、662 项测试，`npm run build` 通过。[Electron 集成测试](../tests/integration/vmrack-electron.mjs) 使用隔离工作区和模拟接口，已验证规格与线路分别售罄、切换回可用线路、显式确认和订单状态。[购买单元测试](../tests/vmrack-purchase.test.ts) 覆盖询价后售罄时不发送购买请求。未用真实账号下单、转账或验证到账。

下一步可用当前源码打开「云服务器 → 购买云服务器」，与同一时间的官网对照同一机房和线路。若任一项已售罄，核对标签和禁用按钮即可，不需要下单。此轮改动仍在工作区，多份实现和测试文件尚未纳入 Git。上列 0.2.3 Windows 测试包早于此轮库存修复。

## Windows RDP 真机验收

1. 安装 0.2.3，双击已绑定有效密码凭据的 Windows 主机。预期直接用保存的账号密码连接，无需再选密钥或填写网关指纹。
2. 在本机和远程桌面之间分别双向复制文本和文件，核对粘贴内容。工具栏应始终不显示复制进度、就绪提示或文件名。远端文件复制就绪后仍应能拖到本机。相关定向测试和模拟界面检查已通过，尚未完成 Windows 真机安装与传输验收。
3. 「登录设置」中的修改密码会打开 Windows 安全界面。用户自行改密，再更新 TermDesk 保存的密码。端口设置生成修改原生 RDP 监听端口的脚本，须在远端以管理员身份执行。若要实测改端口，先确认有独立控制台可恢复，并核对新端口的防火墙与云安全组。[RDP 说明](RDP.md)

用户此前的卸载截图显示旧网关服务查询返回 1060，安装目录不存在，未查到匹配的本地持久防火墙规则，原生 `TermService` 正在运行。截图未验证从外部新建密码连接，按上面第 1 步复验即可。

## 防火墙

- 已定位切换后反复提示刷新的原因。离开工具时防火墙面板会卸载，原来的首次读取只使用 SSH 登录账号，无法读取已通过 `su` 切换到 root 的交互终端。现在面板可见时自动查询，登录账号权限不足时检查能否复用当前空闲 root 终端。快速切换只合并同一会话尚未完成的读取，不缓存 root 权限。右上角保留手动刷新。待输入的命令、正在运行的程序和无法确认的提示符都会阻止复用。已切换到 root 的空闲终端也支持应用规则，在右栏确认后自动执行并显示结果。[终端只读查询](../src/main/terminalFirewall.ts)
- 已支持 UFW 和 firewalld、入站和出站规则表、模板预览与确认暂存。白名单和黑名单每行一个 IPv4 地址或 CIDR，使用时可改端口。UFW 规则可限定网卡，firewalld 入站规则可选区域，出站使用主机出站策略。选择区域后可修改该区的 target；确认会更新永久配置、重载整个 firewalld 并核对运行时结果。工具选择、端口及适用范围见[运维规则](OPERATIONS.md)。
- Rocky 复验步骤：普通账号通过 SSH 登录，执行 `su` 并停在空白 root 提示符。点防火墙，再点运维工具，再点防火墙。预期无需点刷新即可看到当前状态和规则。执行 `exit` 回到无读取权限的普通账号，重复切换应重新提示权限不足。这个检查不需要添加规则或重载防火墙。
- 如复现，先按时间和请求号对照 `logs/termdesk-debug.log` 的 `ssh:operation` / `firewall` 开始和完成记录。IPC 完成仅表示已有响应，不能证明读到了 root 规则。
- 其他实机验收先做只读检查。在 Ubuntu 普通账号执行 su 后连续点击刷新，核对左侧原有输入、提示符行数及右侧规则。在 Rocky 切换区域，与该区运行时规则核对。区域策略的写入和重载另用可恢复的专用测试机验收。[面板](../src/renderer/src/components/operations/Firewall.vue) · [远端实现](../src/main/linux-operations.py)

## 账户与公钥

- 初始化新账号或配置当前已有账号时，可选择密钥管理中的普通 SSH 公钥及 YubiKey 公钥。按凭据登记的用户名与表单目标用户名精确匹配；更改目标用户名会清除失配选项。普通密钥用于 SSH 登录，FIDO2 提权使用所选硬件钥匙。多选时所有选定公钥均登记，主机优先绑定 YubiKey，仅选普通密钥时绑定第一把。[凭据与端口迁移规则](CREDENTIALS.md#初始化-linux-账户) · [账户面板](../src/renderer/src/components/LinuxAccountPanel.vue)
- root 直接登录可新建账号。普通会话通过 su 后可在「已授权公钥」添加和移除当前登录账号的公钥。核对变更并确认后，在当前空闲的 root 终端自动执行。清理用户是单独的操作。下一步分别验收普通密钥登录、普通与硬件密钥混选、改用户名后提交、端口迁移后的签名登录。[账户操作](../src/main/linuxAccount.ts) · [端口迁移](../src/main/sshPortMigration.ts)
- SSH 主连接向 ssh2 设置了 120 秒 readyTimeout。截图所示长时间停在连接页的具体原因仍需在相同网络条件下复验，记录最后的连接阶段和超时后的界面状态。[SSH 连接](../src/main/ssh.ts)

## 验证记录

- 12 月 9 日修复时，`npm run typecheck` 及 [状态读取](../tests/firewall-status.test.mjs)、[规则表](../tests/firewall-rows.test.ts)、[SSH 会话](../tests/ssh.test.ts) 三个测试文件共 43 项通过。[工具栏浏览器测试](../tests/integration/firewall-toolbar.mjs) 使用模拟 SSH 会话，覆盖来回切换和退出 root。尚未在用户截图中的 Rocky 会话上验收。

### 12 月 7 日记录

- 防火墙 Python 定向测试 10 项通过。[测试入口](../tests/test_operations_firewall.py)
- Vitest 首轮运行账户、规则表、运维与 SSH 协议共 5 个文件，74 项通过、2 项失败。两个失败均出现在 SSH 协议测试处理临时生成的 Ed25519 密钥时，涉及 FIDO2 终端登录和普通密钥端口迁移。单独重跑该文件 15 项全部通过，首次失败原因待定位。[协议测试](../tests/ssh-protocol.test.ts)
- 本次验证使用本地测试，未操作远端防火墙、轮换真实账号密码或制作安装包。

## 其他待验收事项

- 工作区明文导出、锁屏恢复及 PIN 等待仍需实体主钥和备钥复验。主机列表导出 root 密码与密钥管理导出的认证要求见[安全说明](SECURITY.md)。
- Windows 真机仍需验证 RDP 已登录和证书待确认时的锁屏恢复、文件栏插件就绪时机、多窗口与旧账号 DPAPI 迁移。SSH 空闲后首字符和新安装版行为也待复验。[文件管理](FILES.md) · [架构](ARCHITECTURE.md) · [发行记录](RELEASE.md)
