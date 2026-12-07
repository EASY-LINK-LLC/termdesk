# Loaded before linux-operations.py in the same isolated interpreter.
import fcntl
import hashlib
import pwd
import resource
from pathlib import Path

TCP = Path("/proc/sys/net/ipv4")
SYSCTL_FILE = Path("/etc/sysctl.d/99-termdesk-congestion.conf")
HEADER = "# Managed by TermDesk\n"


def optional_text(path):
    try:
        return Path(path).read_text().strip()
    except OSError:
        return None


def optional_command(args):
    try:
        return run(args).strip()
    except (OSError, ValueError):
        return None


def managed_text(path):
    if path.is_symlink():
        raise ValueError("配置路径是符号链接，请先检查 " + str(path))
    try:
        return path.read_text()
    except FileNotFoundError:
        return None


def revision(value):
    return hashlib.sha256(value.encode()).hexdigest() if value is not None else "absent"


def replace_config(path, text):
    if text is None:
        path.unlink()
        return
    path.parent.mkdir(mode=0o755, exist_ok=True)
    with tempfile.NamedTemporaryFile(mode="w", dir=str(path.parent), delete=False) as temp:
        try:
            temp.write(text)
            temp.flush()
            os.fchmod(temp.fileno(), 0o644)
            os.replace(temp.name, str(path))
        finally:
            if os.path.exists(temp.name):
                os.unlink(temp.name)


def properties(unit):
    if not isinstance(unit, str) or len(unit) > 255 or not re.fullmatch(r"(?:[A-Za-z0-9_:@.-]|\\x[0-9a-fA-F]{2})+\.service", unit):
        raise ValueError("请选择有效的 systemd 服务")
    output = run(["systemctl", "show", "--property=Id,LoadState,ActiveState,MainPID,ControlGroup,LimitNOFILESoft,LimitNOFILE", "--", unit])
    props = dict(line.split("=", 1) for line in output.splitlines() if "=" in line)
    if props.get("LoadState") != "loaded" or props.get("Id") != unit:
        raise ValueError("服务已变化，请刷新列表")
    return props


def process_limit(pid):
    match = re.search(r"^Max open files\s+(\S+)\s+(\S+)", optional_text("/proc/{}/limits".format(pid)) or "", re.M)
    try:
        used = len(os.listdir("/proc/{}/fd".format(pid)))
    except OSError:
        used = None
    return dict(pid=pid, used=used, soft=match[1] if match else None, hard=match[2] if match else None)


def service_pids(props):
    pid = props.get("MainPID", "0")
    pids = [pid] if pid.isdigit() and pid != "0" else []
    group = props.get("ControlGroup", "")
    if group.startswith("/") and ".." not in group.split("/"):
        for root in ("/sys/fs/cgroup", "/sys/fs/cgroup/systemd"):
            members = optional_text(root + group + "/cgroup.procs")
            if members:
                pids.extend(p for p in members.split() if p.isdigit() and p != pid)
                break
    return pids


def pam_limits(service="sshd", seen=None):
    seen = set() if seen is None else seen
    if service in seen or not re.fullmatch(r"[A-Za-z0-9_.-]+", service):
        return False
    seen.add(service)
    for line in (optional_text("/etc/pam.d/" + service) or "").splitlines():
        fields = line.split("#", 1)[0].split()
        if fields[:1] == ["@include"] and len(fields) == 2 and pam_limits(fields[1], seen):
            return True
        if fields and fields[0].lstrip("-") == "session":
            if any(field.split("/")[-1] == "pam_limits.so" for field in fields):
                return True
            if len(fields) >= 3 and fields[1] in ("include", "substack") and pam_limits(fields[2], seen):
                return True
    return False


def limit_target(data):
    unit = data.get("unit", "")
    if unit:
        props = properties(unit)
        path = Path("/etc/systemd/system") / (unit + ".d") / "99-termdesk-nofile.conf"
        return path, props
    user = data["login"]
    if not re.fullmatch(r"[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,63}\$?", user):
        raise ValueError("当前登录用户名不适用于 PAM 配置")
    pwd.getpwnam(user)
    return Path("/etc/security/limits.d") / ("99-termdesk-" + user + "-nofile.conf"), None


