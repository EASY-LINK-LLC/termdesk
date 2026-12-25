# Sent to an isolated Python interpreter on the selected SSH host.
import configparser
import fcntl
import hashlib
import glob
import heapq
import stat
import hmac
import ipaddress
import socket
import json
import os
import re
import shutil
import selectors
import signal
import subprocess
import sys
import time
import tempfile

os.environ.update(LC_ALL="C", PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin")
active_child = None

def terminate(*args):
    if active_child and active_child.poll() is None:
        active_child.kill()
    raise SystemExit(1)

signal.signal(signal.SIGTERM, terminate)
signal.signal(signal.SIGHUP, terminate)

class CommandError(ValueError):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code

def run(args, timeout=12, combined=False, accepted=(0,)):
    global active_child
    if not shutil.which(args[0]):
        raise ValueError("远端未安装 " + args[0])
    with subprocess.Popen(args, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                          stderr=subprocess.STDOUT if combined else subprocess.PIPE) as child:
        active_child = child
        out, err = bytearray(), bytearray()
        deadline = time.monotonic() + timeout
        try:
            with selectors.DefaultSelector() as reader:
                reader.register(child.stdout, selectors.EVENT_READ, out)
                if child.stderr: reader.register(child.stderr, selectors.EVENT_READ, err)
                while reader.get_map():
                    remaining = deadline - time.monotonic()
                    if remaining <= 0: raise ValueError("操作超时，请缩小范围后重试")
                    for key, _ in reader.select(remaining):
                        chunk = os.read(key.fd, 65536)
                        if not chunk:
                            reader.unregister(key.fd)
                            continue
                        key.data.extend(chunk)
                        if len(out) + len(err) > 4 * 1024 * 1024:
                            raise ValueError("输出过大，请缩小查询范围")
            child.wait(timeout=max(0, deadline - time.monotonic()))
        finally:
            if child.poll() is None:
                child.kill()
                child.wait()
            active_child = None
    if child.returncode not in accepted:
        raise CommandError(child.returncode, (err or out).decode(errors="replace").strip()[:600] or "操作失败，请检查远端权限")
    return out.decode(errors="replace")

def contents(path):
    with open(path) as stream:
        return stream.read()

def docker(*args, timeout=12):
    return run(["docker", "--host", "unix:///var/run/docker.sock", *args], timeout=timeout)

def firewall_manager():
    available = [name for name, binary in (("ufw", "ufw"), ("firewalld", "firewall-cmd")) if shutil.which(binary)]
    if not available:
        raise ValueError("远端未安装 UFW 或 firewalld")
    if len(available) == 1:
        return available[0]
    for path in ("/etc/os-release", "/usr/lib/os-release"):
        try:
            release = dict(line.split("=", 1) for line in contents(path).splitlines() if "=" in line)
            family = " ".join(release.get(key, "").strip().strip("\"'") for key in ("ID", "ID_LIKE")).lower().split()
            break
        except FileNotFoundError:
            family = []
    return "firewalld" if set(family).intersection(("rocky", "centos", "rhel", "fedora", "almalinux")) else "ufw"

OUTBOUND_POLICY = "td-host-out"

def prepare_outbound_policy(allow_reload, offline=False):
    def checked(permanent):
        cmd = ["firewall-offline-cmd"] if offline else ["firewall-cmd"] + (["--permanent"] if permanent else [])
        if OUTBOUND_POLICY not in run(cmd + ["--get-policies"]).split():
            return False
        info = run(cmd + ["--info-policy=" + OUTBOUND_POLICY])
        if re.search(r"^\s*disable:\s*yes$", info, re.M):
            raise ValueError("出站策略 td-host-out 已禁用，请检查服务器配置")
        fields = dict(re.findall(r"^[ \t]+(ingress-zones|egress-zones|target):[ \t]*(.*)$", info, re.M))
        if {key: value.strip() for key, value in fields.items()} != {
                "ingress-zones": "HOST", "egress-zones": "ANY", "target": "CONTINUE"}:
            raise ValueError("同名出站策略的作用范围已变化，请检查 td-host-out")
        return True

    runtime = not offline and checked(False)
    permanent = checked(True)
    if (offline or runtime) and permanent:
        return
    if runtime:
        raise ValueError("出站策略仅存在于运行时，请核对永久配置")
    if not offline and not allow_reload:
        raise ValueError("启用出站策略需要重载 firewalld，请刷新并重新审查")
    if not permanent:
        with tempfile.NamedTemporaryFile(suffix=".xml", mode="w") as config:
            config.write('<policy target="CONTINUE"><ingress-zone name="HOST"/><egress-zone name="ANY"/></policy>')
            config.flush()
            cmd = ["firewall-offline-cmd"] if offline else ["firewall-cmd", "--permanent"]
            run(cmd + ["--new-policy-from-file=" + config.name, "--name=" + OUTBOUND_POLICY])
    if offline:
        return
    run(["firewall-cmd", "--reload"])
    if not checked(False):
        raise ValueError("重载后未找到出站策略，请刷新")

def firewall_status(allow_terminal=False):
    ssh = os.environ.get("SSH_CONNECTION","").split()
    if len(ssh)!=4: raise ValueError("无法确认当前 SSH 连接端口")
    manager = firewall_manager()
    connection = dict(peer=ssh[0], port=int(ssh[3]), manager=manager)
    if manager == "ufw" and allow_terminal:
        connection["interfaces"] = sorted(name for _, name in socket.if_nameindex()
                                          if re.fullmatch(r"[A-Za-z0-9_.:-]{1,15}", name))
    try:
        if manager == "firewalld":
            try:
                state = run(["firewall-cmd", "--state"]).strip()
            except CommandError as error:
                if error.code == 252 or (not os.path.exists("/run/dbus/system_bus_socket") and
                                         not os.path.isdir("/run/systemd/system") and "No such file" in str(error)):
                    if os.geteuid() != 0 and allow_terminal:
                        return dict(**connection, status="", active=None, permissionDenied=True)
                    zone = run(["firewall-offline-cmd", "--get-default-zone"]).strip()
                    result = dict(**connection, status="", zone=zone, active=False)
                    if allow_terminal:
                        result["zoneStatus"] = run(["firewall-offline-cmd", "--list-all-zones"])
                    return result
                raise
            if state != "running":
                raise ValueError("无法确认 firewalld 状态")
            status = run(["firewall-cmd", "--list-all"]).strip()
            zone = status.splitlines()[0].split()[0] if status else ""
            if not re.fullmatch(r"[a-zA-Z0-9_-]+", zone):
                raise ValueError("无法确认 firewalld 默认区域")
            result = dict(**connection, status=status, zone=zone, active=True)
            if allow_terminal:
                result["zoneStatus"] = run(["firewall-cmd", "--list-all-zones"])
                try:
                    result["policies"] = run(["firewall-cmd", "--list-all-policies"])
                except CommandError as error:
                    result["policyError"] = "无法读取出站策略：" + str(error)
            return result
        status = run(["ufw","status","verbose"]).strip()
    except ValueError as error:
        denied = any(hint in str(error).lower() for hint in ("need to be root", "not authorized", "not_authorized", "access denied", "authorization failed", "notauthorized"))
        if allow_terminal and os.geteuid() != 0 and denied:
            return dict(**connection, status="", active=None, permissionDenied=True)
        raise
    if not re.match(r"^Status: (active|inactive)(?:$|\n)", status):
        raise ValueError("无法确认 UFW 状态")
    return dict(**connection, status=status, active=status.startswith("Status: active"))

def set_zone_target(data):
    zone, previous, target = (data.get(key) for key in ("zone", "previous", "target"))
    targets = ("default", "ACCEPT", "REJECT", "DROP")
    if (not isinstance(zone, str) or not re.fullmatch(r"[a-zA-Z0-9_-]+", zone)
            or previous not in targets or target not in targets or data.get("confirmReload") is not True):
        raise ValueError("请重新确认区域、策略和重载操作")
    if firewall_manager() != "firewalld" or run(["firewall-cmd", "--state"]).strip() != "running":
        raise ValueError("需要已启用的 firewalld")
    scoped = ["firewall-cmd", "--zone=" + zone]
    def runtime_target():
        status = run(scoped + ["--list-all"])
        match = re.search(r"^[ \t]*target:[ \t]*(\S+)", status, re.M)
        if not match or match[1] not in targets:
            raise ValueError("无法确认区域策略，请刷新")
        return match[1]

    current = runtime_target()
    permanent = run(scoped + ["--permanent", "--get-target"]).strip()
    if current == permanent == target:
        return {"target": target}
    if current != previous or permanent not in (previous, target):
        raise ValueError("区域策略已变化，请核对运行时和永久配置后再试")
    if permanent != target:
        run(scoped + ["--permanent", "--set-target=" + target])
    try:
        run(["firewall-cmd", "--reload"], timeout=60)
    except (ValueError, OSError) as error:
        raise ValueError("永久策略已保存，重载未确认。请刷新核对后重试：" + str(error)) from error
    if runtime_target() != target:
        raise ValueError("重载后的区域策略与预期不符，请刷新核对")
    return {"target": target}

def activation_commands(manager):
    if manager == "ufw":
        return ["ufw", "--force", "enable"], ["ufw", "--force", "disable"]
    if os.path.isdir("/run/systemd/system"):
        return ["systemctl", "start", "firewalld"], ["systemctl", "stop", "firewalld"]
    if not os.path.exists("/run/dbus/system_bus_socket"):
        os.makedirs("/run/dbus", exist_ok=True)
        run(["dbus-uuidgen", "--ensure"])
        run(["dbus-daemon", "--system", "--fork", "--nopidfile"])
    # The non-systemd daemon records its PID using the distribution's configured path.
    stop = """from firewall.config import FIREWALLD_PIDFILE
import os, signal
with open(FIREWALLD_PIDFILE) as f: pid = int(f.read())
with open("/proc/%d/comm" % pid) as f: name = f.read().strip()
if pid > 1 and name == "firewalld":
    os.kill(pid, signal.SIGTERM)
"""
    return ["firewalld"], [sys.executable, "-I", "-c", stop]


# Independent of the SSH process. Only the client that reviewed this activation
# knows the nonce. A lost SSH session leaves the timeout armed.
def arm_rollback(server, token, stop):
    server.listen(4)
    pid = os.fork()
    if pid:
        server.close()
        return
    try:
        os.setsid()
        signal.signal(signal.SIGHUP, signal.SIG_IGN)
        with open(os.devnull, "r+b") as devnull:
            for fd in (0, 1, 2):
                os.dup2(devnull.fileno(), fd)
        deadline = time.monotonic() + 75
        while time.monotonic() < deadline:
            server.settimeout(max(0.01, deadline - time.monotonic()))
            try:
                conn, _ = server.accept()
            except socket.timeout:
                break
            with conn:
                conn.settimeout(1)
                try:
                    with conn.makefile("rb") as stream:
                        answer = stream.readline(80).strip()
                    if hmac.compare_digest(answer, token.encode()):
                        conn.sendall(b"confirmed")
                        os._exit(0)
                except OSError:
                    pass
    finally:
        try:
            run(stop, 30)
        finally:
            os._exit(0)


def ufw_allows_ssh(peer, local, port):
    chain, filename = ("ufw-user-input", "user.rules") if peer.version == 4 else ("ufw6-user-input", "user6.rules")
    # Only reuse a proven ACCEPT in evaluation order. Unrecognised matchers,
    # jumps and interface-specific rules fall back to the narrow SSH safeguard.
    for line in contents("/etc/ufw/" + filename).splitlines():
        words = line.split()
        if words[:2] != ["-A", chain]: continue
        args = words[2:]
        if len(args) % 2: return False
        fields = dict(zip(args[::2], args[1::2]))
        if len(fields) * 2 != len(args) or fields.keys() - {"-p", "-m", "-s", "-d", "--dport", "-j"}:
            return False
        if fields.get("-m", "tcp") != "tcp": return False
        protocol = fields.get("-p", "all")
        if protocol in ("udp", "icmp", "ipv6-icmp", "sctp", "dccp"): continue
        if protocol not in ("tcp", "6", "all"): return False
        if "--dport" in fields:
            if not fields["--dport"].isdigit(): return False
            if int(fields["--dport"]) != port: continue
        try:
            if "-s" in fields and peer not in ipaddress.ip_network(fields["-s"], strict=False): continue
            if "-d" in fields and local not in ipaddress.ip_network(fields["-d"], strict=False): continue
        except ValueError:
            return False
        return fields.get("-j") == "ACCEPT"
    return False


def protect_ssh(fw):
    peer = ipaddress.ip_address(fw["peer"])
    local = ipaddress.ip_address(os.environ["SSH_CONNECTION"].split()[2])
    if isinstance(peer, ipaddress.IPv6Address) and peer.ipv4_mapped:
        peer, local = peer.ipv4_mapped, local.ipv4_mapped
    if local is None or peer.version != local.version or not 1 <= fw["port"] <= 65535:
        raise ValueError("无法确认当前 SSH 连接地址或端口")
    if fw["manager"] == "ufw":
        if peer.version == 6 and not re.search(r"^IPV6=yes$", contents("/etc/default/ufw"), re.M):
            raise ValueError("UFW 未启用 IPv6，无法保护当前 IPv6 SSH 入口")
        if ufw_allows_ssh(peer, local, fw["port"]):
            return
        run(["ufw", "prepend", "allow", "in", "proto", "tcp", "from", str(peer),
             "to", str(local), "port", str(fw["port"])])
        return
    # Prefer source bindings over interfaces, then fall back to the default zone.
    routes = json.loads(run(["ip", "-j", "route", "get", str(peer), "from", str(local)]))
    iface = routes[0]["dev"]
    zone = fw["zone"]
    for block in re.split(r"\n(?=\S)", run(["firewall-offline-cmd", "--list-all-zones"]).strip()):
        name = block.split()[0]
        bound = re.search(r"^  interfaces:(.*)$", block, re.M)
        if bound and iface in bound[1].split():
            zone = name
        sources = re.search(r"^  sources:(.*)$", block, re.M)
        for source in sources[1].split() if sources else []:
            try:
                match = peer in ipaddress.ip_network(source, strict=False)
            except ValueError:
                raise ValueError("存在无法确认匹配关系的区域来源，请先核对当前 SSH 所属区域")
            if match:
                zone = name
                break
        else:
            continue
        break
    rule = ('rule priority="-100" family="ipv{}" source address="{}" destination address="{}" '
            'port port="{}" protocol="tcp" accept').format(peer.version, peer, local, fw["port"])
    run(["firewall-offline-cmd", "--zone=" + zone, "--add-rich-rule=" + rule])
    run(["firewall-offline-cmd", "--zone=" + zone, "--query-rich-rule=" + rule])


def supervisor_config():
    for path in ("/etc/supervisord.conf", "/etc/supervisor/supervisord.conf"):
        if os.path.isfile(path):
            return path
    raise ValueError("未找到 Supervisor 系统配置文件")


def supervisor_read(path):
    parser = configparser.RawConfigParser(strict=False, inline_comment_prefixes=(";", "#"))
    if not os.path.isfile(path) or os.path.getsize(path) > 4 * 1024 * 1024:
        raise ValueError("无法读取 Supervisor 配置文件")
    with open(path, encoding="utf-8") as stream:
        parser.read_file(stream)
    return parser


def supervisor_patterns(config, main):
    base = os.path.dirname(config)
    for pattern in main.get("include", "files", fallback="").split():
        yield os.path.normpath(os.path.join(base, pattern.replace("%(here)s", base)))


def supervisor_sources(config):
    # supervisorctl reports group:process. Use the program's configured process naming scheme.
    main = supervisor_read(config)
    files = [config]
    for pattern in supervisor_patterns(config, main):
        files.extend(sorted(glob.glob(pattern)))

    programs, groups = {}, {}
    for path in dict.fromkeys(files):
        parser = main if path == config else supervisor_read(path)
        for section in parser.sections():
            kind, _, name = section.partition(":")
            if not name:
                continue
            if kind == "group":
                for program in parser.get(section, "programs", fallback="").split(","):
                    groups[program.strip()] = name
            elif kind in ("program", "eventlistener", "fcgi-program"):
                programs[name] = (path, parser[section])

    sources = {}
    for name, (path, options) in programs.items():
        group = groups.get(name, name)
        try:
            start = int(options.get("numprocs_start", "0"))
            count = int(options.get("numprocs", "1"))
            if count < 1 or count > 10000 or len(sources) + count > 50000:
                continue
            template = options.get("process_name", "%(program_name)s")
            if len(template) > 255 or re.search(r"%(?!%|\((?:program_name|group_name|host_node_name|here)\)s|\(process_num\)0?[0-9]?d)", template):
                continue
            for number in range(start, start + count):
                process = template % dict(program_name=name, group_name=group, process_num=number,
                                          host_node_name=socket.gethostname(), here=os.path.dirname(path))
                key = group if process == group else group + ":" + process
                sources[key] = path
        except (ValueError, KeyError, TypeError):
            continue
    return sources


def write_supervisor_config(data):
    if os.geteuid() != 0:
        raise ValueError("写入 Supervisor 配置需要 root 权限")
    text = data.get("text")
    if not isinstance(text, str) or len(text) > 65536 or "\0" in text:
        raise ValueError("Supervisor 配置无效或过长")
    parser = configparser.RawConfigParser(inline_comment_prefixes=(";", "#"))
    try:
        parser.read_string(text)
        sections = parser.sections()
        if len(sections) != 1 or not re.fullmatch(r"program:[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}", sections[0]) or parser.defaults():
            raise ValueError("请配置单个 Supervisor 程序")
        section = sections[0]
        if not all(parser.get(section, key, fallback="").strip() for key in ("command", "directory", "user", "stdout_logfile")):
            raise ValueError("请补全 Supervisor 必填配置")
        if any(re.search(r"\{\{|\}\}|\$\{", value) for value in parser[section].values()):
            raise ValueError("请填写所有占位符")
        config = supervisor_config()
        main = supervisor_read(config)
        patterns = list(supervisor_patterns(config, main))
        filename = data.get("filename", "")
        if not isinstance(filename, str):
            raise ValueError("配置文件名无效")
        stem = re.sub(r"\.(conf|ini)$", "", filename, flags=re.I) if filename else section[8:]
        if (not re.fullmatch(r"[A-Za-z0-9_\u4e00-\u9fff][A-Za-z0-9_.\u4e00-\u9fff-]*", stem)
                or ".." in stem or stem.lower().endswith((".", ".conf", ".ini")) or len(stem.encode("utf-8")) > 250):
            raise ValueError("配置文件名无效，请检查长度并移除路径或多余的扩展名")
        targets = {os.path.join(folder, stem + suffix[1:])
                   for folder, suffix in map(os.path.split, patterns)
                   if suffix in ("*.conf", "*.ini") and not glob.has_magic(folder) and "%(" not in folder}
        if len(targets) != 1:
            raise ValueError("无法确定唯一的 Supervisor 配置目录，请检查 [include] 的 *.conf 或 *.ini 规则")
        path = targets.pop()
        folder = os.path.dirname(path)
        if not os.path.isdir(folder):
            raise ValueError("Supervisor 配置目录不存在：" + folder)
        if os.path.realpath(path) == os.path.realpath(config):
            raise ValueError("不能覆盖 Supervisor 主配置文件")
        # Serialize TermDesk writers and check the current include set before replacing anything.
        directory = os.open(folder, os.O_RDONLY | os.O_DIRECTORY)
        try:
            fcntl.flock(directory, fcntl.LOCK_EX)
            if section in main or any(section in supervisor_read(other) for pattern in patterns
                                      for other in glob.glob(pattern) if other != path):
                raise ValueError("其他配置文件已定义同名程序，请修改程序名称")
            return install_supervisor_file(path, section, text.encode("utf-8"), data.get("revision"))
        finally:
            os.close(directory)
    except (configparser.Error, UnicodeError):
        raise ValueError("无法解析 Supervisor 配置，请检查 INI 格式和文件编码")


def supervisor_document(path):
    info = os.lstat(path)
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise ValueError("拒绝读写链接或非常规文件")
    with open(path, "rb", opener=lambda name, flags: os.open(name, flags | os.O_NOFOLLOW)) as stream:
        if not os.path.samestat(info, os.fstat(stream.fileno())):
            raise ValueError("服务器配置已变化，请重新打开")
        previous = stream.read(4 * 1024 * 1024 + 1)
    if len(previous) > 4 * 1024 * 1024:
        raise ValueError("Supervisor 配置文件过大")
    token = hashlib.sha256(os.fsencode(path) + b"\0" + previous).hexdigest()
    return info, previous, token


def supervisor_file(kind, data):
    updating = kind == "updateSupervisorConfig"
    if updating and os.geteuid() != 0:
        raise ValueError("修改 Supervisor 配置需要 root 权限")
    try:
        # Resolve the selected process on the host, including groups and custom filenames.
        config = supervisor_config()
        path = supervisor_sources(config).get(data.get("process"))
        if not path or path != data.get("path"):
            raise ValueError("进程对应的配置文件已变化，请刷新受管进程列表")
        directory = os.open(os.path.dirname(path), os.O_RDONLY | os.O_DIRECTORY)
        try:
            if updating:
                fcntl.flock(directory, fcntl.LOCK_EX)
            info, previous, token = supervisor_document(path)
            original = previous.decode("utf-8")
            if len(original) > 65536 or "\0" in original:
                raise ValueError("文件过大或含空字符，请使用 SFTP 查看")
            if not updating:
                return dict(text=original, revision=token)
            if data.get("revision") != token:
                raise ValueError("服务器配置已变化，请重新打开文件后再修改")
            text = data.get("text")
            if not isinstance(text, str) or not text.strip() or len(text) > 65536 or "\0" in text:
                raise ValueError("Supervisor 配置无效或过长")
            before, after = (configparser.RawConfigParser(inline_comment_prefixes=(";", "#")) for _ in range(2))
            before.read_string(original)
            after.read_string(text)
            if set(before.sections()) != set(after.sections()) or before.defaults() != after.defaults():
                raise ValueError("请保留原文件的配置节和默认设置")
            for section in after.sections():
                if not section.startswith(("program:", "eventlistener:", "fcgi-program:")):
                    if dict(before[section]) != dict(after[section]):
                        raise ValueError("此处只能修改受管进程配置")
                    continue
                for key in ("command", "user", "directory", "stdout_logfile"):
                    if (key == "command" or before[section].get(key)) and not after[section].get(key, "").strip():
                        raise ValueError("请填写 " + section + " 的 " + key)
                for key, value in after[section].items():
                    if value != before[section].get(key) and re.search(r"\{\{|\}\}|\$\{", value):
                        raise ValueError("请填写所有占位符")
            if "\r\n" in original and "\n" not in original.replace("\r\n", ""):
                text = text.replace("\r\n", "\n").replace("\n", "\r\n")
            return publish_supervisor_file(path, text.encode("utf-8"), info)
        finally:
            os.close(directory)
    except (configparser.Error, UnicodeError):
        raise ValueError("无法解析 Supervisor 配置，请检查 INI 格式和 UTF-8 编码")


def install_supervisor_file(path, section, content, revision):
    existing = None
    if os.path.lexists(path):
        existing, _, token = supervisor_document(path)
        if supervisor_read(path).sections() != [section]:
            raise ValueError("同名文件包含其他配置，不能覆盖")
        if revision is None:
            return dict(written=False, path=path, revision=token)
        if revision != token:
            raise ValueError("服务器配置已变化，请重新确认覆盖")
    elif revision is not None:
        raise ValueError("服务器配置已变化，请重新检查目标文件")
    return publish_supervisor_file(path, content, existing)


def publish_supervisor_file(path, content, existing):
    # Stage outside the include glob and publish only the complete file.
    with tempfile.NamedTemporaryFile(dir=os.path.dirname(path), prefix=".termdesk-", delete=False) as stream:
        temp = stream.name
        try:
            stream.write(content)
            stream.flush()
            if existing:
                os.fchown(stream.fileno(), existing.st_uid, existing.st_gid)
                os.fchmod(stream.fileno(), stat.S_IMODE(existing.st_mode) & 0o777)
            os.fsync(stream.fileno())
            if existing:
                current = os.lstat(path)
                if (current.st_ino, current.st_ctime_ns) != (existing.st_ino, existing.st_ctime_ns):
                    raise ValueError("服务器配置已变化，请重新确认覆盖")
                os.replace(temp, path)
            else:
                os.link(temp, path)
        finally:
            if os.path.exists(temp):
                os.unlink(temp)
    return dict(written=True, path=path)


def supervisor_log_paths(config):
    # Use the running daemon's paths (including AUTO and per-instance logs).
    # Only a local socket refers to files on this SSH host.
    paths = {}
    try:
        from supervisor.options import ClientOptions
        options = ClientOptions()
        options.realize(args=["-c", config, "status"])
        if not options.serverurl.startswith("unix://"):
            return paths
        for item in options.getServerProxy().supervisor.getAllProcessInfo():
            name = item["name"]
            if item["group"] != name:
                name = item["group"] + ":" + name
            paths[name] = {stream: item.get(stream + "_logfile") or "" for stream in ("stdout", "stderr")}
    except (Exception, SystemExit):
        # The packaged supervisorctl may run in a different Python environment.
        return {}
    return paths


def supervisor_log_tail(path):
    # Never change permissions or open a device, pipe or symlink for a log poll.
    if not os.path.isabs(path) or not stat.S_ISREG(os.lstat(path).st_mode):
        return None
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode):
            return None
        stream.seek(max(0, info.st_size - 65536))
        return stream.read(65536).decode("utf-8", errors="replace").rstrip("\n")


