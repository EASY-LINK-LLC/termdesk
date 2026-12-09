# RDP 调研与界面草案

日期：2026-11-17。状态：按用户最新决定跳过 Windows 前置验收，先接入正式应用；Windows 原生体验留待实际使用验收。RDP 已进入正式源码，0.1.6 双平台包已包含 RDP，Windows 原生运行留待实际使用。当前实现与运行入口见 [RDP](RDP.md)，本文件保留选型依据和性能边界；下文“建议/正式接入时”表格属于设计背景，以当前代码与 RDP 文档为准。

## 结论

RDP 可以与当前 SSH 并存。建议复用主机库、标签容器、主题和加密凭据库，分别保留 SSH 与 RDP 的连接、渲染和输入链路。现有 SSH 不需要被替换，但协议分派、凭据端点、SFTP 入口和快捷键存在必须处理的兼容点；不能仅在表单增加 RDP 选项便认为接入完成。

用户最新明确主要场景是 **Windows 上运行 TermDesk，跨洋弱网连接 Windows Server 2019 / Windows 10**，速度、低延迟和少卡顿优先。已确认原型使用 Windows 系统 `MsTscAx.dll` RDP ActiveX/COM 控件的标签内原生宿主，Mac 使用 FreeRDP。IronRDP 不作为本轮实施内核。内核选择已确认，实际流畅度与最终绘图路径仍需性能验收。

正式接入时 Windows 与 Mac 复用主机/凭据/标签及会话接口，采用不同的 RDP 后端。Windows 路线使用系统已安装的控件，不额外弹出 `mstsc.exe` 或 Windows App，也不依赖另行部署服务器。当前先在独立数据目录验证原生宿主、实际 UDP 协商、输入与呈现延迟，SSH 正式链路继续使用 ssh2 与 xterm。

## 独立原型

运行、后端构建与验证入口见 [原型 README](../prototypes/rdp/README.md)。新增 `npm run rdp:prototype` 使用独立临时 userData，不读取现有主机、凭据或主密码；不重新启动、覆盖已安装应用，也不生成正式发布包。

- 标签内手工连接、多个会话、直接关闭、连接成功后自动展开工具栏、全屏、组合键、诊断侧栏和暂停遮挡已实现。界面仅呈现真实后端状态/像素，不使用设计图中的模拟 Windows 桌面。
- 当前原型已增加远端优先键盘、本地释放组合键、Unicode/中文提交、文本/文件 CLIPRDR、拖入文件及文件条拖出；输入规则、Windows 系统接口与文件边界唯一维护于 [输入与文件互通](RDP_INTERACTION.md)。Mac 有真实隔离协议证据，Windows 仍待编译及原生验收，不能据源码存在宣称完整功能已验收。
- Windows 控件宿主源码、系统编译脚本和消息边界已实现；真机测试前已补齐受控错误码、原始诊断值、跨屏缩放边界更新、实际焦点及双击/侧键释放，修复初始取消空白与证书终态。协议、内存 Windows 桥接、模型及输入互通检查与原型类型/组件编译已有通过记录，最新验证范围见 [handoff](handoff.md)。当前开发机为 Mac，尚无 Windows 编译、COM 创建、DPI/焦点或远端验收证据；运行及真机步骤见 [Windows 后端](../prototypes/rdp/native/windows/README.md)。
- Mac FreeRDP 3.33.1 已在隔离目录构建，使用 headless GDI + 有界二进制脏矩形 + Canvas。单帧 ACK、恢复完整基底、键鼠释放和 EOF 清理已有定向检查；证书现按端点及 SHA256 持久保存首次确认，指纹相同的重连/重启免询，变化重新确认，详细规则见 [RDP 交互](RDP_INTERACTION.md)。不声称是最终 GPU 渲染。
- 真实 loopback FreeRDP peer 已完成临时证书、随机密码 NLA/NTLM、错误密码/证书拒绝、实际 BitmapUpdate 像素和键鼠收发；模拟链路工具及结果的限制见 [弱网检查](../prototypes/rdp/testing/README.md)。
- 实际 Electron 原型已检查独立数据、界面、工具栏初始隐藏/42px 展开收起、暂停恢复、密码清空和本机连接失败；真实 loopback RDP/NLA 画面已从原生 helper 经 IPC 进入 Canvas，前台首点击、键鼠按下/释放和关闭进程的正向检查也通过，无脚本错误。RDP 尚未接入正式 SSH/SFTP 会话链路，没有执行正式全量测试或新发布构建。
- [模拟结果](../prototypes/rdp/testing/rdp-loopback-weaknet-result.json) 已覆盖基线、250ms/5Mbps、350ms/2Mbps和暂停恢复，真实协议链路未发生意外断线/不完整帧。场景仅为 Mac FreeRDP、TCP、320×240桌面的16×16合成更新和Python即时ACK，不能当作Windows原生内核或全屏跨洋流畅度。

