# macOS FreeRDP 原型

这是独立 RDP 原型的 macOS arm64 helper，不属于正式 TermDesk 发布包。不会创建独立 FreeRDP 窗口，不读取 TermDesk 的主机、主密码或凭据库。

macOS 不支持用另一进程的 `NSView*` 直接挂子视图，因此本原型使用 headless FreeRDP 3.33.1、软件 GDI 帧缓冲和二进制脏矩形输出，由 Electron 页面 Canvas 呈现。`parentHandle`/`rect` 不用于跨进程原生嵌入。软件 GDI/Canvas 不是最终 GPU 渲染方案。

## 构建

```bash
bash prototypes/rdp/native/macos/build.sh
```

需要本机 Command Line Tools、Python 3.12+、现有 OpenSSL 3 和 pkg-config。可以用 `TERMDESK_RDP_OPENSSL_DIR` 指向现有 OpenSSL 前缀；默认 `/opt/homebrew/opt/openssl@3`。本机已有 Jansson 被 FreeRDP 检测并链接，构建脚本会将实际非系统动态库依赖一起收集。

CMake 3.31.8 官方二进制与 FreeRDP 3.33.1 源码下载到 `.cache/`，按固定 SHA256 校验；CMake hash 已与官方发布校验文件比对。不执行全局 brew 安装，不将构建缓存或产物混入正式 `release/`。

输出为 `out/termdesk-freerdp`、`out/lib/*.dylib` 及依赖许可证。运行库使用相对加载路径并进行本地 ad-hoc 签名；这不等同正式签名、公证或通用分发验收。复制整个 `out/` 时必须保留 `lib/` 和许可证。

构建启用实验性 direct UDP 和 Apple VideoToolbox H.264 后端。NTLM 所需 MD4/RC4 使用 WinPR 内置实现，避免依赖外部 OpenSSL legacy provider。保留 RDP8 所需 rdpdr/fake-rdpsnd 协议通道，启用由主进程明确授权的 CLIPRDR 文本与文件互通；不启用本地磁盘/Home、打印机、串口、智能卡、音频采集或音频播放。未验证 VideoToolbox 是否实际使用硬件解码，未声称有 GPU 呈现。FreeRDP 3.33 的通道通过 `LoadChannels` 回调加载，不能只在 `PreConnect` 中加载后被重载过程清空。

## 进程协议

一个 helper 只处理一个会话。stdin 为每行一个 JSON 对象；stdout 仅用于以下二进制 envelope，日志流向 stderr：

1. `uint32BE headerLength`，最大 64KiB。
2. UTF-8 JSON header，必有 `type`、`bytes`。
3. 紧接 `bytes` 个原始负载字节，普通事件为零。

主命令：

- `connect {host,port,username,domain,password,width,height,network:'auto'|'tcp',visible?,focused?}`。默认不可见且不聚焦，尺寸范围 200×200 到 3840×2160，不持久化密码。
- `bounds {rect,visible,focused}`、`suspend {locked}`、`release-input`、`disconnect`。
- `input {kind:'key',scanCode,down,extended}` 和 `input {kind:'pointer',x,y,flags}`；flags 使用 FreeRDP 普通鼠标标志。水平滚轮仅在服务器协商的 `FreeRDP_HasHorizontalWheel` 为真时发送，否则丢弃该水平滚轮事件；普通竖向滚轮不受此条件影响。
- `input {kind:'text',text}` 提交 Unicode 文本；`key {action:'ctrl-alt-del'|'paste'}` 发送原子组合键。
- `frame-ack {seq}`；`resize {width,height}` 本轮只触发当前尺寸全量刷新，页面本地缩放，不动态改变远端桌面。
- `certificate-decision {fingerprint,accept}`。

另有 `clipboard-enable`、`clipboard-set`、`clipboard-copy-intent`、`clipboard-files-request` 和 `clipboard-cancel`。字段与回复以 [helper.mm](helper.mm) 和 [clipboard_bridge.hpp](clipboard_bridge.hpp) 为准；操作规则与授权边界见 [输入与文件互通](../../../../docs/RDP_INTERACTION.md)。