def supervisor_services():
    if not shutil.which("supervisorctl"):
        raise ValueError("远端未安装 supervisorctl")
    config = supervisor_config()
    # A stopped or failed process makes supervisorctl status exit with code 3.
    try:
        output = run(["supervisorctl", "-c", config, "status"], accepted=(0, 3))
    except CommandError as exc:
        if "refused connection" in str(exc).lower() or "no such file" in str(exc).lower():
            raise ValueError("无法连接 supervisord，请检查服务是否已启动及其 socket 配置") from exc
        raise
    rows = []
    for line in output.splitlines():
        if not line.strip():
            continue
        parts = line.split(None, 2)
        if len(parts) < 2 or parts[1] not in ("STOPPED", "STARTING", "RUNNING", "BACKOFF", "STOPPING",
                                               "EXITED", "FATAL", "UNKNOWN"):
            raise ValueError("无法读取 Supervisor 状态，请检查连接和账号权限")
        rows.append(dict(name=parts[0], state=parts[1]))

    try:
        sources = supervisor_sources(config)
    except (OSError, ValueError, configparser.Error):
        sources = {}
    logs = supervisor_log_paths(config) if rows else {}
    for row in rows:
        row["config"] = sources.get(row["name"], "")
        if row["name"] in logs:
            row["logs"] = logs[row["name"]]
    return rows