真实 Windows Server 2019 / Windows 10、跨洋线路、实际 UDP/H.264/硬解、全屏复杂画面和长时间并发仍待验收；不得把应用层代理或合成小矩形测试当作这些项目通过。

## 界面方案

设计稿覆盖新建主机、RDP 桌面及切回 SSH 三个场景，使用样例地址、账号和桌面内容。交互细节记录如下，运行界面可参考[独立原型](../prototypes/rdp/README.md)。

- 新建主机增加 SSH / RDP 协议选择。SSH 保留现有字段与端口 22；RDP 使用端口 3389、用户名、可选域和密码凭据。RDP 不显示 SSH 私钥认证。选择已保存密码后继续使用已有的账号带入逻辑。
- 更改协议仅影响当前草稿；自定义端口不能被无条件重置。旧主机缺少协议字段时视为 SSH，不清理或迁移现有主机、凭据和演示记录。
- RDP 与 SSH 标签共存，RDP 标签使用桌面图标区分。连接成功后自动展开悬浮工具栏，不预留空白行，桌面直接从标签栏下方开始。点击右上角工具按钮可收起或重新展开；不因鼠标悬停自动展开。开关状态在标签切换时保留，并与 SSH 侧边工具面板独立。展开后提供适应窗口、发送组合键、全屏、诊断和断开。RDP 真全屏时隐藏应用标签栏，顶部会话工具栏可固定或自动收起。
- “适应窗口”首先指本地缩放。服务端动态分辨率调整是否无须重连，需按引擎及服务器能力验证；设计不把二者混为一谈。
- 切换回 SSH 保留原终端、输出、历史与 Snippets。RDP 内容区和对应右键不提供终端工具或 SFTP 动作；顶部 SFTP 独立工作区入口保留，其列表仅接受 SSH。远程 Windows 的画面颜色由远程系统决定，TermDesk 主题只改变外层界面。
- 常规流程不添加教学副标题、“暂无凭据”等文案；读取状态、连接错误和服务器身份确认按现有设计处理。

## 现有 SSH 的兼容边界

| 范围 | 当前代码 | 建议处理 |
| --- | --- | --- |
| 主机配置 | `shared/model.ts` 只允许 SSH 字段，解析会剔除未知字段 | 增加可选协议及域；旧配置缺省 SSH，保持 Workspace 版本兼容 |
| 快速连接 | `matchesQuickConnect` 主要匹配地址、端口、账号 | 显式 SSH 输入只匹配 SSH；新地址仍默认 SSH，RDP 必须明确选择，不能按端口或 Windows 图标猜协议 |
| 连接与画面 | `ConnectionView.vue`、`main/ssh.ts` 专用于终端/SSH | 由标签按协议选择 SSH 或 RDP 视图；RDP 使用独立服务和消息类型 |
| 凭据绑定 | `main/vault.ts` 端点摘要未包含协议 | SSH 保留原摘要算法；RDP 使用协议前缀及域，禁止把同地址/端口的两种身份混用；RDP 只选择密码凭据 |
| 凭据草稿 | 前端凭据身份比较及旧凭据可用条件目前只有 SSH 端点字段 | 协议、域变化也使选择失效，避免切到 RDP 后继续使用 SSH 的旧选择 |
| 文件管理 | App 将已连接会话及全部主机传给 FileManager | 主机列表、连接列表、右键动作和主进程都只允许 SSH 进入 SFTP |
| 图标 | 自动系统识别使用 SSH 连接读取系统信息 | RDP 使用 Windows/桌面图标，不触发 Linux/SSH 探测，也不读取 SSH 的同端点缓存 |
| 键鼠与焦点 | App 有全局连接切换快捷键 | 桌面获得焦点时优先分派远端键鼠；发送 Ctrl+Alt+Del 等组合键使用工具栏；切换标签、失焦和锁定时释放按键 |
| 关闭与退出 | 连接清理、窗口资源和退出排空目前只管理 SSH/SFTP | 同时管理 RDP 进程、事件和帧缓冲；关闭一个标签只关闭其连接，保持已确认的直接断开行为 |
| 主密码锁定 | 拒绝新业务操作，保留已有 SSH/SFTP | 保留已建立 RDP，遮挡桌面、停止新输入和剪贴板操作；证书确认与连接授权也受锁定状态约束 |