def limits_info(data):
    path, props = limit_target(data)
    saved = managed_text(path)
    values = re.findall(r"\d+", saved.splitlines()[-1]) if saved and props else []
    if saved and not props:
        values = re.findall(r"\s(?:soft|hard) nofile (\d+)$", saved, re.M)
    pids = service_pids(props) if props else []
    soft, hard = (props["LimitNOFILESoft"], props["LimitNOFILE"]) if props else resource.getrlimit(resource.RLIMIT_NOFILE)
    sshd = optional_command(["sshd", "-T"]) if not props and os.geteuid() == 0 else None
    use_pam = re.search(r"^usepam (yes|no)$", sshd or "", re.M)
    return dict(usePam=(use_pam[1] == "yes") if use_pam else None, target=data.get("unit") or data["login"], soft=str(soft), hard=str(hard),
                saved=values if len(values) == 2 else [], version=revision(saved), path=str(path),
                pam=None if props else pam_limits(), active=bool(props and props.get("ActiveState") == "active"),
                processes=[process_limit(p) for p in pids[:40]], processCount=len(pids))


def pressure_sample():
    vm = dict(line.split() for line in (optional_text("/proc/vmstat") or "").splitlines() if len(line.split()) == 2)
    lines = [line.split()[1:] for line in (optional_text("/proc/net/netstat") or "").splitlines() if line.startswith("TcpExt:")]
    tcp = dict(zip(*lines[:2])) if len(lines) >= 2 else {}
    return [int(v) if v is not None else None for v in (vm.get("pswpin"), vm.get("pswpout"), tcp.get("ListenOverflows"))]


def tuning_info(data):
    available = (optional_text(TCP / "tcp_available_congestion_control") or "").split()
    bbr_module = "bbr" not in available and optional_command(["modinfo", "-F", "name", "tcp_bbr"]) == "tcp_bbr"
    iface = network()["defaultName"]
    queues = optional_command(["ss", "-H", "-lnt"])
    listeners = []
    for line in (queues or "").splitlines():
        fields = line.split()
        if len(fields) >= 4 and fields[1].isdigit() and fields[2].isdigit():
            listeners.append(dict(address=fields[3], queued=int(fields[1]), limit=int(fields[2])))
    mem = dict(line.split(":", 1) for line in contents("/proc/meminfo").splitlines() if ":" in line)
    def kib(key):
        return int(mem[key].split()[0]) if key in mem else None
    before = pressure_sample()
    start = time.monotonic()
    time.sleep(0.5)
    after = pressure_sample()
    elapsed = time.monotonic() - start
    delta = [b-a if a is not None and b is not None and b >= a else None for a,b in zip(before, after)]
    page = os.sysconf("SC_PAGE_SIZE")
    saved = managed_text(SYSCTL_FILE)
    return dict(host=socket.gethostname(), algorithm=optional_text(TCP / "tcp_congestion_control"), available=available, bbrModule=bbr_module,
                savedAlgorithm=(saved or "").strip().split("=")[-1].strip(), version=revision(saved),
                iface=iface, qdisc=optional_command(["tc", "qdisc", "show", "dev", iface]) if iface else None,
                listeners=sorted(listeners, key=lambda row: -row["queued"])[:100], listenersTotal=len(listeners) if queues is not None else None,
                somax=optional_text("/proc/sys/net/core/somaxconn"), syn=optional_text(TCP / "tcp_max_syn_backlog"),
                overflows=delta[2], seconds=round(elapsed, 2),
                connCount=optional_text("/proc/sys/net/netfilter/nf_conntrack_count"), connMax=optional_text("/proc/sys/net/netfilter/nf_conntrack_max"),
                swapTotal=kib("SwapTotal"), swapFree=kib("SwapFree"), memAvailable=kib("MemAvailable"),
                swapRates=[round(d*page/elapsed) if d is not None else None for d in delta[:2]],
                swappiness=optional_text("/proc/sys/vm/swappiness"), nrOpen=optional_text("/proc/sys/fs/nr_open"),
                fileNr=(optional_text("/proc/sys/fs/file-nr") or "").split(), login=data["login"])


