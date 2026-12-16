"""Inspect and manage the packaged Nginx service on the current SSH host."""
import fcntl
import fnmatch
import hashlib
import json
import os
import re
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
from contextlib import contextmanager
from pathlib import Path

os.environ.update(LC_ALL="C", PATH="/usr/sbin:/usr/bin:/sbin:/bin")
LOCK_FILE = "/run/termdesk-nginx.lock"
ACTIONS = ("start", "stop", "restart", "reload")
# Preserve delimiters in quoted strings, escaped characters and ${variables}.
TOKEN = re.compile(r"""\s+|\#[^\n]*|[{};]|(?:\\.|\$\{[^}]*\}|"(?:(?:\\.)|[^"\\])*"|'(?:(?:\\.)|[^'\\])*'|[^\s;{}\\"'])+""", re.S)


def directives(text):
    words = []
    pos = 0
    while pos < len(text):
        match = TOKEN.match(text, pos)
        if not match:
            raise ValueError("无法解析 Nginx 指令")
        token = match.group()
        pos = match.end()
        if token.isspace() or token.startswith("#"):
            continue
        if token in (";", "{", "}"):
            yield words, token
            words = []
        else:
            words.append(token[1:-1] if token[0] in "\"'" and token[-1] == token[0] else token)
    if words:
        raise ValueError("配置末尾缺少分隔符")


def parse_dump(dump):
    sections = re.split(r"^# configuration file (/.+):\n", dump, flags=re.M)
    files = dict(zip(sections[1::2], sections[2::2]))
    if not files:
        raise ValueError("nginx -T 未返回配置文件")
    main = next(iter(files))
    base = os.path.dirname(main)
    sites, stack = [], []
    workers, http_root = "", ""
    masks = {}
    directories = []

    def walk(path, parents):
        nonlocal workers, http_root
        if path in parents or len(parents) > 64:
            raise ValueError("配置 include 嵌套过深")
        for args, end in directives(files[path]):
            if end == "}":
                stack.pop()
                continue
            key, values = args[0], args[1:]
            if key == "include" and end == ";":
                pattern = os.path.normpath(os.path.join(base, values[0]))
                if stack == ["http"] and os.path.basename(pattern) in ("*.conf", "*"):
                    directory = os.path.dirname(pattern)
                    if os.path.isdir(directory):
                        directories.append(directory)
                if pattern not in masks:
                    parts = pattern.split("/")
                    masks[pattern] = [p for p in files if len(p.split("/")) == len(parts)
                                      and all(fnmatch.fnmatchcase(a, b) for a, b in zip(p.split("/"), parts))]
                if not masks[pattern] and not any(c in pattern for c in "*?["):
                    raise ValueError("配置转储缺少 include 文件：" + pattern)
                for included in masks[pattern]:
                    walk(included, parents + (path,))
                continue
            if end == "{":
                if key == "server" and stack == ["http"]:
                    sites.append(dict(names=[], listen=[], roots=[], proxies=[], file=path, default=False, ssl=False, redirect=False))
                stack.append(key)
                continue
            if key == "worker_processes" and not stack:
                workers = " ".join(values)
            if key == "root" and stack == ["http"]:
                http_root = " ".join(values)
            if stack[:2] != ["http", "server"]:
                continue
            site = sites[-1]
            if len(stack) == 2 and key == "server_name":
                site["names"].extend(values)
            if len(stack) == 2 and key == "listen":
                site["ssl"] |= "ssl" in values[1:]
                endpoint = values[0]
                if endpoint.startswith("unix:"):
                    address = endpoint
                elif endpoint.isdigit():
                    address = endpoint
                else:
                    port = re.search(r":(\d+)$", endpoint)
                    address = port.group(1) if port else "80"
                transport = "udp" if "quic" in values[1:] else "tcp"
                site["listen"].append(address if endpoint.startswith("unix:") else address + "/" + transport)
                site["default"] |= bool({"default_server", "default"} & set(values[1:]))
            if len(stack) == 2 and key == "return" and values[0] in ("301", "302", "307", "308"):
                site["redirect"] = True
            if key in ("root", "alias"):
                site["roots"].append(" ".join(values))
            if key in ("proxy_pass", "fastcgi_pass", "uwsgi_pass", "grpc_pass", "scgi_pass"):
                site["proxies"].append(" ".join(values))

    walk(main, ())
    for site in sites:
        for field in ("names", "listen", "roots", "proxies"):
            site[field] = list(dict.fromkeys(site[field]))
        if not site["listen"]:
            site["listen"] = ["80/tcp" if os.geteuid() == 0 else "8000/tcp"]
        if not site["roots"] and http_root:
            site["roots"] = [http_root]
    # nginx -T appends one newline after each file, including empty files.
    raw = files[main]
    directory = next((d for d in directories if os.path.basename(d) == "conf.d"), directories[0] if directories else "")
    return dict(path=main, directory=directory, text=raw[:-1] if raw.endswith("\n") else raw, workers=workers, sites=sites)