开源后端的画面解码及网络拟放在独立进程；帧传递需有尺寸上限、队列上限、合并与背压，隐藏标签减少绘制。Windows 原生控件则优先由受控原生宿主直接呈现，避免默认把其桌面抓图后再送 Canvas。两条路径均须通过并发性能测试，不能提前保证完全不影响 SSH。

辅助进程纳入所属 WindowContext，IPC 同时校验发送窗口、主框架、会话归属和锁定版本。主框架导航、渲染崩溃、标签关闭及应用退出均回收对应资源；独立窗口最后一个标签的关闭也需要协议分派。主进程只启动包内固定路径的辅助程序，不向 Renderer 提供任意可执行路径或通用进程执行接口。

## 内核比较

| 方案 | 适合程度 | 主要代价 |
| --- | --- | --- |
| Windows 系统 RDP 控件 + 自有原生宿主 | 当前 Windows 跨洋场景优先验证；公开 UDP 速率控制及硬件解码接口，使用系统协议栈 | 仅 Windows；Electron 需原生桥接，标签切换、输入焦点、DPI、模态遮挡及锁屏均需原型验收 |
| FreeRDP 原生库 + 本地辅助进程 + 标签内绘图 | 开源候选及 Mac 后端候选；原生库与图形能力完整，直连 UDP 仍需重点验证 | C/C++ 及原生依赖、双平台构建和桥接维护；3.33.0 新增直连 UDP 明确标为实验性，不能直接当成熟弱网能力 |
| IronRDP 原生库 + 同等桥接与绘图 | 同场景对比候选；协议与 UI 解耦，便于嵌入 | 当前主线可选可靠 UDP2 有支持范围与断线边界；不能把主线能力等同于已发布依赖或成熟弱网体验 |
| IronRDP WebAssembly + 本地代理 | 浏览器内渲染可行，但不比原生库路径简单 | 官方客户端需要 RDCleanPath 握手和代理端 TLS，并非简单 WebSocket 转发；凭据与现有主进程边界也需重新设计 |
| 抓取外部 mstsc / Windows App 窗口再嵌套 | 不作为主线 | 不等同于原生控件宿主，外部窗口生命周期、版本、DPI 和焦点难以可靠管理 |

IronRDP 为 MIT / Apache-2.0 双许可；FreeRDP 为 Apache-2.0。发布时仍须对实际启用的编解码器、原生依赖及对应许可证逐项核对。

## Windows 跨洋弱网的比较结论

