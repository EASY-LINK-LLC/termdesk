"""Inspect the packaged Nginx service on the current SSH host."""
import fnmatch
import json
import os
import re
import shutil
import subprocess
import sys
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
            dump = run([binary, *config_args(command), "-T"]).stdout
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
    state, command = service()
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
