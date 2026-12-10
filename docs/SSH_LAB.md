# 四台 SSH 测试容器

从项目根目录执行以下命令，会删除并重新创建四个实验容器，丢弃上轮测试安装的软件、账户、端口和防火墙改动。命令会等待 systemd 就绪，并逐台验收。其他 Docker 项目不受影响。

```sh
tests/fixtures/ssh-lab/rebuild.sh
```

如需同时验证真实的 root 密码登录，执行 `tests/fixtures/ssh-lab/rebuild.sh --login`，在终端隐藏输入一次共用密码。普通的 `docker compose restart` 保留本轮测试改动。仅检查现有容器可执行 `node tests/fixtures/ssh-lab/verify.cjs`。

## 固定配置

| 容器 | 发行版 | 初始 SSH 端口 | 迁移测试预留端口 | 由 systemd 管理的服务 |
|---|---|---:|---:|---|
| debian | Debian 12 | 22221 | 32221 | ssh.service、ufw.service |
| ubuntu | Ubuntu 24.04 | 22222 | 32222 | ssh.service、ufw.service |
| rocky | Rocky Linux 9 | 22223 | 32223 | sshd.service、firewalld.service |
| centos | CentOS Stream 9 | 22224 | 32224 | sshd.service、firewalld.service |

- 四台均以 systemd 作为 PID 1，`systemctl is-system-running` 返回 `running`。Ubuntu 使用独立的 ssh.service，以便在 TermDesk 内启停和重载 SSH。
- 所有映射仅绑定宿主机 `127.0.0.1`。初始只有 22221 至 22224 提供 SSH，32221 至 32224 留给迁移测试。
- 登录账号均为 `root`。新容器从同一份宿主机私有哈希设置约定的初始密码。默认路径为 `~/.config/termdesk-ssh-lab/root-password.hash`，也可用 `TERMDESK_LAB_ROOT_HASH_FILE` 指定。密码和哈希均不写入仓库。
- 每台防火墙放行 4 个来源到本机初始 SSH TCP 端口，包括当前 Docker 桥接子网、`192.0.2.10`、`198.51.100.20` 和 `203.0.113.64/28`。另有 4 条对照规则，分别为 `192.0.2.10 → 8443/tcp`、`198.51.100.20 → 5353/udp`、`192.0.2.10 → 初始端口/udp` 和 `198.51.100.20 → 初始端口至下一端口/tcp`。验收会比对具体规则，firewalld 同时检查运行时和永久配置。

## 镜像与环境恢复

[Compose 配置](../tests/fixtures/ssh-lab/compose.yaml)和[首次启动脚本](../tests/fixtures/ssh-lab/init-systemd.sh)是四台实验机的重建来源。不要使用测试后的容器快照作为底图。日常重建复用本机基线镜像，不拉取或升级软件包。

Rocky 和 CentOS 的原始 `termdesk-ssh-lab-<发行版>-firewall:local` 镜像已包含 systemd。Debian 和 Ubuntu 的原始镜像需要补装 systemd 和 D-Bus。只有在未保留派生镜像时，才需要从原始实验镜像构建以下两个镜像。软件源随时间更新，如需在另一台机器复现完全相同的软件包版本，应导出并导入已验收的四个运行镜像。

```sh
cd tests/fixtures/ssh-lab
for distro in debian ubuntu; do
  docker build --pull=false -f Dockerfile.systemd \
    --build-arg "BASE=termdesk-ssh-lab-${distro}-firewall:local" \
    -t "termdesk-ssh-lab-${distro}-systemd:v1" .
done
```

运行环境需支持私有 cgroup v2 命名空间。启动脚本仅在挂载容器自己的 cgroup 时使用 SYS_ADMIN，启动 systemd 前从进程能力集中移除它。NET_ADMIN 用于容器自己的防火墙。若验收失败，可用以下命令查看对应容器，这里以 Ubuntu 为例。

```sh
docker logs termdesk-ssh-lab-ubuntu-1
docker exec termdesk-ssh-lab-ubuntu-1 systemctl --failed
docker exec termdesk-ssh-lab-ubuntu-1 systemctl status ssh.service ufw.service
```