该场景的优先级是：输入响应和不积压、丢包/抖动后的恢复、实际 UDP 可用性、带宽效率，然后才是高帧率与最高画质。微软的多传输协议专门用旁路可靠/有损 UDP 分担不同 RDP 内容，目标包括改善 WAN 体验。Windows 10 与 Server 2019 在官方 UDP 协议适用范围内；实际版本、策略和网络仍决定协商结果。[多传输协议](https://learn.microsoft.com/en-us/openspecs/windows_protocols/ms-rdpemt/5aa61c5c-e864-4ec6-bd80-e1df51555a48)、[产品支持与版本行为](https://learn.microsoft.com/en-us/openspecs/windows_protocols/ms-rdpeudp/cb93d5bf-25d1-4780-b58b-54c5579902d3)

| 内核 | 当前可核实的弱网相关事实 | 对本场景的判断 |
| --- | --- | --- |
| 微软系统控件 | `UseURCP` 为 UDP 连接提供通用速率控制，官方建议 UDP 在用时开启；`EnableHardwareMode` 请求硬件辅助解码。是否启用取决于运行系统、控件接口、硬件与协商，不能保证每台机器都硬解 | Windows 优先做原型；减少自行维护 RDP 传输与解码栈的范围，但嵌入质量仍需验收 |
| FreeRDP | 3.33.0（2026-11-02）发布说明新增 **experimental** 直连 UDP，明确不包括 Gateway；3.33.1 已包含实际客户端 UDP 数据链路，但 `WITH_RDPEUDP` 为实验性构建选项且默认关闭，并要求 OpenSSL | 开源候选优先比较；必须核对实际二进制构建，不能只开运行参数就假设有 UDP。近期新增传输需做长时间高延迟、丢包与回退测试 |
| IronRDP | 当前 `master` 的可选 `udp` 支持直连增强安全连接的可靠 UDP2，迁移选定动态通道；不支持旧 UDP 数据路径及有损 UDP-L。迁移前失败可退 TCP，迁移后侧带失败会结束连接并靠重连恢复 | 不作为弱网第一版优先内核；要分别验证发布版本、服务端兼容、抖动下重连频率，不能因支持 UDP2 就推断更抗丢包 |

依据：[微软控件扩展属性](https://learn.microsoft.com/en-us/windows/win32/termserv/imsrdpextendedsettings-property)、[FreeRDP 3.33.0](https://github.com/FreeRDP/FreeRDP/releases/tag/3.33.0)、[FreeRDP 3.33.1 构建开关](https://github.com/FreeRDP/FreeRDP/blob/3.33.1/cmake/ConfigOptions.cmake)、[FreeRDP 3.33.1 客户端多传输实现](https://github.com/FreeRDP/FreeRDP/blob/3.33.1/libfreerdp/core/multitransport.c)、[IronRDP 核查时的客户端说明](https://github.com/Devolutions/IronRDP/blob/6457c5fd28259182a151aeffb892fdc3b24b3f24/crates/ironrdp-client/README.md)。这些是能力核查，没有同线路实测，不能据此给出“快多少”的数值。

可靠 UDP 仍可能需要等待重传，不能把“支持 UDP”理解为“丢包时不等待”。同样，UDP 被防火墙、NAT 或 TCP 隧道阻断时，其优势用不上。建议默认允许自动选择 UDP/TCP，保留 TCP 兼容模式并记录实际传输状态；UDP 路线异常时不能一味强制 UDP。[微软传输选择策略](https://learn.microsoft.com/en-us/windows/client-management/mdm/policy-csp-admx-terminalserver#ts_select_transport)

网络往返延迟无法由换内核消除。例如线路 RTT 若为 200ms，一次需要服务器响应的输入，仅网络往返就约 0.2 秒；应避免在其上叠加画面积压、重复复制和阻塞输入。建议先以单屏 1080p 测输入/滚动，再扩到 2K/4K；网络自动检测、缓存、减少壁纸/动画及非必要设备重定向都应纳入对照。低带宽不默认强制最高画质或整屏视频编码，具体参数由测试后确定。[微软性能调优](https://learn.microsoft.com/en-us/windows-server/administration/performance-tuning/role/remote-desktop/session-hosts#client-experience-settings)

Windows 原生嵌入是独立的验收门槛：Electron 页面不直接承载 ActiveX，要用自有 COM 宿主及受控原生子窗口。需同步标签区域、工具栏显隐、窗口/侧栏尺寸和 DPI；不能依赖 DOM `z-index` 遮挡原生窗口。不同 DPI awareness 的父子窗口可能出现失败或 DPI 重置，不能把外部客户端 `SetParent` 当通用解决方案。[原生调用接口](https://learn.microsoft.com/en-us/windows/win32/termserv/calling-non-scriptable-interfaces)、[SetParent 限制](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-setparent)

原生子窗口的键鼠消息不经过 Chromium DOM，需将真实活动送入现有闲置锁定流程，主进程验证所属窗口和状态；锁屏须同步隐藏/禁用原生桌面、释放按键，保留既有连接。不能只加 Vue 遮罩或只依赖 renderer 的活动事件。部署时预检系统 CLSID/接口，不把复制系统 DLL 或 Windows App 的二进制视为默认授权。[子窗口消息规则](https://learn.microsoft.com/en-us/windows/win32/winmsg/window-features)、[控件要求](https://learn.microsoft.com/en-us/windows/win32/termserv/msrdpclient10notsafeforscripting)

## 流畅度判断与验证标准

截至 2026-11-17 检查的 IronRDP 官方仓库文档（`master`，不是已经锁定的发布依赖），其图形管线支持 AVC420、AVC444 / AVC444v2；客户端提供局部桌面更新，具备减少无效更新的基础。Windows 默认通过 Media Foundation 使用系统 H.264 解码器，其他平台默认可选路径是启用 `openh264` 后使用随源码构建的 OpenH264 软件解码器，也允许接入自定义解码器。不能据此声称 macOS 已有现成 VideoToolbox 硬解，或每台 Windows 都实际使用硬件解码。[客户端文档](https://github.com/Devolutions/IronRDP/blob/master/crates/ironrdp-client/README.md)、[桌面更新实现](https://github.com/Devolutions/IronRDP/blob/master/crates/ironrdp-client/src/rdp.rs)

IronRDP 官方 Viewer 使用 softbuffer，明确是无 GPU 加速的可移植客户端。这是该 Viewer 的实现选择，不代表协议库无法接 GPU，也不能把它当作 TermDesk 最终渲染方案。[Viewer 说明](https://github.com/Devolutions/IronRDP/blob/master/crates/ironrdp-viewer/README.md)

FreeRDP 3.33.1 的官方发布说明列出 Apple VideoToolbox H.264 编解码支持，因此值得优先验证 Mac 的硬解路径。该能力仍需在我们选定的构建选项、机器、RDP 协商结果及嵌入桥接中确认；目前不能断言它一定比 IronRDP 或微软客户端更快。[FreeRDP 发布说明](https://www.freerdp.com/2026/11/10/3_33_1-release)

本项目尚无同条件引擎对比及真实跨洋性能验收，也未找到可直接用于本场景的官方同机、同网络、同分辨率端到端对比；已有回环和用户连接测试不代替这些结果。Rust 语言、编解码器支持列表或某个原生 Viewer 的单独表现都不能作为“丝滑”的保证。最终应比较输入响应、帧稳定性、文字清晰度与资源占用。

绘图方案不能预先固定为每帧整屏 RGBA 经 JSON / Base64 传递再 `putImageData`。例如 4K RGBA 一帧约 33.2 MB，60 帧/秒时仅一次整屏复制约为 1.99 GB/秒（工程估算，不是实测）。需要验证局部更新、二进制传输、队列背压、减少像素转换和 GPU 绘制的组合；共享纹理/零拷贝只作为待验证方向，不作为已具备能力。

性能原型的比较条件与验收方向：

| 项目 | 方案 |
| --- | --- |
| 对比环境 | 主要在同一 Windows 客户端连接同一 Server 2019 / Windows 10 主机、账号、分辨率、缩放和可比编解码策略；Mac 作为独立平台验证，微软独立 mstsc 作体验基准 |
| 实际嵌入 | 微软控件使用原生宿主，FreeRDP / IronRDP 使用各自适合的绘图路径；固定相同场景，记录是否硬解、实际传输和回退；不能只比较独立客户端，也不强迫微软控件经过 Canvas |
| 分辨率与网络 | 单屏 1080p 起步，再比较 2K / 4K；保留 LAN 对照，分别测试高 RTT、带宽不足、抖动、随机/突发丢包、UDP 被阻断和断网恢复；真实跨洋线路是最后验收条件 |
| 活跃场景 | 文字编辑、拖动窗口、长页面滚动、1080p 视频；连续运行至少 30 分钟，并同时保留 SSH 输入与 SFTP 场景 |
| 测量 | 输入到呈现延迟 p50 / p95、帧时间 p95 / p99、卡顿和积压、实际呈现 FPS、CPU / GPU / 内存 / 带宽、文字清晰度及后台 SSH 响应 |
| 体验目标 | 弱网优先不积压、可持续输入和稳定恢复；在服务端与网络允许时再向活跃滚动/拖窗接近 60Hz 的稳定呈现靠拢，静态桌面不以持续 60 FPS 为要求 |

以上是完整性能验收计划。当前只完成独立原型的定向检查，Windows 与真实跨洋条件尚未执行；后续据实测调整绘图路径及参数，不提前给出性能承诺。

## 认证和连接范围

首期验证普通本地账号/域账号密码、NLA、TLS 证书、显示与鼠标键盘、重连、固定分辨率加本地缩放。独立原型现已实现文本/文件剪贴板和受控拖入、文件条拖出，范围与未验收项见 [输入与文件互通](RDP_INTERACTION.md)。音频、设备/磁盘重定向、RemoteApp、RD Gateway 和复杂企业身份认证仍放在后续范围评估。

IronRDP 当前客户端文档说明其历史默认配置不强制验证对端证书，接入必须显式启用严格校验。自签名证书可通过独立 RDP 证书指纹确认和保存流程处理，不能复用或覆盖 SSH known-hosts。密码只经主进程解密后交给辅助进程，不放入命令行、日志或主机 JSON。

证书确认回调的能力取决于实际选择的 TLS 后端，不能把 IronRDP 的历史配置误写为 Rustls 自身默认关闭校验。Mac 的文本剪贴板、输入法及动态 resize 也必须单独验证，不能从协议库接口存在推断原生集成已完成。辅助程序需要分别完成 Mac/Windows 的原生构建，并核对实际启用的加密提供器和编解码依赖。

远端需开启 RDP、允许目标账号登录且端口可达。Windows 专业版、企业版、教育版及 Server 可作为被连接主机，Home 不能充当系统自带 RDP 服务端。多标签是否得到独立桌面由远端 Windows 的版本、授权及会话策略决定，不能沿用“每个 SSH 标签就是独立 Shell”的假设。

## 实施前验证

1. 用隔离配置先验证 Windows 微软控件原生宿主，和 FreeRDP 做同条件对照，IronRDP 保留候选；以真实目标 Windows 版本及弱网为验收条件。Mac 后端另行验证。同时检查普通/域账号、NLA、自签和变化证书、键鼠、中文与分辨率。
2. 验证旧 SSH 主机/密码/密钥的读取、重连与绑定完全兼容，SFTP 不能误接 RDP。
3. SSH 与 RDP 同时运行，覆盖标签切换、焦点、锁屏、远程断线、辅助进程退出及正常关闭。
4. 再验证 macOS arm64、Windows x64 的原生构建、许可文件和包内资源，避免临时下载或依赖用户安装系统 RDP 客户端。

独立原型已构建 Mac 内核并执行本机合成 RDP 协议检查；没有访问用户的真实 Windows 主机或验证实际跨洋/并发性能。下面的旧设计图仍仅为界面示意，不是运行验收图。

设计稿已用独立浏览器检查深浅两种外观、375/768/1024/1440 宽度下的三个场景（桌面原型等比预览）、地址和端口布局、选择凭据后隐藏账号，以及在 SSH/RDP 场景间切换时保留模拟输入/选择状态。工具栏另外检查初始隐藏、点击展开/收起、收起后不占空间、无悬停展开、切回后保留状态及 SSH 开关独立；没有浏览器脚本错误。这些是原型界面检查，不是应用运行或 RDP 协议验收。

## 一手资料

- [IronRDP 项目与许可](https://github.com/Devolutions/IronRDP)
- [IronRDP 客户端库、功能与证书策略](https://github.com/Devolutions/IronRDP/blob/master/crates/ironrdp-client/README.md)
- [IronRDP 架构与 WebAssembly 边界](https://github.com/Devolutions/IronRDP/blob/master/ARCHITECTURE.md)
- [FreeRDP 项目与许可](https://github.com/FreeRDP/FreeRDP)
- [微软：启用远程桌面、版本与 NLA 条件](https://learn.microsoft.com/en-us/windows-server/remote/remote-desktop-services/remotepc/remote-desktop-allow-access)
