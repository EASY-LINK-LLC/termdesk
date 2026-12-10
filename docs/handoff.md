# TermDesk 当前交接

更新于 2026-12-09。本轮完成了主机库标签返回、启动时的分组状态，以及 VMRack 控制台和购买界面的调整。Windows RDP 和 Rocky Linux 防火墙的既有真机待验收项保留在下文。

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

## 代码与测试包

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
