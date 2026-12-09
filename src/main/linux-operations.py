# Sent to an isolated Python interpreter on the selected SSH host.
import configparser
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

def network():
    interfaces = []
    for line in contents("/proc/net/dev").splitlines()[2:]:
        name, values = line.rsplit(":", 1)
        name = name.strip()
        try:
            index = int(contents("/sys/class/net/" + name + "/ifindex"))
        except FileNotFoundError:
            continue
        nums = values.split()
        interfaces.append(dict(name=name, index=index, rx=nums[0], tx=nums[8]))
    routes = []
    for line in contents("/proc/net/route").splitlines()[1:]:
        parts = line.split()
        if parts[1] == "00000000" and parts[7] == "00000000" and int(parts[3],16) & 1:
            routes.append((int(parts[6]),parts[0]))
    if not routes and os.path.exists("/proc/net/ipv6_route"):
        for line in contents("/proc/net/ipv6_route").splitlines():
            parts=line.split()
            if parts[0]=="0"*32 and parts[1]=="00" and int(parts[8],16)&1 and not int(parts[8],16)&0x200:
                routes.append((int(parts[5],16),parts[9]))
    return dict(time=time.monotonic(), interfaces=interfaces, defaultName=min(routes)[1] if routes else "")

def mounts():
    rows = []
    for line in contents("/proc/self/mountinfo").splitlines():
        left, right = line.split(" - ",1)
        fstype = right.split()[0]
        if fstype in ("proc","sysfs","devpts","cgroup","cgroup2","debugfs","tracefs","squashfs","tmpfs","devtmpfs","mqueue","nsfs","autofs"):
            continue
        path = re.sub(r"\\([0-7]{3})", lambda m: chr(int(m[1],8)), left.split()[4])
        if not os.path.isdir(path): continue
        try: st = os.statvfs(path)
        except OSError: continue
        if st.f_blocks:
            rows.append(dict(path=path,total=st.f_blocks*st.f_frsize,
                        used=(st.f_blocks-st.f_bfree)*st.f_frsize,
                        inodes=round(100*(st.f_files-st.f_ffree)/st.f_files) if st.f_files else 0))
    return rows

def docker(*args):
    return run(["docker", "--host", "unix:///var/run/docker.sock", *args])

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
                        return dict(**connection, status="", active=None, terminalOnly=True)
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
            return dict(**connection, status="", active=None, terminalOnly=True)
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


def supervisor_sources(config):
    # supervisorctl reports group:process. Use the program's configured process naming scheme.
    def read_config(path):
        parser = configparser.RawConfigParser(strict=False, inline_comment_prefixes=(";", "#"))
        if not os.path.isfile(path) or os.path.getsize(path) > 4 * 1024 * 1024:
            raise ValueError("无法读取 Supervisor 配置文件")
        with open(path, encoding="utf-8") as stream:
            parser.read_file(stream)
        return parser

    main = read_config(config)
    base = os.path.dirname(config)
    files = [config]
    for pattern in main.get("include", "files", fallback="").split():
        pattern = pattern.replace("%(here)s", base)
        files.extend(sorted(glob.glob(os.path.join(base, pattern))))

    programs, groups = {}, {}
    for path in dict.fromkeys(files):
        parser = main if path == config else read_config(path)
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


def supervisor_services():
    if not shutil.which("supervisorctl"):
        raise ValueError("远端未安装 supervisorctl")
    config = next((p for p in ("/etc/supervisord.conf", "/etc/supervisor/supervisord.conf")
                   if os.path.isfile(p)), None)
    if not config:
        raise ValueError("未找到 Supervisor 系统配置文件")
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
    for row in rows:
        row["config"] = sources.get(row["name"], "")
    return rows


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
    if action not in ("start", "stop", "restart"):
        raise ValueError("未知服务操作")
    if os.geteuid() != 0:
        raise ValueError("请在当前终端切换到 root 后刷新")
    info = service_status(product)
    if info["state"] != ("stopped" if action == "start" else "running"):
        raise ValueError("服务状态已变化，请刷新后重试")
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


def handle(kind, data):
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
    if kind == "network": return network()
    if kind == "mounts": return mounts()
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
        fmt='{{.ID}}|{{.Names}}|{{.Image}}|{{.Status}}|{{.Label "com.docker.compose.project"}}'
        rows=[]
        for line in docker("ps","-a","--format",fmt).splitlines():
            cid,name,image,state,project=line.split("|",4)
            rows.append(dict(id=cid,name=name,image=image,state=state,project=project or "独立容器"))
        return sorted(rows,key=lambda r:(r["project"],not r["state"].startswith(("Exited","Restarting")),r["name"]))
    if kind == "logs":
        cid=data["id"]
        if not re.fullmatch(r"[a-f0-9]{12,64}",cid) or data["lines"] not in (50,100,200): raise ValueError("容器参数无效")
        info=json.loads(docker("inspect","--format","{{json .State}}",cid))
        restarts=int(docker("inspect","--format","{{.RestartCount}}",cid))
        # Docker routes container stderr to the CLI's stderr.
        output=run(["docker","--host","unix:///var/run/docker.sock","logs","--timestamps","--tail",str(data["lines"]),cid],combined=True)
        return dict(lines=output[-200000:].splitlines(),exit=info["ExitCode"],restarts=restarts)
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