def run(argv, check=True):
    proc = subprocess.run(argv, stdin=subprocess.DEVNULL, capture_output=True,
                          timeout=30, encoding="utf-8", errors="replace")
    if check and proc.returncode:
        raise ValueError((proc.stderr or proc.stdout or "命令退出码 " + str(proc.returncode)).strip()[-3000:])
    return proc


def service():
    if not shutil.which("systemctl") or not Path("/run/systemd/system").is_dir():
        raise ValueError("当前主机未运行 systemd 或缺少 systemctl，无法管理 nginx.service")
    result = run(["systemctl", "show", "nginx.service", "-p", "LoadState", "-p", "ActiveState", "-p", "ExecStart"])
    fields = dict(line.split("=", 1) for line in result.stdout.splitlines() if "=" in line)
    load = fields.get("LoadState")
    if load != "loaded":
        raise ValueError("systemd 未加载 nginx.service（" + (load or "未知状态") + "）")
    active = fields.get("ActiveState")
    state = "running" if active == "active" else "stopped" if active in ("inactive", "failed") else "unknown"
    return state, fields.get("ExecStart", "").partition("argv[]=")[2].partition(" ; ")[0]


def config_args(command):
    # Only forward the service's configuration and prefix paths.
    args = []
    for match in re.finditer(r"""(?:^|\s)-(c|p)\s*(?:"([^"]+)"|'([^']+)'|([^\s;]+))""", command):
        args.extend(["-" + match[1], next(value for value in match.groups()[1:] if value is not None)])
    return args


def inspect_sites(args):
    result = run([*args, "-T"])
    if len(result.stdout) > 8 * 1024 * 1024:
        raise ValueError("Nginx 配置转储超过 8 MiB")
    conflicts = [line.partition("conflicting server name")[2] for line in result.stderr.splitlines() if "conflicting server name" in line]
    return parse_dump(result.stdout), conflicts


def site_revision(path):
    if not path.is_file() or path.stat().st_size > 262144 or path.stat().st_nlink != 1:
        raise ValueError("请选择独立的站点配置文件（最大 256 KiB）")
    raw = path.read_bytes()
    return dict(text=raw.decode("utf-8"), revision=hashlib.sha256(os.fsencode(path) + b"\0" + raw).hexdigest())


@contextmanager
def finish_publication():
    # A disappearing SSH channel must not interrupt validation or restoration.
    blocked = signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGHUP, signal.SIGTERM, signal.SIGINT})
    try:
        yield
    finally:
        signal.pthread_sigmask(signal.SIG_SETMASK, blocked)


