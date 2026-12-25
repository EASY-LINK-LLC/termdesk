"""Deploy one TermDesk database on the current host's Docker Engine."""
import fcntl
import os
from pathlib import Path
import secrets
import subprocess
import tempfile


ROOT_UID = 0
PROJECT_ROOT = Path("/etc/termdesk/databases")
DOCKER = ["docker", "--host", "unix:///var/run/docker.sock"]


def write_config(path, text):
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as f:
        try:
            f.write(text)
            f.flush()
            os.fsync(f.fileno())
            os.replace(f.name, path)
        finally:
            if os.path.exists(f.name):
                os.unlink(f.name)


def manage_database(product, action, config, container_id):
    if os.geteuid() != ROOT_UID or product not in ("mysql", "postgresql", "redis"):
        raise SystemExit("请在当前终端切换到 root 后重试")
    os.environ["PATH"] = "/usr/sbin:/usr/bin:/sbin:/bin"
    os.umask(0o077)
    name = "termdesk-" + product
    directory = PROJECT_ROOT / product
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    if directory.resolve() != directory or directory.stat().st_uid != os.geteuid() or directory.stat().st_mode & 0o022:
        raise SystemExit("项目目录须由 root 管理且不可为符号链接")
    for filename in (".lock", ".env", "compose.yaml", "data"):
        if (directory / filename).is_symlink():
            raise SystemExit("项目文件不可为符号链接")
    with (directory / ".lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if action == "remove":
            template = '{{.Id}} {{.Name}} {{index .Config.Labels "com.termdesk.database"}}'
            identity = subprocess.check_output([*DOCKER, "container", "inspect", "--format", template, container_id], text=True).strip()
            if identity != f"{container_id} /{name} {product}":
                raise SystemExit("容器已变化，请刷新并重新确认")
            subprocess.run([*DOCKER, "stop", container_id], check=True)
            subprocess.run([*DOCKER, "rm", container_id], check=True)
            return
        if action != "deploy":
            raise SystemExit("未知容器操作")
        compose = [*DOCKER, "compose", "--project-name", name, "--project-directory", str(directory),
                   "--env-file", str(directory / ".env"), "-f", str(directory / "compose.yaml")]
        subprocess.run([*DOCKER, "compose", "version"], check=True)
        # Refuse to adopt a namesake container or a Compose project created outside this tool.
        for selector in ("name=^/"+name+"$", "label=com.docker.compose.project="+name):
            ids = subprocess.check_output([*DOCKER, "ps", "-aq", "--filter", selector], text=True)
            if ids.strip():
                raise SystemExit("同名容器或 Compose 项目已存在，请刷新容器状态")
        credentials = directory / ".env"
        manifest = directory / "compose.yaml"
        data = directory / "data"
        if data.exists() and any(data.iterdir()):
            if not credentials.is_file() or not manifest.is_file():
                raise SystemExit("已有数据缺少原凭据或配置，请先核对服务器目录")
            def image(text):
                return next(line.strip() for line in text.splitlines() if line.startswith("    image: "))
            if image(config) != image(manifest.read_text()):
                raise SystemExit("已有数据必须使用原镜像版本；跨版本迁移请单独安排")
        if not credentials.exists():
            write_config(credentials, "DB_PASSWORD=" + secrets.token_hex(32) + "\n")
        # The Compose file resolves this value from the root-only project .env.
        os.environ.pop("DB_PASSWORD", None)
        if credentials.stat().st_uid != os.geteuid() or credentials.stat().st_mode & 0o077:
            raise SystemExit("凭据文件权限不安全，请检查 .env 所有者和权限")
        # Validate from stdin without replacing a known-good file or printing resolved secrets.
        subprocess.run([*compose[:-1], "-", "config", "--quiet"], input=config, text=True, check=True)
        write_config(manifest, config)
        subprocess.run([*compose, "up", "-d", "--no-build", "--no-recreate", "--wait",
                        "--wait-timeout", "180", "database"], check=True)