def supervisor_process(kind, data):
    name = data.get("process")
    # supervisorctl treats "all" and "group:*" as bulk operations.
    if (not isinstance(name, str) or len(name) > 512 or name == "all" or
            not re.fullmatch(r"[a-zA-Z0-9_][a-zA-Z0-9_.-]*(?::[a-zA-Z0-9_][a-zA-Z0-9_.-]*)?", name)):
        raise ValueError("请选择单个 Supervisor 进程")
    if kind == "supervisorLog":
        stream = data.get("stream")
        if stream not in ("stdout", "stderr"):
            raise ValueError("未知日志类型")
        if data.get("logFile") == "":
            return ""
        if data.get("logFile"):
            try:
                text = supervisor_log_tail(data["logFile"])
                if text is not None:
                    return text
            except OSError:
                pass  # Rotated or inaccessible: ask Supervisor under the same account.
        try:
            output = run(["supervisorctl", "-c", supervisor_config(), "tail", "-65536", name, stream])
        except CommandError as exc:
            if "no log file" in str(exc).lower():
                return ""
            raise
        return output.rstrip("\n")

    if os.geteuid() != 0:
        raise ValueError("管理 Supervisor 进程需要 root 权限")
    action = data.get("action")
    if action not in ("start", "stop", "restart"):
        raise ValueError("未知进程操作")
    ctl = ["supervisorctl", "-c", supervisor_config()]
    status = run(ctl + ["status", name], accepted=(0, 3)).split(None, 2)
    allowed = ("STOPPED", "EXITED", "FATAL") if action == "start" else ("RUNNING",)
    if len(status) < 2 or status[0] != name or status[1] not in allowed:
        raise ValueError("进程状态已变化，请刷新后重试")
    run(ctl + [action, name], timeout=100)
    return True