def manage_site(kind, data, args):
    config, warnings = inspect_sites(args)
    path = Path(data["path"])
    main = Path(config["path"]).resolve()
    existing = kind == "nginxSiteRead" or "revision" in data
    if existing:
        if str(path) not in {site["file"] for site in config["sites"]}:
            raise ValueError("站点配置已变化，请刷新")
    elif not config["directory"] or str(path.parent) != config["directory"] or not re.fullmatch(
            r"[A-Za-z0-9_][A-Za-z0-9_.-]*\.conf", path.name) or ".." in path.name or len(path.name) > 255:
        raise ValueError("请使用 http 块包含的配置目录和有效的 .conf 文件名")
    target = path.resolve()
    # Support sites-enabled symlinks only within the same trusted configuration tree.
    if not path.is_absolute() or ".." in path.parts or target == main or main.parent not in target.parents or (not existing and path.is_symlink()):
        raise ValueError("仅允许管理主配置目录内的独立站点文件")
    for directory in target.parents:
        info = directory.stat()
        if info.st_uid != os.geteuid() or info.st_mode & 0o022:
            raise ValueError("站点配置目录必须由 root 管理，且其他用户不可写")
        if directory == main.parent:
            break
    if existing:
        original = site_revision(target)
        if kind == "nginxSiteRead":
            return original
        if original["revision"] != data["revision"]:
            raise ValueError("文件已被其他操作修改，请重新打开后编辑")
    elif os.path.lexists(path):
        raise ValueError("同名文件已存在，请从站点列表编辑或更换文件名")
    text = data["text"]
    if len(text) > 65536 or "{{" in text or "\0" in text:
        raise ValueError("请检查站点配置长度和待填项")
    depth = servers = 0
    for words, end in directives(text):
        if not depth and (not words or words[0] != "server" or end != "{"):
            raise ValueError("站点文件顶层仅允许 server 块")
        if end == "{":
            if not depth:
                servers += 1
            depth += 1
        elif end == "}":
            depth -= 1
    if not servers or depth:
        raise ValueError("请检查 server 配置块")
    # Dot files stay outside both *.conf and sites-enabled/* globs.
    with finish_publication(), tempfile.TemporaryDirectory(prefix=".termdesk-", dir=target.parent) as tmp:
        candidate = Path(tmp) / "candidate"
        backup = Path(tmp) / "original"
        with candidate.open("xb") as stream:
            stream.write(text.encode("utf-8"))
            stream.flush()
            os.fsync(stream.fileno())
        if existing:
            meta = target.stat()
            if meta.st_uid != os.geteuid() or meta.st_mode & 0o022:
                raise ValueError("仅可编辑由 root 管理且其他用户不可写的配置文件")
            os.chown(candidate, meta.st_uid, meta.st_gid)
            candidate.chmod(stat.S_IMODE(meta.st_mode))
            if site_revision(target)["revision"] != data["revision"]:
                raise ValueError("文件已变化，请重新打开")
            os.link(target, backup)
            os.replace(candidate, target)
        else:
            candidate.chmod(0o640)
            os.link(candidate, target)
        try:
            # -T runs the full syntax check and verifies this exact include was loaded.
            checked, conflicts = inspect_sites(args)
            if path.resolve() != target or not any(site["file"] == str(path) for site in checked["sites"]):
                raise ValueError("站点未被当前 Nginx 配置引用")
            if len(conflicts) > len(warnings) or any(w not in warnings for w in conflicts):
                raise ValueError("域名和监听端口与已有站点冲突")
        except BaseException as exc:
            if existing:
                os.replace(backup, target)
            else:
                target.unlink()
            raise ValueError("Nginx 校验失败，已回滚：" + str(exc)) from exc
    return dict(path=str(path))


def operation(kind, data):
    binary = shutil.which("nginx")
    if not binary:
        raise ValueError("当前主机找不到 nginx 可执行文件")
    if kind == "nginxOverview":
        status_error = ""
        try:
            state, command = service()
        except (ValueError, OSError, subprocess.SubprocessError) as error:
            state, command, status_error = "unknown", "", str(error)
        try:
            config, _ = inspect_sites([binary, *config_args(command)])
            return dict(state=state, config=config, error="", statusError=status_error)
        except (ValueError, OSError, subprocess.SubprocessError) as error:
            return dict(state=state, config=None, error=str(error), statusError=status_error)
    action = data.get("action")
    if kind not in ("nginxSiteRead", "nginxSiteWrite") and (kind != "nginxAction" or action not in ACTIONS):
        raise ValueError("未知 Nginx 操作")
    if os.geteuid() != 0:
        raise ValueError("请在当前终端切换到 root 后重试")
    # Serialize edits and service reloads across SSH sessions.
    with open(LOCK_FILE, "a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise ValueError("另一个会话正在操作 Nginx，请稍后刷新重试")
        return change(kind, data, binary, action)


def change(kind, data, binary, action):
    state, command = service()
    if kind in ("nginxSiteRead", "nginxSiteWrite"):
        return manage_site(kind, data, [binary, *config_args(command)])
    if state != ("stopped" if action == "start" else "running"):
        raise ValueError("服务状态已变化，请刷新后重试")
    args = [binary, *config_args(command)]
    if action in ("start", "restart", "reload"):
        run([*args, "-t"])
    run(["systemctl", action, "nginx.service"])
    return True


if __name__ == "__main__":
    try:
        req = json.load(sys.stdin)
        print(json.dumps({"data": operation(req["kind"], req.get("input", {}))}, ensure_ascii=False))
    except Exception as error:
        print(json.dumps({"error": str(error)}, ensure_ascii=False))
