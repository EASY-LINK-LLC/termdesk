# RDP 原型的模拟链路检查

这是只使用 Node 内建模块的 **应用层** TCP/UDP 代理。无需管理员权限，不修改系统网卡、路由、防火墙或现有用户数据。只监听 `127.0.0.1`，默认只允许 loopback 目标；连接外部测试主机必须显式添加 `--allow-remote`，并另有目标授权。

## 使用

从 TermDesk 项目根目录运行。先准备获准测试的服务端，再在一个终端运行代理。以下目标仅为本机示例，不会自行启动或扫描远程服务：

```bash
node prototypes/rdp/testing/weaknet.mjs --target-host 127.0.0.1 --target-port 3389 --listen-port 13389 --transport both --rtt-ms 250 --jitter-ms 20 --mbps 5 --udp-loss-percent 1 --udp-burst-length 3 --seed 7
```

原型随后连接 `127.0.0.1:13389`。命令行不接收密码或其他认证信息。控制命令逐行输入：

- `status`：输出队列/连接/丢包等计数，不输出载荷、账号或密码。
- `pause` / `resume`：暂停/恢复传输。TCP 上游会施加背压；暂停期间到达的 UDP 数据报被拒绝计数。
- `disconnect`：断开当前连接，保留监听器，供测试手动重连。
- `quit`、Ctrl+C 或 stdin EOF：关闭监听、连接、UDP 流和计时器。

每条 TCP 连接/UDP 流的两个方向各自限速；该数值不是多个连接共享的全局链路带宽。`rtt-ms` 各分一半注入两个方向；`jitter-ms` 是每个方向的随机等待范围。`udp-loss-percent` 是长期目标丢包比例；`udp-burst-length` 设固定连续丢包长度，工具据此校正突发开始概率。有限样本的实际丢包比例会波动；状态中保留实际计数。种子控制相同数据报序列下的随机决定，不能保证系统调度/实网结果完全一致。

默认上限为 16 个 TCP 连接、16 个 UDP 流、每方向队列 1 MiB、全局 16 MiB、每方向 UDP 队列 256 包。TCP 高水位暂停读取，硬上限到达时关闭该会话；UDP 溢出丢弃并计数。UDP 流闲置 30 秒回收。上限、速率及延迟均校验，不接受无限值。

## 能证明什么

```bash
node --test prototypes/rdp/testing/weaknet.check.mjs
```

测试使用真实 loopback socket 和合成字节/数据报，检查 TCP 完整性与顺序、延迟/限速门禁、暂停恢复、强制断线、可复现的 UDP 丢包决定、资源上限与清理。测试中的耗时只是 **代理链路观测**，不是 RDP 的输入延迟、画面 FPS 或跨洋性能。

该工具不能替代包级网络仿真：

- **TCP 从不丢弃流中字节。** 丢弃字节会破坏 TLS/RDP，而非模拟 TCP 丢包重传。此代理不能模拟内核 TCP 的拥塞窗口、ACK、重传和队头阻塞。
- UDP 只处理真正经过此监听端口的数据报；RDP 多传输协商可能让客户端连到另一个地址或端口，从而绕过代理。必须根据实际诊断/抓包确认，不能仅因开启 `--transport both` 就宣布 RDP 使用了受控 UDP。
- 目标证书按真实目标验证。把客户端目标改成 loopback 可能产生主机名不匹配；不要关闭证书验证来掩盖问题。正式内核对比优先使用可控网络层整形，以保留原始目标名称及传输路径。
- 调度、读块大小和用户态复制会影响结果。此工具不等同于 netem、Windows 网络模拟器或真实跨洋链路，也不提供物理网络 RTT 测量。

本轮没有获准的真实 Windows 远端，真实线路验收保留到后续。模板中的未知指标保持 `null`，禁止以代理 RTT 参数代填实测 RDP 延迟。

## 真实 FreeRDP 协议的小块更新检查

Mac helper 构建完成后可运行：

```bash
python3 prototypes/rdp/testing/rdp-loopback-weaknet.py
```

脚本复用 Mac helper 和 FreeRDP 3.33.1 库，将合成 RDP peer 编译到本目录 `.cache/`。每档新建临时目录、随机密码和一次性证书，只连接 loopback；核对证书 SHA256 指纹后明确批准一次，经过真实 NLA、RDP BitmapUpdate、helper 二进制帧与 ACK。不读取现有主机或凭据。各阶段有超时，退出时回收三个进程、监听、计时器和临时秘密文件。

2026-11-17 检查结果见 [rdp-loopback-weaknet-result.json](rdp-loopback-weaknet-result.json)：每档 4 秒、20Hz、80 次 **16×16 非压缩 bitmap** 更新，桌面为 320×240。四档均观察到全部 80 个唯一像素标记，最终最新像素恢复，无意外断线或不完整帧；helper 在途帧上限为 1，所有收到的帧都已 ACK，代理队列排空并完成清理。

| 配置的应用层条件 | helper 帧接收间隔 p95 | 说明 |
| --- | --- | --- |
| baseline：0ms / 1000Mbps | 57.133ms | 没有额外 RTT/抖动，仍包含系统及脚本调度 |
| RTT 250ms、单向抖动 ±20ms、5Mbps | 81.141ms | TCP-only，按每流每方向 pacing |
| RTT 350ms、单向抖动 ±30ms、2Mbps | 96.162ms | TCP-only，按每流每方向 pacing |
| 250ms 档暂停 0.6 秒后恢复 | 86.878ms | 最大接收间隔 648.387ms；最终像素恢复，未触发断线 |

这表中的间隔仅统计含合成更新标记的 helper 帧，时间取同一个 Python 进程的接收时钟，**不是输入延迟或输入到光子延迟**。未用 peer 的另一个进程时钟直接相减；`inputToPhotonLatencyMs` 保持 `null`。ACK 由脚本验证后立即发送，并没有经过 Electron/Canvas 的实际呈现。

该结果证明真实 FreeRDP/NLA/小块 bitmap 链路在这些应用层等待条件下持续可用、ACK 背压及暂停后基底可恢复；**不能证明 1080p/全屏滚动/视频的流畅度、UDP 抗丢包、Windows 微软控件或真实跨洋表现**。后续仍需原生 Windows 与真实线路验收。

## Windows 真实验收记录

使用相同 Windows 客户端、同一 Server 2019 / Windows 10 目标和账号，先比较系统独立 `mstsc` 与 TermDesk 原生控件宿主，再比较选定的 FreeRDP 构建。记录系统/控件/内核版本及实际协商的 TCP/UDP、编解码器、硬解状态；不在记录中保存主机地址或账号。

先覆盖单屏 1080p，再扩到 2K/4K；先分项改变 RTT、带宽、抖动、随机/突发丢包，再做典型组合。建议测试档位为 RTT 150/250/350ms、带宽 2/5/10Mbps、抖动 0/20/50ms、丢包 0/0.5/1/3%，这些是待测条件，**不是对用户线路的测量**。包级整形工具只在获准隔离环境配置，不修改日常网络。

每档做文字编辑、拖窗、长页面滚动、视频和持续 30 分钟运行；同时保留一个 SSH 输入场景。记录输入到呈现延迟 p50/p95（注明测量方法）、帧时间 p95/p99、明显停顿/重连、带宽和 CPU/GPU/内存。原生嵌入额外检查焦点、快捷键释放、DPI、连接成功后工具栏自动展开、标签切换和锁屏遮挡。记录实际 UDP 阻断后的回退/重连，不假定所有内核都无缝回退。

可复制 [result-template.json](result-template.json) 后填写；不要把空值解释为 0 或测试通过。