SERVICE_NAMES = {"docker": ("docker",), "supervisor": ("supervisor", "supervisord")}


def service_status(product):
    names = SERVICE_NAMES.get(product)
    if not names:
        raise ValueError("未知系统服务")
    if os.path.isdir("/run/systemd/system"):
        for name in names:
            unit = name + ".service"
            output = run(["systemctl", "show", "-p", "LoadState", "-p", "ActiveState", unit], accepted=(0, 4))
            fields = dict(line.split("=", 1) for line in output.splitlines() if "=" in line)
            if fields.get("LoadState") == "not-found":
                continue
            if fields.get("LoadState") != "loaded":
                raise ValueError("无法管理 " + unit + "（" + fields.get("LoadState", "状态未知") + "）")
            active = fields.get("ActiveState")
            state = "running" if active == "active" else "stopped" if active in ("inactive", "failed") else "unknown"
            return dict(state=state, manager=unit)
        raise ValueError("systemd 中未找到 " + product + " 的服务单元")
    for name in names:
        script = "/etc/init.d/" + name
        if os.access(script, os.X_OK):
            try:
                run([script, "status"])
            except CommandError as error:
                # LSB status 1/2 denote stale pid/lock files, 3 means stopped.
                if error.code not in (1, 2, 3):
                    raise
                return dict(state="stopped", manager=script)
            return dict(state="running", manager=script)
    raise ValueError("当前主机未运行 systemd，也没有 " + product + " 的系统启动脚本")


