"""Inspect the packaged Nginx service on the current SSH host."""
import fnmatch
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import time
from pathlib import Path

os.environ.update(LC_ALL="C", PATH="/usr/sbin:/usr/bin:/sbin:/bin")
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
                    sites.append(dict(names=[], listen=[], roots=[], proxies=[], file=path, default=False))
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
    return dict(path=main, text=raw[:-1] if raw.endswith("\n") else raw, workers=workers, sites=sites)


def run(argv, check=True):
    proc = subprocess.run(argv, stdin=subprocess.DEVNULL, capture_output=True,
                          timeout=30, encoding="utf-8", errors="replace")
    if check and proc.returncode:
        raise ValueError((proc.stderr or proc.stdout or "命令退出码 " + str(proc.returncode)).strip()[-3000:])
    return proc


def master_commands():
    masters = []
    for entry in Path("/proc").glob("[0-9]*"):
        try:
            if (entry / "comm").read_text().strip() != "nginx":
                continue
            uids = re.search(r"^Uid:\s+(\d+)\s+(\d+)", (entry / "status").read_text(), re.M)
            if not uids or uids.groups() != ("0", "0"):
                continue
            cmd = (entry / "cmdline").read_bytes().split(b"\0", 1)[0].decode(errors="replace")
            if cmd.startswith("nginx: master process "):
                masters.append(cmd)
        except (FileNotFoundError, PermissionError, ProcessLookupError):
            continue
    return masters


def service():
    if Path("/run/systemd/system").is_dir() and shutil.which("systemctl"):
        result = run(["systemctl", "show", "nginx.service", "-p", "LoadState", "-p", "ActiveState", "-p", "ExecStart"])
        fields = dict(line.split("=", 1) for line in result.stdout.splitlines() if "=" in line)
        if fields.get("LoadState") != "not-found":
            state = fields.get("ActiveState")
            return ("systemd", "running" if state == "active" else "stopped" if state in ("inactive", "failed") else "unknown",
                    fields.get("ExecStart", "").partition("argv[]=")[2].partition(" ; ")[0])
    if os.access("/etc/init.d/nginx", os.X_OK):
        proc = run(["/etc/init.d/nginx", "status"], False)
        if proc.returncode not in (0, 1, 2, 3):
            raise ValueError((proc.stderr or proc.stdout or "无法读取 nginx 服务状态").strip())
        return "sysv", "running" if proc.returncode == 0 else "stopped", ""
    masters = master_commands()
    if len(masters) > 1:
        raise ValueError("检测到多个 Nginx 主进程，无法确定服务实例")
    return "native", "running" if masters else "stopped", ""


def config_args(start_command, manager=""):

    # The service owns the binary. Forward only configuration/prefix paths.
    # Never execute the service's command line or request-supplied arguments.
    masters = [] if start_command else master_commands()
    if len(masters) > 1:
        raise ValueError("检测到多个 Nginx 主进程，无法确定配置")
    command = start_command or next(iter(masters), "")
    if manager == "sysv" and not command:
        defaults = Path("/etc/default/nginx")
        if defaults.exists():
            for line in defaults.read_text().splitlines():
                assignment = re.match(r"^\s*(?:export\s+)?DAEMON_OPTS=(.*)$", line)
                if assignment:
                    value = shlex.split(assignment[1], comments=True)
                    command = " ".join(value)
                    if "$" in command or "`" in command:
                        raise ValueError("无法静态解析 /etc/default/nginx 中的 DAEMON_OPTS")
    args = []
    for match in re.finditer(r"""(?:^|\s)-(c|p)\s*(?:"([^"]+)"|'([^']+)'|([^\s;]+))""", command):
        args.extend(["-" + match[1], next(value for value in match.groups()[1:] if value is not None)])
    return args


def operation(kind, data):
    binary = shutil.which("nginx")
    if not binary:
        raise ValueError("当前主机找不到 nginx 可执行文件")
    if kind == "nginxOverview":
        status_error = ""
        try:
            manager, state, command = service()
        except (ValueError, OSError, subprocess.SubprocessError) as error:
            manager, state, command, status_error = "", "unknown", "", str(error)
        try:
            dump = run([binary, *config_args(command, manager), "-T"]).stdout
            if len(dump) > 8 * 1024 * 1024:
                raise ValueError("Nginx 配置转储超过 8 MiB")
            config = parse_dump(dump)
            return dict(state=state, config=config, error="", statusError=status_error)
        except (ValueError, OSError, subprocess.SubprocessError) as error:
            return dict(state=state, config=None, error=str(error), statusError=status_error)
    action = data.get("action")
    if kind != "nginxAction" or action not in ACTIONS:
        raise ValueError("未知 Nginx 操作")
    if os.geteuid() != 0:
        raise ValueError("请在当前终端切换到 root 后重试")
    manager, state, command = service()
    if state != ("stopped" if action == "start" else "running"):
        raise ValueError("服务状态已变化，请刷新后重试")
    args = [binary, *config_args(command, manager)]
    if action in ("start", "restart", "reload"):
        run([*args, "-t"])
    if manager == "systemd":
        run(["systemctl", action, "nginx.service"])
    elif manager == "sysv":
        run(["/etc/init.d/nginx", action])
    elif action == "reload":
        run([*args, "-s", "reload"])
    else:
        if action in ("stop", "restart"):
            run([*args, "-s", "quit"])
            for _ in range(40):
                if not master_commands():
                    break
                time.sleep(0.1)
            else:
                raise ValueError("Nginx 正在退出，请刷新服务状态")
        if action in ("start", "restart"):
            run(args)
    return True


if __name__ == "__main__":
    try:
        req = json.load(sys.stdin)
        print(json.dumps({"data": operation(req["kind"], req.get("input", {}))}, ensure_ascii=False))
    except Exception as error:
        print(json.dumps({"error": str(error)}, ensure_ascii=False))
