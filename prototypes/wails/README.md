# TermDesk Lab · Go + Wails 技术验证

基线为 Electron 版本 `e25c3f7`。本目录提供独立实验入口，原来的 `npm run dev` 和 `npm run package:all` 继续使用 Electron。正式迁移的验收目标仍是保持全部功能、布局和操作方式。此原型仅供验证，不可用于日常工作。

## 试用

打开 `TermDesk Lab.app` 或 `TermDeskLab.exe`，选择「使用主密码创建」，输入至少 8 个字符的临时测试口令。工作区只存在于当前进程的内存中，退出即清空。请勿输入真实密码、主机或密钥。

双击「SSH 本机回显测试」，保持 `lab.invalid`、端口 22、用户 `lab` 不变，选择密码登录，测试口令为 `lab`。会话在同一进程里完成 SSH 协商、主机公钥校验和密码验证。服务端只回显数据，不打开监听端口或执行终端命令。其他目的地址会被拒绝。未迁移的运维操作会显示不可用。

## 构建

在仓库根目录操作。使用已有前端依赖或先执行 `npm ci`，Go 工具链见本目录 go.mod。Wails 运行时通过 Go 模块引入，无需全局安装 CLI。Mac 用 Apple Silicon 构建。若尚未准备 FreeRDP 原生组件，先按 [Mac 后端说明](../rdp/native/macos/README.md) 构建。

```sh
node prototypes/wails/build.mjs darwin
node prototypes/wails/check.mjs
node prototypes/wails/build.mjs win32
```

以上两次构建共用临时前端产物，按顺序执行。Windows 可在 Mac 上交叉编译，在装有 WebView2 的 Windows x64 机器上运行 `node prototypes/wails/check.mjs` 才能检验 Windows 桌面行为。运行文件位于 `release/wails/mac-arm64/` 和 `release/wails/windows-x64/`。Mac 使用本地临时签名，Windows 未签名。此入口不会安装服务或覆盖正式应用。

## 工作原理与边界

- Vite 直接编译原来的 `src/renderer` 和 `src/preload/index.ts`，仅在实验构建里把 Electron 模块指向 `transport.js`，把拖动区域转换为 Wails 样式。前端继续使用 `window.termdesk`。保留接口并不代表每项业务已实现。Go 仅处理 `bridge.go` 列出的通道，拒绝其余请求。
- 手动锁屏和闲置锁定会清除解密密钥并结束实验会话。系统锁屏、休眠和多窗口同步尚未迁移。Windows 暂用系统标题栏。保留 Electron 版本作为两端界面的比对基准。
- 加密工作区仅验证密码模式下的 v1 快照和主机文档。实验程序没有正式数据库读写入口。互操作测试只在临时目录调用项目现有 SQLCipher 助手，分别创建源库和目标库。禁止将单文档实验写入逻辑用于真实多文档库。
- SSH 保留 32 KiB 分块和 256/128 KiB 暂停、恢复阈值。终端输入按会话串行发送，输出由原有 xterm 写入回调确认。实验通道只支持回显主机，未开放真实主机、跳板或 SFTP。
- Mac 的自动检查使用已有 FreeRDP 助手的 `--self-test`，将 8×6 合成帧经 Go 和 WebView 交给现有 DirtyRectPresenter 并核对像素。未建立远程 RDP 会话。Windows 包未集成 RDP 控件或 YubiKey 服务。

## 验证记录（2026-12-16）

| 检查 | 结果与限制 |
|---|---|
| Apple Silicon 原生窗口 | 通过原有 Vue 创建表单、主机卡片、SSH 登录、xterm 回显、手动锁定和解锁。已获得原生窗口句柄。未逐页做像素比对 |
| WKWebView 数据通道 | 两次 320 KiB 内存 SSH 回显至终端出现结束标记分别为 149、153 ms，核对了数据顺序。该数字包含轮询等待，不能推算真实网络吞吐或按键延迟 |
| Go 并发与锁定 | 32 路内存 SSH 并发逐字节比对、错误口令、超限、背压、锁定和完整性检查通过。没有同时打开 32 个可视终端 |
| 数据兼容 | Electron 创建的临时数据库中 8 条测试主机经 Go 解密，再由 Go 生成新快照，Electron 能重新解锁并读回相同主机数据 |
| 安全钥匙 | Go SSH 软件模拟签名覆盖触摸、触摸加用户验证标志和缺失触摸拒绝。原有 PIV 软件测试通过。未验证实体设备、PIN、服务安装与取消流程 |
| Windows x64 | PE 架构、交叉编译和 ZIP 校验通过。未在 Windows 运行 |
| 包体积 | Mac ZIP 9.82 MB，展开 22.75 MB，包含 FreeRDP 自测组件。Windows ZIP 4.92 MB，展开 12.69 MB，仅有实验 EXE。缺少完整功能，不代表最终安装包大小 |
| 主进程内存 | 一次 Mac 自测的 /usr/bin/time -l 最大 RSS 201.1 MB，峰值内存占用指标 116.2 MB。未统计独立 WebKit 进程，未与同负载 Electron 对测 |

## 重复测试

```sh
(cd prototypes/wails && go test -race ./... && go vet ./... && go mod verify)
TERMDESK_WAILS_INTEROP=1 ./node_modules/.bin/vitest run prototypes/wails/interop.test.ts
(cd native/security && go test -mod=vendor -run 'Test(PairTouchAndDualEnvelope|SingleRecipient|MultiDeviceSelection|EnrollmentLimitAndLegacyRecipients)$' .)
```

互操作测试由 Vitest 准备临时数据并单独启动 Go 测试，单独执行 go test 时跳过此项。图形检查使用 `--smoke`，由 check.mjs 要求收到明确的完成标记。阶段 1–4 检查窗口和登录，5 检查 Mac 帧，6–10 和 91、101 检查连接与回显，11、111、112 检查锁定和解锁。100 表示完成。

下一步优先在 Windows 真机验证 RDP 窗口嵌入、切换焦点、双向剪贴板，在 Mac 上验证实际分辨率下的帧率和输入延迟。之后再处理实体钥匙、完整数据库兼容、真实 SSH/SFTP、串口、文件拖拽、运维和 VMRack。完成双平台验收前继续保留 Electron 作为正式入口。
