# TermDesk 技术方案

所有窗口的主机和分组变更共用主进程保存队列。每次写入根据上一笔成功保存的主机库计算，持久化成功后再更新界面；写入失败保留原数据，后续操作可继续。


## 技术选择

TermDesk 使用 Electron、Vue 3、TypeScript 和 Vite。主进程管理连接与本地数据，渲染进程负责界面。项目内维护基于 Reka UI 的[基础组件](../src/renderer/src/components/ui/)，图标使用 Lucide。Electron 版本固定在[项目清单](../package.json)。

正式应用与独立原型共用 RDP 运行时，Windows 使用系统 RDP 控件，macOS 使用 FreeRDP。正式会话接入 TermDesk 工作区和凭据库，原型使用隔离的数据目录和专用 IPC。运行与信任规则见 [RDP 正式接入](RDP.md) 和[原型说明](../prototypes/rdp/README.md)。

表单与筛选统一复用 `components/ui/Select.vue` 的 Reka Popper 选择器，不使用系统原生 select 浮层；空分组值通过内部前缀编码保留，终端字号在调用方校验后转换为数值。浮层经 Portal 挂载，Vue scoped 属性可能只落在 Popper 外壳；浮层本身及其后代、状态和媒体规则使用带 `termdesk-select-content` 命名空间的完整 `:global(...)` 选择器，避免同宽、字号和选中色规则失效。触发控件样式仍保持 scoped，具体视觉规则见[产品设计](DESIGN.md)。

串口主机将系统设备名和通信参数随工作区保存，打开终端时由主进程重新枚举本机设备，再使用 Node SerialPort 原生驱动独占打开匹配的设备。串口会话归创建窗口所有，锁屏保留已打开的连接并禁止输入，关闭标签、窗口或重载页面会释放设备。串口终端直接收发设备数据，无需凭据。

