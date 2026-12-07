# TermDesk

macOS 和 Windows 上的本地桌面客户端，支持 SSH 终端、SFTP 文件传输、RDP 远程桌面和串口连接。主机与凭据保存在本机加密工作区，可使用主密码或 YubiKey 解锁。

## 启动

在项目根目录运行以下命令。macOS 也可以双击 `start-termdesk.command`。

```sh
npm ci
npm run dev
```

## GitHub 自动构建与安装

推送到 `main`、`master` 或推送 `v` 开头的标签，GitHub Actions 会分别构建 macOS ARM64 和 Windows x64。工作流进入默认分支后，也可以在 **Actions → Build TermDesk → Run workflow** 手动触发。

构建成功后，打开该次运行的 **Artifacts**，下载对应平台的 ZIP。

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