def check_config(path, expected):
    old = managed_text(path)
    if revision(old) != expected:
        raise ValueError("配置已变化，请刷新后重新审查")
    if old is not None and not old.startswith(HEADER):
        raise ValueError("检测到已有的非 TermDesk 配置，请检查 " + str(path))
    return old


def change_algorithm(data):
    current = TCP / "tcp_congestion_control"
    algo = data["algorithm"]
    if current.read_text().strip() != data["previous"]:
        raise ValueError("当前拥塞控制算法已变化，请刷新")
    if not isinstance(algo, str) or not re.fullmatch(r"[a-zA-Z0-9_]{1,32}", algo):
        raise ValueError("无效拥塞控制算法")
    check_config(SYSCTL_FILE, data["version"])
    if algo == "bbr" and algo not in (TCP / "tcp_available_congestion_control").read_text().split():
        run(["modprobe", "tcp_bbr"])
    if algo not in (TCP / "tcp_available_congestion_control").read_text().split():
        raise ValueError("当前内核未注册所选算法")
    current.write_text(algo + "\n")
    try:
        if current.read_text().strip() != algo:
            raise ValueError("内核回读值与目标不一致")
        if data.get("persist") is True:
            replace_config(SYSCTL_FILE, HEADER + "net.ipv4.tcp_congestion_control = " + algo + "\n")
    except BaseException:
        current.write_text(data["previous"] + "\n")
        raise
    return "已核对运行值 " + algo + ("，已写入启动配置" if data.get("persist") else "，已应用到后续新连接")


def change_limits(data):
    path, props = limit_target(data)
    old = check_config(path, data["version"])
    soft, hard = data["soft"], data["hard"]
    if type(soft) is not int or type(hard) is not int or not 1 <= soft <= hard <= int(contents("/proc/sys/fs/nr_open")):
        raise ValueError("软限制须为正整数，且不超过硬限制及内核上限")
    if props:
        if [props["LimitNOFILESoft"], props["LimitNOFILE"]] != data["previous"]:
            raise ValueError("服务限制已变化，请刷新")
        body = "[Service]\nLimitNOFILE={}:{}\n".format(soft, hard)
    else:
        body = "{0} soft nofile {1}\n{0} hard nofile {2}\n".format(data["login"], soft, hard)
    replace_config(path, HEADER + body)
    if not props:
        return "已保存登录用户限制，下次通过 PAM 登录后核对实际值"
    try:
        run(["systemctl", "daemon-reload"])
        updated = properties(data["unit"])
        if (updated["LimitNOFILESoft"], updated["LimitNOFILE"]) != (str(soft), str(hard)):
            raise ValueError("systemd 加载值与目标不一致，请检查其他 drop-in")
    except BaseException:
        replace_config(path, old)
        run(["systemctl", "daemon-reload"])
        raise
    if data.get("restart") is True:
        try:
            run(["systemctl", "try-restart", "--", data["unit"]], timeout=60)
        except (OSError, ValueError) as exc:
            raise ValueError("配置已保存，服务重启未确认：" + str(exc))
        pids = service_pids(properties(data["unit"]))
        if not pids:
            return "配置已保存，当前没有可核对的服务进程"
        limits = [process_limit(p) for p in pids[:40]]
        if any((p["soft"], p["hard"]) != (str(soft), str(hard)) for p in limits):
            return "配置已保存，部分进程实际限制与配置不同，请查看进程列表"
        return "配置已保存，已核对服务进程实际限制"
    return "已保存，待服务重启" if props["ActiveState"] == "active" else "已保存，服务下次启动生效"


def apply_tuning(data):
    if os.geteuid() != 0:
        raise ValueError("请切换到 root 后重新审查")
    with open("/run/termdesk-tuning.lock", "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if data["setting"] == "algorithm":
            return change_algorithm(data)
        if data["setting"] == "nofile":
            return change_limits(data)
        raise ValueError("未知优化项")