def manage_service(kind, data):
    product = data.get("product")
    if kind == "serviceOverview":
        return service_status(product)
    action = data.get("action")
    if action not in ("start", "stop", "restart") and not (product == "supervisor" and action == "reload"):
        raise ValueError("未知服务操作")
    if os.geteuid() != 0:
        raise ValueError("请在当前终端切换到 root 后重试")
    info = service_status(product)
    if info["state"] != ("stopped" if action == "start" else "running"):
        raise ValueError("服务状态已变化，请刷新后重试")
    if action == "reload":
        # supervisorctl reload restarts the daemon. Only apply changed process groups.
        ctl = ["supervisorctl", "-c", supervisor_config()]
        run(ctl + ["reread"])
        run(ctl + ["update"], timeout=100)
        return True
    manager = info["manager"]
    if manager.startswith("/etc/init.d/"):
        run([manager, action], timeout=100)
    else:
        units = [manager]
        if product == "docker" and action == "stop":
            socket_state = run(["systemctl", "show", "-p", "ActiveState", "--value", "docker.socket"], accepted=(0, 4))
            if socket_state.strip() == "active":
                units.append("docker.socket")
        run(["systemctl", action, *units], timeout=100)
    return True


def database_metrics(data):
    product, cid = data.get("product"), data.get("id")
    if os.geteuid() != 0 or product not in ("mysql", "postgresql", "redis") or not re.fullmatch(r"[a-f0-9]{64}", cid or ""):
        raise ValueError("请在当前终端切换到 root 后重试")
    identity = '{{.Id}}|{{.Name}}|{{index .Config.Labels "com.termdesk.database"}}|{{.State.Status}}'
    if docker("inspect", "--type", "container", "--format", identity, cid).strip() != f"{cid}|/termdesk-{product}|{product}|running":
        raise ValueError("数据库容器已变化或未运行，请刷新")
    # Fixed read-only probes. Credentials are expanded exclusively inside the container.
    if product == "mysql":
        query = ("SELECT VARIABLE_VALUE, @@max_connections, @@global.read_only, "
                 "(SELECT COUNT(*) FROM information_schema.schemata WHERE schema_name NOT IN "
                 "('mysql','sys','information_schema','performance_schema')) "
                 "FROM performance_schema.global_status WHERE VARIABLE_NAME='Threads_connected'")
        command = 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysql -h127.0.0.1 -uroot -NBe "$1"'
    elif product == "postgresql":
        query = ("SELECT count(*) FILTER (WHERE backend_type='client backend'), "
                 "current_setting('max_connections'), pg_is_in_recovery()::int, "
                 "(SELECT count(*) FROM pg_database WHERE NOT datistemplate) FROM pg_stat_activity")
        command = 'PGPASSWORD="$POSTGRES_PASSWORD" exec psql -X -w -h 127.0.0.1 -U postgres -d postgres -Atq -c "$1"'
    else:
        query = ""
        command = 'REDISCLI_AUTH="$REDIS_PASSWORD" exec redis-cli --raw INFO'
    try:
        output = docker("exec", cid, "sh", "-ec", command, "probe", query)
        if product == "redis":
            fields = dict(line.split(":", 1) for line in output.splitlines() if ":" in line)
            return {name: int(fields[name]) for name in ("connected_clients", "used_memory", "aof_enabled", "evicted_keys")}
        values = output.strip().replace("|", " ").split()
        if len(values) == 4:
            return dict(zip(("connections", "limit", "readonly" if product == "mysql" else "recovery", "databases"), map(int, values)))
    except (ValueError, KeyError):
        pass
    raise ValueError("无法读取运行指标，请检查容器健康状态和数据库凭据")