SSH 使用 `ssh2`，终端使用 `@xterm/xterm` 与 `@xterm/addon-fit`。SFTP 已复用 SSH 连接层，主进程 FileService 管理本地目录授权、远程操作、临时文件和传输队列。PTY 由远程 SSH 服务分配。硬件认证使用仅供当前会话使用的 ssh2 agent，沿用相同的主机指纹检查、终端和文件通道。固定版本 ssh2 的客户端补丁仅扩展安全密钥公钥解析和签名字段编码，安装、开发和构建时自动应用。升级 ssh2 时需复核 [OpenSSH 安全密钥协议](https://github.com/openssh/openssh-portable/blob/master/PROTOCOL.u2f) 和对应的协议测试。


## 进程边界

```text
Vue Renderer → 类型化 Preload → Electron Main
                                  ├─ 主机与分组存储
                                  ├─ SQLCipher 工作区
                                  ├─ SSH 会话与主机指纹校验
                                  └─ SFTP 与本地文件传输
```

- Renderer 禁用 Node 集成，启用 contextIsolation 和 sandbox；不直接取得 fs、ssh2 或任意进程执行能力。
- IPC 使用白名单和运行时参数校验，校验调用来源；禁止任意 Shell、任意文件读写桥接和任意通道订阅。
- Main 分配会话 ID；终端数据、窗口尺寸和取消操作必须校验所属会话。会话结束时清理连接、监听器和传输资源。
- 本地文件通过系统选择框授权，传输接口使用 Main 持有的文件句柄或受限引用，Renderer 不提交任意本地路径读取请求。
- 不允许在应用窗口导航到外部网页，不启用远程内容；应用打包本地前端资源与字体。

## 工作区解锁与锁屏

进程级 `WorkspaceDatabase` 统一持有工作区解锁状态、数据保护器和自动锁定期限，各窗口通过类型化 security IPC 订阅。`SecurityGate.vue` 在首次解锁前不挂载业务 App，后续只隐藏和隔离既有工作区，保留 SSH 与已提交传输；新增业务 IPC 在主进程检查解锁状态。主密码加密结构、旧库可恢复迁移、用户确认等待及平台验证边界集中见 [主密码与自动锁定](SECURITY.md)，不在本文件复制参数。

## 持久化

主进程在 Electron 用户数据目录维护 SQLCipher 数据库。业务模块通过受解锁状态约束的文档读写接口访问同一工作区；写入使用同目录临时文件、回读校验及原子替换。

`HostLibrary.vue` 负责主机卡片/列表的选择、悬停、键盘及右键菜单，App 处理按 ID 重新查找的实际动作；单击不再挂载详情面板。右键菜单复用 `DropdownMenu.vue` 的一级 Reka 子菜单。移动、复制与删除先通过完整 Workspace 校验，再进入既有保存队列；删除确认目标与列表过滤/当前选中分开，避免移动或搜索后误删。

`HostSearchConnect.vue` 统一顶部搜索、清空与提交动作；`shared/quickConnect.ts` 只解析受限的连接目的地，不执行命令，`renderer/src/quickConnect.ts` 区分存量主机、临时地址及歧义。匹配既有主机时复用原 Host ID、账号/认证和凭据绑定；显式 IP/域名不会被同名但不同地址的显示名称劫持。新地址使用 quick- 前缀运行内 ID 进入连接向导，只有显式“继续并保存”才生成持久主机 ID 并写 Workspace；“仅连接”不落盘。指纹校验和用户认证保持原流程。

移动只修改分组并保留主机 ID；复制配置生成新 ID、复制标签数组并保留演示 ID 前缀，不自动建立新凭据绑定。删除不卸载已打开终端；凭据删除时清理对应本地引用，密钥管理页不提供关联操作。`favorite` 字段仅保留旧数据结构兼容，主机库和 SFTP 主机选择页不再提供收藏入口。

- 普通持久化元数据包括主机、分组、标签、服务器信任记录和非敏感偏好。凭据名称、账号、类型与公钥指纹可通过 IPC 展示，但磁盘上仍随秘密保存在数据库内独立的加密凭据记录，不写入 Workspace。
- 凭据支持按用户选择加密保存。连接表单提交后清空密码与口令；管理页成功保存、关闭、锁定或卸载后清空，失败保留输入草稿，已消费的私钥文件引用需重选。文件导入由主进程读入用户选定的私钥，传递临时引用，不向渲染进程返回路径或私钥正文；管理页也可临时填写私钥内容，经现有凭据 IPC 提交，主进程拒绝文件/内容双来源并限制 UTF-8 字节上限，复用 Vault 解析及加密。临时原始密钥 Buffer 在连接解析后清零。SSH 库内部解析后的凭据可能随会话驻留内存，不承诺 JavaScript 内存可完全擦除。
- 凭据与命令片段独立加密，关联端点摘要防止主机配置变化后误用旧凭据。详见[安全规则](SECURITY.md)。
- 尚未解锁或解密失败时拒绝持久保存凭据，提示本次输入或检查本地加密库，不回退为明文。
- 设置页可显式导入、导出带原解锁保护的完整数据库。
- 日志排除密码、私钥、口令和终端输入输出；错误信息不包含完整认证对象。

## 项目目录

以下路径以 TermDesk 项目根目录为起点。

```text
src/main/            # Electron 主进程、存储、连接与文件传输
src/preload/         # 主进程与界面的 IPC 桥接
src/shared/          # 跨进程类型与校验
src/renderer/src/    # Vue 界面、组件与主题
native/              # 平台原生模块和安全组件
prototypes/rdp/      # RDP 共用运行时、平台后端与独立原型
config/              # TypeScript、Web 预览与安装包配置
build/               # 安装程序资源与图标
scripts/             # 构建脚本与依赖补丁
tests/               # 单元与协议测试
tests/integration/   # 桌面集成验证脚本
tests/artifacts/     # 本地验收截图与样本
release/             # 按平台生成的安装包
docs/                # 功能、设计、发布与交接文档
```

## 实施顺序

1. 工程、基础组件、主机与分组存储，完成可操作的主界面。
2. 密钥凭据存储、指纹确认与单连接 SSH 闭环，再扩展多标签与资源清理。
3. SFTP 列表与传输队列、取消和错误恢复。
4. 两平台构建与安装验证，补全使用说明和已知限制。

各阶段保留明确未实现状态，不使用模拟终端响应冒充真实连接。

`ConnectionSetup.vue` 持有 SSH 协议/端口、账号/凭据、手动认证和右侧编辑草稿，提交 `ConnectionSetupRequest`；仅显示 SSH，专用 SFTP 复用该认证界面。`ConnectionView.vue` 持有本次 Host 快照、连接版本和实际会话生命周期，复用真实状态/受控日志驱动连接及失败界面，成功即进入终端，不增加展示延时。已有绑定仍可自动连接，显式重新开始不会重复自动提交；`ConnectionProgress.vue` 保留用于连接后的详情。原生指纹确认仍由主进程处理，关闭直接调用统一连接关闭和卸载清理，不经过断开确认。

主机表单和连接向导共用 App 的 Workspace 保存队列；写任务实际执行时从最新 Workspace 合并当前主机，成功后在同一队列任务发布快照，避免并行表单/向导相互覆盖。向导保存先提交配置，再直接绑定所选凭据并权威回读；手输秘密由主进程 `remember` 保存。局部失败保留已分配的持久主机 ID，重复提交不会新增副本。仅连接及未提交的编辑草稿不持久化，规则见 CREDENTIALS。

`Vault.bind` 在串行加密写入内为缺账号旧条目补全显式主机用户名，同时建立绑定；已有默认账号不覆盖。历史精确端点绑定保留原账号使用权，新端点仍校验默认账号；`forHost` 仅对已补全但历史账号不同的绑定返回上下文账号，未补全条目仍返回缺失标记。主机表单和连接页将当前绑定元数据合入各自列表上下文，避免用默认账号覆盖历史主机草稿；账号补全后的列表回读用于确认下次选择可自动带入。

向导提交后清空自身秘密与私钥临时引用，ConnectionView 在认证调用结束后清空请求副本；私钥选择、凭据读取和会话创建均有版本/卸载守卫，晚到的会话立即关闭，后台结果不抢前台焦点。日志只接收现有受控状态，不记录认证对象或终端正文。

## 当前实现边界

已实现主进程 SQLCipher 配置持久化、来源校验的 load/save IPC、沙箱 preload 与界面；配置写入串行执行并通过临时文件替换。读取异常保留原文件，界面进入不保存的预览状态。解析函数只保留白名单元数据，剔除额外凭据字段。

已接入真实 SSH：主进程分配会话 ID，通过白名单 IPC 管理连接、输入、尺寸、输出确认和关闭。输出用 base64 保留原始字节，xterm.js 解码，避免 UTF-8 分块损坏；消费确认控制输出背压。每窗口最多 32 个会话，单次输入限制和待写队列限制避免无限堆积。

HostTrust 串行读取/更新库内的 SSH 信任记录，首次未知地址/端口由原生对话框确认。已保存且指纹一致时直接通过，不重复询问；信任按地址与端口共享，同端点更换主机记录 ID 或登录账号、应用重启均可复用，并发首次连接只确认一次。相同地址/端口指纹变化时显示新旧值，用户确认后更新记录并连接，取消保留原记录。记录损坏时关闭连接。连接状态统一表述为“正在校验服务器指纹”，实际需要确认时才显示原生对话框；日志不输出认证对象或终端正文。

渲染进程按标签长期挂载连接组件，切换主机库/SFTP 不销毁后台会话；关闭、渲染进程异常、页面主框架导航及窗口销毁时清理连接。关闭标签、连接详情、右键菜单、窗口或退出应用均直接结束相应连接，不弹活动会话确认；窗口关闭清理本窗资源，应用退出继续等待保存与资源清理队列。断线可使用已保存凭据重连，未保存时需要重新输入；不自动执行历史命令。

主机配置 ID、界面连接记录 ID 和主进程 SSH 会话 ID 分开管理。终端每次打开分配独立标签和连接组件，继续提交原始主机 ID 与配置快照以复用凭据绑定。每窗按主机 ID 在创建时递增分配 ordinal，`terminalTabNumber` 对 ordinal=1 隐藏后缀，其余显示 ordinal-1，形成名称、名称 `(1)`、名称 `(2)` 的序列。显示不依赖当前标签数量或排列，避免新增或关闭连接改变已有标签名称；关闭保留空号，最后一个同主机终端关闭后下次创建重置序列。名称、重命名输入、切换搜索及 SFTP 会话名共用同一显示规则，不修改标签 ID 或重建会话。专用 SFTP 使用独立记录，不进入终端标签、搜索切换或分屏，不消耗终端编号。终端和专用 SFTP 共享每窗 32 条、进程 128 条会话限额。

异步连接带取消版本：组件卸载后晚到的创建结果立即关闭，不继续认证；终端输入分块固定开始发送时的会话 ID，重连或关闭后停止余下输入。后台连接完成不能抢当前标签或输入框焦点。

标签未读状态与 SSH 连接状态独立。ConnectionView 使用有界流式输出检测器，跳过跨包 UTF-8/ANSI 控制序列；xterm 消费文字后才通知 App。App 按独立标签记录未读布尔值，当前窗口可见且已聚焦时，所有可见窗格均不积累，查看时清除，重连和关闭按标签清理；不保存终端正文。

`terminalAddressHighlighter.ts` 通过公开 buffer/marker/decoration API 识别解析后的 IPv4、IPv6 和 MAC，仅扫描当前视口与换行边界上下文，每帧合并刷新，最多 2048 段装饰。普通前景使用皮肤 addressColor；服务器显式前景、反色和隐藏单元格不覆盖，搜索上层装饰优先。原始字节和缓冲区不改，复制与搜索仍使用原文。隐藏终端、窗口过渡和最小化暂停并清理装饰，恢复后重建；备用全屏缓冲区不装饰，卸载释放监听、帧、marker 和 decoration。

尚未实现会话恢复。皮肤统一覆盖终端、顶栏、右侧工具、主机库和 SFTP。皮肤和字号在本机 localStorage 保存非敏感偏好，所有会话共享，同源窗口通过 storage 事件同步；修改即时生效，不重连。皮肤和终端字号统一从设置页的「外观主题」调整；旧 workspace.theme 字段仅保留配置兼容，不再驱动界面。

## 系统识别与图标

SSH 终端或专用 SFTP 认证成功后，每个会话只触发一次系统识别，复用当前连接的独立 exec 通道，只读 `/etc/os-release`（备用 `/usr/lib/os-release`）与 `uname -s`，不向 PTY 输入命令，也不发起额外网络连接。按 `ID` 优先、`ID_LIKE` 次之匹配现有发行版图标；未支持的 Linux 使用通用 Linux 图标。解析远程文本不执行 source、eval 或插值；5 秒和 stdout/stderr 合计 16KiB 上限约束检测，拒绝、失败或超时静默跳过，关闭/断线后丢弃晚结果，不改变成功连接状态。

主进程将受限系统 ID 存入数据库中的独立记录，按规范化地址与 SSH 端口共用，最多保留 10000 个端点。识别结果独立于表单草稿，避免旧主机快照覆盖结果。

`host-systems:list` 继续验证来源并要求解锁，识别结果落盘后向存活的已解锁窗口广播带 revision 的快照；锁定时不广播，解锁后刷新。Renderer 在读取前订阅，隔离旧 revision、锁前请求和已卸载回调；主机卡片、连接标签、SFTP 选择/栏头及连接详情共用端点查询，优先检测结果，没有记录时保留旧标签兼容。检测或写入失败保留旧结果，下次成功连接可再刷新。

## 标签布局与独立窗口

`TerminalTab.title` 为本次运行内的可选标题，显示编号取决于当前同主机终端数量，不更改 `host.id` 和凭据关联。App 用稳定的记录 ID 长期挂载各 `ConnectionView`，分屏组只保存可见终端 ID 和高度权重，复制/分屏新建独立标签。布局切换和恢复单终端不重建会话；关闭组内标签归一剩余权重，保留其他组件。`visible` 用于尺寸、地址装饰和可见后自动认证，`active` 只负责终端焦点、全局快捷键和顶部工具入口。

主进程通过 `webContents.id` 管理窗口 context；每窗独立 `SshSessions`、`FileService`、私钥临时 token、根授权、几何状态和会话计数。每次 IPC 验证 sender 与所属窗口的 mainFrame。关窗、主文档导航或渲染崩溃只清理该 context；资源 revision 使旧文档的 SSH/文件事件、指纹确认、私钥/目录选择晚到结果失效，不将旧能力带入新文档。Vault、HostTrust、Snippets 和 SecurityManager 为进程内共享实例；指纹确认通过 AsyncLocalStorage 记录发起窗口及 revision，锁定边界与后台确认另见 [安全规则](SECURITY.md)。

所有窗口都加载完整工作区。`window.create` 打开主机库，`window.duplicate` 只携带经过校验的主机元数据，新窗口自行建立连接。主进程按主机或分组 ID 合并基于旧快照的独立修改，遇到同一项冲突或无效分组关系则拒绝写入。保存成功后向各窗口广播带版本的快照，凭据变更仅广播刷新通知。安全操作使用同一数据库，取消操作仅中断发起窗口的请求。最多八个窗口，各窗口会话隔离。退出等待主机库保存队列、Vault、Security、Snippets 队列及临时副本清理。锁屏不执行关窗清理，不主动断开存活会话。用户明确不需要多人协作，未引入共享服务器或跨用户授权。

应用退出区分“清理已开始”和“清理已完成”：第一次 `will-quit` 取消默认退出，等待资源清理及持久化队列全部 settled 后锁定，再通过 `setImmediate` 在下一轮事件循环放行并自动退出。避免 macOS 原生退出回调内的 Promise 微任务重入被 Electron 忽略；等待期间重复退出继续拦截，不重复清理或跳过保存。Mac 仅关闭最后一个窗口仍保留应用，Windows/Linux 关闭最后一个窗口自动进入同一退出流程；还有其他窗口时不退出整个应用。

Windows 窗口使用隐藏标题栏与原生 Window Controls Overlay，不手绘窗口按钮；主窗和独立窗共用相同配置并移除默认菜单。`window:titlebar-colors` 仅接收背景及图标两项六位十六进制颜色，继续校验所属窗口与 mainFrame，允许锁屏时同步皮肤；不开放窗口执行或任意配置能力。Renderer 按 overlay 的 CSS 安全区排列顶栏，复用几何事件在全屏时恢复整行宽度，锁屏单独提供顶部拖动区。


## SFTP

`src/main/files.ts` 提供目录能力与传输，`SshSessions.getSftp` 按会话缓存 SFTP 子通道；SSH 断开取消相应任务。所有 files IPC 与 SSH 一样校验主框架来源、会话与临时根目录引用；新增 UI 在 `FileManager.vue`，通过类型化契约与进度事件交互，不读取密码。

`SftpPane.vue` 是左右共用的稳定文件面板，独立持有 Local/远程/选择页、本机根与目录缓存、两种导航历史、请求版本、错误和表单；只有左栏首次默认 Local。目录布局仍复用 RemoteDirectoryView，主机与 Local 使用同一选择器。FileManager 只协调两个 FileEndpoint、传输队列与待释放会话，复制方向按实际 Local/远程类型决定，不把左右位置写成传输方向。

App 按 left/right 分别保存目标连接 ID、pending 和认证容器，专用 SFTP 不进入顶部终端标签。ConnectionView 的 sftpOnly 模式复用认证/日志，Teleport 到发起连接的文件栏，不初始化 xterm；ssh.create 的 terminal/sftp 模式默认仍为 terminal，sftp 认证后不打开 Shell。主机选择器仅显示 Local 和主机库。connectSftpHost 只对当前栏目标 ID、Host ID 和已连接状态都匹配时直接返回；其他主机按栏新建专用记录，不从全窗口连接中自动挑选。离开页面保留两栏归属，后台完成只更新所属面板，不导航回 SFTP；首次目录读取仍等待 active。

首次远程列表读取受页面 active 控制，版本号和会话 ID 隔离晚到结果。关闭文件视图不影响借用的终端；专用 SFTP 由 App 持有，FileManager 仅在该会话没有提交中或 queued/running 传输时请求释放。提交响应先到时先保留已接收的队列记录，进度事件先到时保留实际状态，避免尚未入队的请求或事件顺序造成提前断开。传输监听先于历史队列读取，合并时保留已收到的新状态。日志只记录实际操作，不虚构 SSH 握手步骤。完整交互规则见 FILES.md。

两栏切换统一经 App，先更新该栏目标引用，SftpPane 同步发送新 endpoint 后再退休旧会话。App 只回收两栏都不再引用的专用记录；FileManager 再核对两栏 endpoint、提交计数和 queued/running 任务，全部为空才释放。共享已连接会话在任一栏仍引用时保留，借用终端永不由文件栏释放。表单 ID 包含栏位，错误和晚到读取按栏隔离。

TransferRequest 区分 upload/download 与 remote-copy，后者固定源/目标会话、目录和名称。IPC 校验两端会话，FileService 在第一次 await 前生成请求快照，再把 remote-copy 交给 remoteTransfer.ts。引擎复用 DirectoryTransferError 和目录传输边界，用源 SFTP 读取流、计量流、目标独占临时写入流组成 pipeline，不使用本机临时文件或 Shell。同端点身份由主进程从会话 Host 计算；原位和目录重叠检查在写入前执行。transferSessions 去重提取两端，队列取消、提交计数、任务保留和完成刷新均覆盖两端。

选择 Local 时使用系统 Home 作为默认受限根；真实祖先路径通过现有浏览根和整数层数授权，其他位置通过原生选择框授权，路径仍受 token/realpath 检查。本机/远程和远程/远程目录复制均先规划后增量提交，不提供整树回滚；当前不提供 Local 到 Local 复制。远程文件打开仍使用受限本机临时副本与系统应用，外部编辑不自动回传。

Finder 拖入走 files.uploadDropped：FileManager 在 drop 事件同步取得原生 File 数组，preload 通过 webUtils.getPathForFile 获取来源并直接交给所属窗口的 files:upload-dropped，路径不返回 Renderer。FileService.enqueueDropped 预校验全批后生成独立的受限上传源引用，仅允许所选 basename 和空 localDir 的 upload；可浏览根授权保持不变。返回任务 ID、名称和可重试请求，部分提交错误保留已入队任务。FileManager 在整批提交期间保留目标会话，合并早到进度、恢复原目标栏错误和重试；窗口/会话版本阻止晚到入队，私有来源随队列记录淘汰或窗口关闭释放。

macOS 拖出由 `native/finder-drag.mm` 的 Node-API/AppKit 桥创建 NSFilePromiseProvider，逐项承诺 file/folder，并使用 Chromium custom-data Pickle 携带当前拖拽 token。远程行使用 pointer 阈值直接触发原生拖出，禁用重复 HTML draggable。preload 通过异步 IPC 启动会话，失败由 error/end/finished 事件返回；能力查询仍快速同步，取消和通知保持异步，不暴露本机目标路径。`finderDrag.ts` 校验同步拖拽快照，在原生 write 回调中调用 FileService.enqueuePromisedDownload，等待 publish 驱动的 waitForTransfer 终态后完成原生 promise。私有下载 token 绑定源会话/目录/名称及系统选定的本机最终名称，不能用于浏览、上传或其他目标；localName 只改变 download 本机名称，远程源名不变。Controller 分离 end 与 finished，保留稍晚写请求、排队/运行取消及销窗期间的会话引用。原生层只传递承诺，不执行 SSH、Shell 或文件传输。TSFN 保持引用直至承诺关闭，不提前 unref；开发环境可用 TERMDESK_NATIVE_DRAG_TRACE=1 查看无路径/凭据的阶段日志。

FileManager 记录每个任务的实际 recipient 栏及固定目标，完成边沿只刷新匹配的接收栏；任务元数据晚于完成事件时补刷一次，重试继承 recipient。Finder 私有下载没有应用内接收栏，不刷新源目录。RemoteDirectoryView 的刷新保留行节点、选择和滚动，session/path/root 使用独立 getter 监听，避免新数组使同路径 listing 替换也被误判为导航。

`build-native-drag.mjs` 使用系统 clang++、AppKit/Foundation 和本机 Node-API 头生成对应架构模块，不新增 npm 依赖或下载头文件；predev/prebuild 按源文件、脚本时间戳和 Mach-O 架构判断是否重编译。--check 只做语法检查；未产出原生模块时 loader 返回 unavailable，应用内原有传输不受影响。发布需随应用携带 native/finder-drag.node 或 resources/native/finder-drag.node。

详见 [SFTP 规则](FILES.md)。本轮复用 ssh2 与 Node 文件/流能力，没有增加 npm 依赖。


## 凭据库

`src/main/vault.ts` 持有凭据解析及端点绑定。IPC 提供元数据、公钥和管理操作；SSH 连接时在主进程读取秘密。Vault 与 Snippets 共用 WorkspaceDatabase，旧路径用于兼容迁移。桌面应用使用单实例主进程序列化数据库更新。

`ssh:connect` 的 `credentialId` 走 `Vault.resolveCredential(host,id)`：只按所选 ID、认证类型及账号解析，不修改绑定；缺账号旧条目须已有同主机及端点绑定。主进程拒绝格式错误或不存在的 ID，以及与手输秘密、`useSaved`、`remember:true` 的混用。既有绑定自动连接保留 `useSaved`，手输并保存保留 `remember`，秘密始终只在主进程进入 SSH。

管理页管理独立凭据并支持私钥复制公钥，不接受主机列表或服务器关联操作；公钥复制复用既有受门禁保护的接口，不读取私钥明文。名称可空，账号单独加密保存；列表和连接提示使用名称、账号依次回退。`vault:update` 按 ID 更新，未提供的密码、私钥和口令保留，渲染进程不读取旧秘密；账号改变时作废本地引用，其他字段修改保留引用。删除经原生确认后同时移除凭据与本地引用；不会改动主机配置或服务器。旧记录缺少账号字段仍兼容，规则见 [密钥与密码](CREDENTIALS.md)。

`hostCredentials.ts` 管理主机表单的凭据元数据、选择与异步版本隔离；`HostCredentialPicker.vue` 只展示选择入口。App 主机保存复用 workspace 保存队列并保留真实失败，已落盘的相同快照不重复排队；随后调用既有 `vault.bind` 直接应用，不再二次确认，通过 `forHost` 或全库主机引用元数据回读确认（后者可识别旧端点残留）。IPC 保留窗口来源、Host 与凭据 ID 校验；不向 Host 增加凭据 ID/秘密，也不新建明文存储或 IPC。关联与主机配置的跨文件局部成功明确展示。

详见 [凭据规则与安全边界](CREDENTIALS.md)。


## 终端右侧工具

Snippets 位于搜索入口之前，历史行的 Save/Paste 与片段列表共用非执行填入流程。片段由独立主进程加密存储按条目更新，避免覆盖主机配置；接口、限制及跨窗刷新规则见 [命令片段](SNIPPETS.md)。

`ConnectionView.vue` 使用官方 `@xterm/addon-search` 搜索当前会话的 5000 行滚动缓冲，提供匹配跳转、大小写开关和 Cmd/Ctrl+F。高亮依赖 xterm 的 proposed decoration API；版本随现有 xterm 6 锁定并通过界面验证。

普通终端连接成功后自动展开工具栏并定位运维工具首页，非阻塞触发一次 `ssh:history`；保留手动刷新。专用 SFTP 连接不读取命令历史。读取完成不切换工具页或焦点；请求以连接版本、历史请求版本、会话 ID、状态及卸载标记校验，断线、重连或卸载时清理并丢弃旧结果。复用当前 SSH 的 SFTP 子通道，只读登录初始目录中的 `.bash_history` / `.zsh_history`。每文件读取尾部最多 256KiB，结果去重最多 300 条，仅留内存；不捕获终端键入，历史列表不自动持久化；用户明确 Save 的单条命令保存为独立片段。跳过符号链接和非普通文件，不运行远程 `history` 命令。历史只反映 Shell 已写入文件的内容，其他 HISTFILE、自定义 Shell 或当前未落盘命令暂不支持。历史和片段条目单击在当前行展开完整命令，再次单击收起，双击复用填入动作，将命令放入当前终端并恢复输入焦点；没有底部预览框或额外填入按钮。填入不追加回车，多行直接填入，不弹出确认。断开清空历史和草稿。

主题列表保留 Termius Dark、Termius Light、Pro、Night Owl、Monokai。当前终端配色于 2026-11-15 只读核对本机 Termius 9.40.1：`/Applications/Termius.app/Contents/Resources/app.asar` 内 `ui-process/assets/reconnectSaga-87d1f44e.js` 的主题数据，16 个 ANSI 槽及前景、背景、光标、带透明度的选区逐项映射到 xterm。终端 UI 基色取各主题 `app.terminalUIColor`；地址高亮取 `FontAutocomplete-7d940e01.js` 的独立 IP/MAC 配色，四个深色主题为 `#D2549A`，浅色为 `#EE0064`。通用界面与 SFTP 的深浅中性色、状态色来自同版本 `reconnectSaga-d0d3bf88.css`；终端工具、菜单和标签的透明叠层比例来自 `reconnectSaga-87d1f44e.js` 与 `ui-process-ad099fc9.js`。Pro、Night Owl、Monokai 的通用界面以同一中性层次结合各自背景和 UI 基色扩展。列表旧热度为此前本机观察值，不实时同步，也不显示为 TermDesk 用户数。

`terminalPreferences.ts` 保存终端原始配色与 UI 基色，`themeUi.ts` 统一生成界面和 SFTP 语义 token。终端工具面板为 UI 基色 5% 覆盖终端背景，菜单为 15%；面板内控件、菜单项悬停保留透明叠层，避免重复覆盖后层次失真。普通主机名、表单和文件列表使用中性主文字，工具与连接标签的激活色单独取终端前景。弹窗、菜单及其 Portal 共享根 token，切换主题时已打开的内容同步更新。SFTP 文件区、栏头、主次文字、选中、悬停、边框和文件夹色有完整五皮肤映射，两栏复用相同文字角色。主题更新清除并按新配色重建搜索高亮，不改变字号。普通界面禁止原生文字拖选，输入框和可编辑区域显式恢复选择；xterm 继续使用自己的选择与复制机制。

提示符由远程 Shell 的 ANSI 属性决定，客户端不根据登录用户名推断权限或替换输出。所有五个主题遵从本机 Termius 的默认偏好，关闭 xterm 的粗体自动转亮色，保留粗体字重和显式亮色索引。`terminalRenderOptions` 在创建和切换主题时同步调色板与该选项。已显示的 ANSI 索引随新主题重绘，显式 RGB 值遵从远程输出；IP/MAC 保留现有装饰层，切换主题时按专用高亮色重建。

终端本地打包 Adobe Source Code Pro 可变正体/斜体 WOFF2（SIL OFL 1.1，完整许可随 renderer public assets 提供）。xterm 创建前等待字体加载并检查组件是否已卸载；字体就绪前不创建 SSH 会话，避免初始替代字体单元格测量、晚加载换行及关闭后晚初始化。字体加载失败时保留系统等宽回退；无新增运行时依赖或外部字体请求。

终端窗口几何调整使用 100ms 稳定窗口合并 ResizeObserver 事件；通过公开 proposeDimensions/resize API 仅在行列变化时更新，避免 FitAddon.fit 的额外强制清屏。留白设在终端测量容器之外，防止内容区尺寸与可用高度不符。右侧工具宽度使用连续 clamp，避免跨断点突然跳宽。切换标签/设置仍立即适配；组件卸载取消待执行调整。

窗口原生事件通过只读 window:geometry 桥接到终端：will-resize/resize 标记几何变化，全屏进入/退出、恢复及 180ms 稳定窗口完成后解除；最小化暂停适配。期间取消终端重排，稳定后再排一次适配，避免逐帧同步远程 PTY。动画中暂时关闭标签/工具面板过渡。macOS Ctrl+Cmd+F 在主进程 before-input-event 中切换全屏，终端搜索只接受互斥的 Cmd 或 Ctrl + F，不能吞掉全屏组合键。


## RDP

正式应用通过 `main/rdp.ts` 将共用 `prototypes/rdp/runtime.cjs` 纳入每个 WindowContext，复用原型的固定辅助进程、帧 ACK、输入、文件互通和证书逻辑。`RdpConnectionView.vue` 将共用桌面视图适配到正式主机与凭据接口；正式接口不开放原型的手动解锁能力。协议、主密码、生命周期与部署规则唯一维护于 [RDP](RDP.md)。


## SSH 空闲与失效通道

SSH 继续使用 ssh2 的协议保活（15 秒、失败上限 3），不按“终端长时间无业务输出”主动断开。传输 end 即标记结束并释放连接；不可写通道、异步或同步写失败标为错误，保留已有终端内容并使用现有手动重连入口。超时/关闭后的迟到 ready、hostVerifier 或 shell 回调不能复活会话，错误后的迟到输出忽略。输入失败不输出底层原始错误，不自动重连或重放命令。
