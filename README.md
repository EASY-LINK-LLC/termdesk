# TermDesk

## 简介

TermDesk 是适用于 macOS 和 Windows 的本地桌面客户端。你可以在同一个窗口中打开 SSH 终端、通过 SFTP 传输文件、连接 Windows 远程桌面，或通过串口调试本地设备。主机配置和登录凭据保存在本机加密工作区。

## 界面截图

### 主机库

![主机库中的分组、主机卡片和新建连接入口](docs/images/readme/host-library.png)

### 密钥管理

![密钥管理页中的密码、YubiKey 和 SSH 密钥分组](docs/images/readme/key-management.png)

### VMRack 服务器

![VMRack 控制台中的云服务器列表和资源管理入口](docs/images/readme/vmrack-servers.png)

### 防火墙模板

![防火墙模板中的 HTTPS 入站规则](docs/images/readme/firewall-templates.png)

## 核心功能

- **SSH 远程连接**　使用密码、私钥或 YubiKey FIDO2 密钥登录远程服务器。首次连接时可核对服务器指纹。
- **SFTP 文件管理**　在左右两栏分别打开本机或远程目录，跨栏拖拽即可传输文件。支持重命名、新建文件夹和修改远程文件权限。
- **RDP 远程桌面**　在独立标签中连接和操作 Windows 远程桌面。Windows 客户端使用 Ctrl+C / Ctrl+V 双向复制文字和文件，不支持直接拖入远程桌面。
- **本地加密工作区**　使用主密码或 YubiKey 解锁本机保存的主机配置和凭据。
- **SSH 运维工具**　在会话中管理 Linux 账户、常用软件和 Docker 容器，查看磁盘占用并调整 Linux 参数。
- **多标签与分屏**　同时打开多个会话，将终端标签水平分屏，便于对照不同服务器的输出。
- **防火墙快捷管理**　查看防火墙状态，管理入站和出站规则，或用保存的模板批量添加规则。
- **串口终端**　连接本地串口设备，按需设置波特率、数据位和校验方式。断线后可在原标签中重连。
- **VMRack 云服务器管理**　查询账户余额、购买云服务器、使用 USDT 充值并查看订单。

## 下载安装

从 [GitHub Releases](https://github.com/EASY-LINK-LLC/termdesk/releases) 下载与你的系统和处理器匹配的 ZIP 包。

| 平台 | 安装包 | 系统要求 |
| --- | --- | --- |
| macOS（Apple Silicon） | `TermDesk-<版本>-mac-arm64.zip` | macOS 12 或更高版本 |
| Windows x64 | `TermDesk-<版本>-windows-x64.zip` | Windows 10 或更高版本 |

### macOS 安装

1. 下载并解压 macOS ARM64 的 ZIP 包。
2. 将 `TermDesk.app` 拖入「应用程序」文件夹。
3. 从「应用程序」打开 TermDesk。

### Windows 安装

1. 下载并解压 Windows x64 的 ZIP 包。
2. 双击其中的 `TermDesk-<版本>-windows-x64-setup.exe`。
3. 确认管理员权限，按安装向导为所有用户安装 TermDesk 和 YubiKey 服务。完成后使用普通用户启动 TermDesk。

## 参考文档

- [TermDesk 使用指南](docs/USAGE.md)
- [Windows 安装](#windows-安装)与[首次启动、建立连接](docs/USAGE.md#启动与首次连接)
- [全部项目文档](docs/README.md)

## 启动

从 0.2.16 起，Windows 和 macOS 桌面版使用 Electron + Node.js。Windows 自带 Chromium，无需安装 WebView2。由 0.2.14 或 0.2.15 切换时，请先备份工作区并退出旧版，使用原系统账号启动后按原方式解锁。

如需从源码启动，在项目根目录运行以下命令。macOS 也可双击 `start-termdesk.command`。

```sh
npm ci
npm run dev
```

调试模式支持界面热更新。修改 Electron 主进程或预加载接口后，需要完全退出并重新启动。开发、测试和打包步骤见[构建与发布说明](docs/RELEASE.md)。
