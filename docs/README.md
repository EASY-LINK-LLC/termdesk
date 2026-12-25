# TermDesk 文档

首次运行请看[项目 README 的启动说明](../README.md#启动)。接手开发可先看[当前交接](handoff.md)，了解最近验证过的内容和待验收事项。

## 使用与功能

- [使用指南](USAGE.md) · 首次连接、主机库、终端标签与平台说明

- [工作区安全](SECURITY.md) · 主密码、YubiKey 解锁、锁屏、备份与恢复
- [团队工作区](TEAM.md) · 授权主机、网关会话、设备登记和专用签署

- [密钥与密码](CREDENTIALS.md) · 主机关联凭据、FIDO2 登录与 Linux 账户初始化
- [SFTP 文件管理](FILES.md) · 双栏浏览、文件传输与远程编辑
- [SSH 运维工具](OPERATIONS.md) · 服务日志、磁盘、容器、网卡与防火墙模板
- [命令片段](SNIPPETS.md) · 保存、管理与填入终端
- [RDP 桌面](RDP.md) · 主机配置、凭据、证书与会话管理
- [RDP 输入与文件互通](RDP_INTERACTION.md) · 键盘、中文输入、剪贴板与文件拖放

## 设计与开发

- [五台 SSH 测试容器](SSH_LAB.md) · 固定端口、systemd、共用登录与重建验收

- [产品设计](DESIGN.md) · 主机库、终端、文件面板的布局与交互约定
- [技术架构](ARCHITECTURE.md) · 项目目录、进程职责、数据存储与会话生命周期
- [RDP 调研与界面草案](RDP_PROPOSAL.md) · 历史选型、界面设计与性能验证依据
- [RDP 原型与原生后端](../prototypes/rdp/README.md) · 独立运行原型、构建平台后端与回环测试

## 发布与交接

- [桌面打包与平台验收](RELEASE.md) · macOS 和 Windows 的构建命令、交付产物与版本记录
- [当前交接](handoff.md) · 最近修改、测试结果与实机验收事项