def handle(kind, data):
    if kind == "databaseMetrics":
        return database_metrics(data)
    if kind in ("supervisorProcessAction", "supervisorLog"):
        return supervisor_process(kind, data)
    if kind in ("readSupervisorConfig", "updateSupervisorConfig"):
        return supervisor_file(kind, data)
    if kind == "writeSupervisorConfig":
        return write_supervisor_config(data)
    if kind in ("serviceOverview", "serviceAction"):
        return manage_service(kind, data)
    if kind == "apply" and data.get("enable") is True:
        if os.geteuid() != 0: raise ValueError("启用防火墙需要 root 权限")
        with socket.socket(socket.AF_UNIX) as guard:
            try:
                guard.bind("\0termdesk-firewall-activation")
            except OSError:
                raise ValueError("另一次防火墙启用操作正在等待 SSH 验证，请稍后重试")
            return handle_request(kind, data, guard)
    return handle_request(kind, data)


def handle_request(kind, data, guard=None):
    if kind == "tuning": return tuning_info(data)
    if kind == "tuningLimits": return limits_info(data)
    if kind == "applyTuning": return apply_tuning(data)
    if kind == "setZoneTarget": return set_zone_target(data)
    if kind == "directories":
        path = data["path"]
        if not isinstance(path,str) or not path.startswith("/") or len(path)>4096: raise ValueError("目录无效")
        result = run(["du","-x","-B1","--max-depth=1","--null","--",path],110)
        rows = []
        for line in result.split("\0"):
            if not line: continue
            size, name = line.split("\t",1)
            if os.path.normpath(name)!=os.path.normpath(path):
                rows.append(dict(path=name, size=int(size), kind="directory"))

        # du aggregates each subtree. Only stat immediate regular files, so a
        # deep tree cannot flood the SSH channel with individual file names.
        def entries():
            yield from rows
            device = os.stat(path).st_dev
            with os.scandir(path) as children:
                for child in children:
                    try:
                        if not child.is_file(follow_symlinks=False): continue
                        info = child.stat(follow_symlinks=False)
                    except FileNotFoundError:
                        continue
                    if stat.S_ISREG(info.st_mode) and info.st_dev == device:
                        yield dict(path=child.path, size=info.st_blocks * 512, kind="file")
        return heapq.nlargest(1000, entries(), key=lambda row: row["size"])
    if kind == "services":
        if not shutil.which("systemctl"):
            return dict(status="missing", rows=[])
        if not os.path.isdir("/run/systemd/system"):
            return dict(status="inactive", rows=[])
        result = run(["systemctl","list-units","--all","--plain","--no-legend","--no-pager","--type=service,timer"])
        rows = []
        for line in result.splitlines():
            cols=line.split()
            if len(cols)>=4: rows.append(dict(name=cols[0],state=cols[2]))
        return dict(status="ready", rows=sorted(rows,key=lambda r:(r["state"]!="failed",r["name"])))
    if kind == "supervisorServices":
        return supervisor_services()
    if kind == "unitConfig":
        unit = data["unit"]
        if not isinstance(unit, str) or len(unit) > 255 or not re.fullmatch(r"[A-Za-z0-9_.@:\\\\-]+\.(?:service|timer)", unit):
            raise ValueError("systemd 单元名称无效")
        properties = run(["systemctl", "show", "--property=FragmentPath,DropInPaths", "--", unit])
        paths = []
        for line in properties.splitlines():
            key, _, value = line.partition("=")
            if key == "FragmentPath" and os.path.isabs(value):
                paths.insert(0, value)
            if key == "DropInPaths":
                paths.extend(p for p in re.split(r"(?<=\.conf) +(?=/)", value) if os.path.isabs(p))
        return list(dict.fromkeys(paths))
    if kind == "journal":
        minutes=data["minutes"]
        if minutes not in (15,60,1440): raise ValueError("时间范围无效")
        return run(["journalctl","--no-pager","-o","short-iso","-n","100","--since",str(minutes)+" minutes ago","--unit="+data["unit"]]).splitlines()
    if kind == "containers":
        fmt='{{.ID}}|{{.Names}}|{{.Image}}|{{.State}}|{{.Status}}|{{.Label "com.docker.compose.project"}}'
        rows=[]
        for line in docker("ps","-a","--no-trunc","--format",fmt).splitlines():
            cid,name,image,state,status,project=line.split("|",5)
            rows.append(dict(id=cid,name=name,image=image,state=state,status=status,project=project or "独立容器"))
        return sorted(rows,key=lambda r:(r["project"],r["name"]))
    if kind in ("dockerContainerAction", "logs"):
        cid=data.get("id")
        if not isinstance(cid, str) or not re.fullmatch(r"[a-f0-9]{64}",cid):
            raise ValueError("请刷新后选择 Docker 容器")
        if kind == "dockerContainerAction":
            if os.geteuid() != 0:
                raise ValueError("管理 Docker 容器需要 root 权限")
            action=data.get("action")
            if action not in ("start", "stop", "restart"):
                raise ValueError("未知容器操作")
        elif data.get("lines") not in (50,100,200):
            raise ValueError("请选择日志行数")
        fmt="{{.Id}}|{{.State.Status}}|{{.State.ExitCode}}|{{.RestartCount}}"
        actual,state,exit_code,restarts=docker("inspect","--type","container","--format",fmt,cid).strip().split("|")
        if actual != cid:
            raise ValueError("容器已变化，请刷新列表")
        if kind == "dockerContainerAction":
            allowed={"start":("created","exited"), "stop":("running","restarting"), "restart":("running",)}
            if state not in allowed[action]:
                raise ValueError("容器状态已变化，请刷新后重试")
            docker(action,cid,timeout=100)
            return True
        # Docker routes container stderr to the CLI's stderr.
        output=run(["docker","--host","unix:///var/run/docker.sock","logs","--timestamps","--tail",str(data["lines"]),cid],combined=True)
        return dict(lines=output[-200000:].splitlines(),exit=int(exit_code),restarts=int(restarts),running=state=="running")
    if kind=="firewall": return firewall_status(allow_terminal=True)
    if kind=="apply":
        fw=firewall_status()
        activating = data.get("enable") is True
        if activating != (fw["active"] is False):
            raise ValueError("防火墙状态已变化，请刷新后重新审查")
        if activating and (os.geteuid() != 0 or not re.fullmatch(r"[0-9a-f]{64}", data.get("token", ""))):
            raise ValueError("启用防火墙需要 root 权限及 SSH 回连验证")
        binary = "firewall-offline-cmd" if activating else "firewall-cmd"
        if data.get("manager", "ufw") != fw["manager"] or data.get("zone") != fw.get("zone"):
            raise ValueError("管理工具或默认区域已变化，请刷新后重新审查")
        rules=data["rules"]
        if any(r.get("direction", "in") not in ("in", "out") for r in rules):
            raise ValueError("规则方向无效")
        for r in rules:
            if r.get("blocklist") and (r["action"] != "deny" or r.get("direction") == "out"):
                raise ValueError("黑名单只支持拒绝入站")
            if r.get("iface") and fw["manager"] != "ufw":
                raise ValueError("网卡规则需要 UFW")
            if r.get("zone") and (fw["manager"] != "firewalld" or r.get("direction") == "out"):
                raise ValueError("区域仅适用于 firewalld 入站规则")
            if r.get("direction") == "out" or r["action"] != "deny":
                continue
            if r["port"] is not None and (r["protocol"] == "udp" or r["port"] != fw["port"]):
                continue
            if r["port"] is None or r.get("blocklist"):
                peer = ipaddress.ip_address(fw["peer"])
                if isinstance(peer, ipaddress.IPv6Address):
                    peer = peer.ipv4_mapped or peer
                if peer not in ipaddress.ip_network(r["source"]):
                    continue
            raise ValueError("拒绝规则涉及当前 SSH 端口")
        interfaces = {r["iface"] for r in rules if r.get("iface")}
        if interfaces and not interfaces.issubset(name for _, name in socket.if_nameindex()):
            raise ValueError("所选网卡已变化，请刷新后重新选择")
        zones = {r["zone"] for r in rules if r.get("zone")}
        if zones and not zones.issubset(run([binary, "--get-zones"]).split()):
            raise ValueError("所选区域已变化，请刷新后重新选择")
        if fw["manager"] == "firewalld" and any(r.get("direction") == "out" for r in rules):
            if activating:
                prepare_outbound_policy(False, offline=True)
            else:
                prepare_outbound_policy(data.get("allowPolicyReload") is True)
            if firewall_status().get("zone") != fw["zone"]:
                raise ValueError("默认区域已变化，请刷新后重新审查")
        done=0
        for r in rules:
            try:
                outbound = r.get("direction") == "out"
                if fw["manager"] == "firewalld":
                    action = "accept" if r["action"] == "allow" else "drop"
                    field = "destination" if outbound else "source"
                    priority = ' priority="-10"' if r.get("blocklist") else ""
                    base = 'rule{} family="ipv4" {} address="{}"'.format(priority, field, r["source"])
                    scope = "--policy=" + OUTBOUND_POLICY if outbound else "--zone=" + (r.get("zone") or fw["zone"])
                    protocols = ("tcp", "udp", "sctp", "dccp") if r["protocol"] == "all" and r["port"] is not None else (r["protocol"],)
                    for index, protocol in enumerate(protocols):
                        rule = base
                        if r["port"] is not None:
                            rule += ' port port="{}" protocol="{}"'.format(r["port"], protocol)
                        args = [binary, scope, "--add-rich-rule=" + rule + " " + action]
                        try:
                            run(args)
                        except (ValueError, OSError) as error:
                            if len(protocols) == 1:
                                raise
                            raise ValueError("ALL 已完成 {}/{} 个协议，{} 失败：{}".format(index, len(protocols), protocol.upper(), error)) from error
                        if activating: continue
                        try:
                            run(args + ["--permanent"])
                        except (ValueError, OSError) as error:
                            raise ValueError("{} 运行时规则已添加，永久保存失败，请重试：{}".format(protocol.upper(), error)) from error
                    done += 1
                    continue
                source, target = ("0.0.0.0/0", r["source"]) if outbound else (r["source"], "0.0.0.0/0")
                args = ["ufw"]
                if r.get("blocklist"):
                    args.append("prepend")
                args.extend([r["action"], "out" if outbound else "in"])
                if r.get("iface"):
                    args.extend(["on", r["iface"]])
                if r["port"] is not None and r["protocol"] != "all":
                    args.extend(["proto", r["protocol"]])
                args.extend(["from", source, "to", target])
                if r["port"] is not None:
                    args.extend(["port", str(r["port"])])
                if r["note"]: args.extend(["comment",r["note"]])
                run(args)
                done+=1
            except (OSError, ValueError) as e:
                if activating:
                    raise ValueError("防火墙尚未启用，部分规则可能已写入离线配置：" + str(e)) from e
                return dict(done=done,error=str(e))
        if activating:
            protect_ssh(fw)
            if fw["manager"] == "firewalld":
                run(["firewall-offline-cmd", "--check-config"])
            start, stop = activation_commands(fw["manager"])
            if firewall_status()["active"] is not False:
                raise ValueError("防火墙状态已变化，请刷新后重新审查")
            arm_rollback(guard, data["token"], stop)
            run(start, 30)
            # In a container firewalld forks before it registers on the system bus.
            deadline = time.monotonic() + 10
            while firewall_status()["active"] is not True:
                if time.monotonic() >= deadline:
                    raise ValueError("防火墙启动未确认，请稍后刷新")
                time.sleep(0.25)
        return dict(done=done,error="")
    raise ValueError("未知工具")

if __name__ == "__main__":
    try:
        request=json.load(sys.stdin)
        print(json.dumps({"data":handle(request["kind"],request["input"])},ensure_ascii=True))
    except Exception as exc:
        print(json.dumps({"error":str(exc)[:800]},ensure_ascii=True))