画面事件为 `frame {seq,rect:{x,y,width,height},width:desktopWidth,height:desktopHeight,stride:rect.width*4,format:'rgba',bytes:n}`，负载是该矩形逐行紧密排列的 RGBA。最多一帧在途，收到准确 ACK 后发送累积脏区；保留完整 GDI 基底，不丢弃任意增量。隐藏/锁定不发送画面，恢复首帧全量，失焦/隐藏/锁定释放已按住输入。远端尺寸改变后的首帧全量。

`ready.rendering='frames'`、`rendererKind='software-gdi-canvas'` 表示实现能力。`state` 为 connecting/connected/closed/error。connected 仅在 GDI 初始化与 RDP activation 完成后发送。`transport` 的 actual 从公开 tunnel-state API 得到，UDP tunnel ready 才为 `tcp+udp`；none/pending 时当前为 `tcp`，并另报 udpState。RTT 保持 null。启用 auto 或声明 capabilities 不代表成功协商 UDP/H.264。

证书优先使用 FreeRDP 证书链/主机名验证。需要人工信任时只发送 `certificate {fingerprint,changed}`，helper 不自行接受；30 秒内收到准确 fingerprint 的 accept 才对本会话接受。主进程按独立持久信任库核对地址、端口和 SHA256，仅已确认且指纹相同的连接自动回复；首次/变化需用户确认并成功保存后回复。拒绝、超时或 EOF 均失败。每个连接使用独立临时 FreeRDP 配置目录，正常结束删除；不读取用户已有 FreeRDP 信任库。信任库位置和行为见 [原型说明](../../README.md)。

## 隔离检查

```bash
python3 prototypes/rdp/native/macos/tests/smoke.py
```

检查二进制 envelope、ACK、脏区完整基底、隐藏/锁定恢复和 EOF；再临时生成随机密码、证书与 SAM，使用真实 FreeRDP peer 在 `127.0.0.1` 临时端口验证证书拒绝、明确同意后 NLA/NTLM 认证、BitmapUpdate 已知像素、命令触发更新、键鼠按下/释放及错误密码拒绝。测试数据只在临时目录，结束删除。不会连接用户主机。系统必须允许本机回环监听与连接。

测试 fixture 源是 `tests/fixture-server.mm`，编译后位于 `.cache/fixture-server`：

```text
fixture-server /绝对路径/临时fixture.json
```

config 包含 `{directory,key,cert,password,timeoutSeconds?}`，证书/key 由测试运行时临时生成；username/domain 固定为 `fixture`。timeoutSeconds 默认 15，上限 90。只绑定 `127.0.0.1:0`，stdout JSONL 首条为 `{type:'listening',port}`。

首次画面后，可通过 stdin JSONL 发送 `{type:'update',seq:N}`；生成 16×16 实际 BitmapUpdate，颜色 red=N&255、green=(N>>8)&255、blue=173。stdout `update-sent` 包含 seq、rect、颜色、ok 和字符串 sentNs。sentNs 使用 C++ steady_clock，不经时钟核对不得直接当作跨进程绝对延迟。fixture 支持由测试驱动 20Hz 更新；它是合成小矩形，不是 Windows 桌面、UDP 或跨洋性能验收。

中文/emoji Unicode 输入、双向文本及文件剪贴板已通过真实 loopback CLIPRDR 检查；`tests/clipboard-smoke.py` 使用合成文件校验分块内容，命名隔离剪贴板检查见 `tests/pasteboard.check.cjs`。用户已在 Mac 原型反馈复制粘贴成功，但没有逐项确认全部方向、输入法、快捷键及 Finder 拖放；完整平台/目标版本矩阵、实际 UDP、H.264、弱网重连与正式打包仍待验收。动态分辨率和音频尚未实现。首次回环使用 TCP，不能据此推断跨洋速度。完整互通协议与限制见 [输入与文件互通](../../../../docs/RDP_INTERACTION.md)。

官方参考：[FreeRDP 固定版本](https://github.com/FreeRDP/FreeRDP/tree/3.33.1)、[客户端 GDI 示例](https://github.com/FreeRDP/FreeRDP/blob/3.33.1/client/Sample/tf_freerdp.c)、[公开 UDP tunnel-state API](https://github.com/FreeRDP/FreeRDP/blob/3.33.1/include/freerdp/multitransport.h)。
