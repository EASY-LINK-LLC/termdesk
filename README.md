# TermDesk

macOS 和 Windows 上的本地桌面客户端，支持 SSH 终端、SFTP 文件传输、RDP 远程桌面和串口连接。主机与凭据保存在本机加密工作区，可使用主密码或 YubiKey 解锁。

## 启动

在项目根目录运行以下命令。macOS 也可以双击 `start-termdesk.command`。

```sh
npm ci
npm run dev
```

默认调试模式支持界面热更新。修改 Electron 主进程或预加载接口后，请完全退出调试实例，再运行 `npm run dev`。需要同时监听这两部分代码时，可运行 `npm run dev -- --watch`。代码更新可能重启应用或重载窗口，中断当前连接。

## GitHub 自动构建与安装

推送到 `main`、`master` 或推送 `v` 开头的标签，GitHub Actions 会分别构建 macOS ARM64 和 Windows x64。工作流进入默认分支后，也可以在 **Actions → Build TermDesk → Run workflow** 手动触发。

发布版本时，将 `package.json` 的版本与标签对应（例如 `0.2.0` 对应 `v0.2.0`），然后推送该标签。两个平台都构建成功后，工作流会把两个 ZIP 发布到 [GitHub Releases](https://github.com/EASY-LINK-LLC/termdesk/releases)。分支构建和手动构建的 ZIP 可在该次 Actions 运行的 **Artifacts** 中下载。

- **macOS（Apple Silicon）**：解压 `TermDesk-<版本>-mac-arm64.zip`，将 `TermDesk.app` 拖入「应用程序」。
- **Windows x64**：解压 `TermDesk-<版本>-windows-x64.zip`，双击其中的 `TermDesk-<版本>-windows-x64-setup.exe`，按安装向导完成安装。

## 开发与打包

| 命令 | 用途 |
| --- | --- |
| `npm test` | 运行自动化测试 |
| `npm run build` | 检查类型并构建桌面应用 |
| `npm run dev:web` | 在浏览器预览界面 |
| `npm run package:mac` / `npm run package:win` | 生成对应平台的安装包 |

首次打包请先准备对应平台的原生组件。[构建与发布说明](docs/RELEASE.md)

[使用指南](docs/USAGE.md) · [项目目录](docs/ARCHITECTURE.md#项目目录) · [全部文档](docs/README.md)
