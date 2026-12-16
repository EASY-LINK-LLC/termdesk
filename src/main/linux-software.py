"""Query installed and installable packages on the SSH host. No package writes here."""
import json
import os
import re
import shutil
import subprocess
import sys

os.environ.update(LC_ALL="C", PATH="/usr/sbin:/usr/bin:/sbin:/bin")
PRODUCTS = {
    "systemd": (["systemd"], ["systemd"]),
    "docker": (["docker-ce", "docker.io"], ["docker-ce", "moby-engine"]),
    "nginx": (["nginx"], ["nginx"]),
    "supervisor": (["supervisor"], ["supervisor"]),
}
VERSION = re.compile(r"[A-Za-z0-9][A-Za-z0-9:.+~_^-]{0,199}")
COMPOSE = ["docker-compose-plugin", "docker-compose-v2", "docker-compose"]


source_options = []

def query(args, accepted=(0,)):
    if args[0] in ("apt-cache", "dnf"):
        args = [args[0], *source_options, *args[1:]]
    result = subprocess.run(args, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                            timeout=210 if args[0]=='dnf' else 45, encoding="utf-8", errors="replace")
    if result.returncode not in accepted:
        raise ValueError("无法查询软件源，请检查包索引和仓库连接：" + result.stderr[-350:].strip())
    return result.stdout


def database_inventory():
    containers = {product: [] for product in ("mysql", "postgresql", "redis")}
    result = dict(containers=containers, error="")
    if not shutil.which("docker"):
        result["error"] = "请先在常用软件中安装 Docker 和 Compose 插件"
        return result
    template = '{{.ID}}|{{.Names}}|{{.Image}}|{{.State}}|{{.Label "com.termdesk.database"}}|{{.Status}}|{{.Ports}}'
    try:
        # A read-only inventory must not wake a socket-activated Docker daemon.
        if os.path.isdir("/run/systemd/system") and shutil.which("systemctl"):
            socket = query(["systemctl", "show", "-p", "ActiveState", "--value", "docker.socket"], accepted=(0, 4))
            if socket.strip() == "active":
                engine = query(["systemctl", "show", "-p", "ActiveState", "--value", "docker.service"], accepted=(0, 4))
                if engine.strip() != "active":
                    result["error"] = "请先启动 Docker 服务"
                    return result
        rows = query(["docker", "--host", "unix:///var/run/docker.sock", "ps", "-a", "--no-trunc", "--format", template])
    except (ValueError, OSError, subprocess.TimeoutExpired) as exc:
        result["permissionDenied"] = "permission denied" in str(exc).lower()
        result["error"] = "无法读取 Docker 容器，请检查 Docker 服务和当前账户权限"
        return result
    for row in rows.splitlines():
        fields = row.split("|")
        if len(fields) != 7:
            continue
        cid, name, image, state, label, status, ports = fields
        repo = re.fullmatch(r"(?:(?:docker\.io/)?library/|docker\.io/)?(mysql|postgres|redis)(?::[\w.-]+)?(?:@sha256:[a-f0-9]{64})?", image)
        managed = label in containers and name == "termdesk-" + label
        product = label if managed else ({"mysql":"mysql", "postgres":"postgresql", "redis":"redis"}[repo[1]] if repo else None)
        if product:
            containers[product].append(dict(id=cid, name=name, image=image, state=state, managed=managed, status=status, ports=ports))
    return result


def inventory(patterns):
    if shutil.which("dpkg-query") and shutil.which("apt-get"):
        manager = "apt"
        arch = query(["dpkg", "--print-architecture"]).strip()
        rows = query(["dpkg-query", "-W", "-f", r"${Package}|${Version}|${Architecture}|${db:Status-Status}\n"])
    elif shutil.which("rpm") and shutil.which("dnf"):
        manager = "dnf"
        arch = query(["rpm", "--eval", "%{_arch}"]).strip()
        rows = query(["rpm", "-qa", "--qf", r"%{NAME}|%{EPOCHNUM}:%{VERSION}-%{RELEASE}|%{ARCH}|installed\n"])
    else:
        return dict(manager="none", products={product: {} for product in patterns}, databases=database_inventory())
    products = {product: {} for product in patterns}
    matchers = {product: re.compile(patterns[product]) for product in patterns}
    for line in rows.splitlines():
        parts = line.split("|")
        if len(parts) != 4:
            continue
        name, version, architecture, state = parts
        if state != "installed" or architecture not in (arch, "all", "noarch") or not VERSION.fullmatch(version):
            continue
        for product, matcher in matchers.items():
            if matcher.fullmatch(name):
                products[product][name] = version[2:] if manager == "dnf" and version.startswith("0:") else version
                break
    return dict(manager=manager, products=products, databases=database_inventory())


def package_info():
    return dict(installed="", default="", versions=[])


def apt_packages(names):
    info = {name: package_info() for name in names}
    downloadable = {name: set() for name in names}
    for row in query(["apt-cache", "madison", *names]).splitlines():
        fields = [s.strip() for s in row.split("|")]
        if len(fields) == 3 and fields[0] in info and VERSION.fullmatch(fields[1]) and "Sources" not in fields[2]:
            downloadable[fields[0]].add(fields[1])
    current = None
    for line in query(["apt-cache", "policy", *names]).splitlines():
        if not line.startswith(" "):
            current = line.rstrip(":")
            continue
        if current not in info:
            continue
        item = info[current]
        parts = line.strip().split()
        if len(parts) == 2 and parts[0] in ("Installed:", "Candidate:"):
            if VERSION.fullmatch(parts[1]):
                item["installed" if parts[0] == "Installed:" else "default"] = parts[1]
        elif len(parts) >= 2 and parts[-1].lstrip("-").isdigit():
            version = parts[-2]
            if version in downloadable[current] or version == item["installed"]:
                if version not in item["versions"]:
                    item["versions"].append(version)
    for name, item in info.items():
        rank_versions(item, downloadable[name])
    return info


def rank_versions(item, available):
    ordered = item["versions"]
    installed = item["installed"]
    rank = ordered.index(installed) if installed in ordered else None
    item["versions"] = [(v, "install" if rank is None else
                         "same" if v == installed else "upgrade" if i < rank else "downgrade")
                        for i, v in enumerate(ordered) if v in available]


def rpm_packages(names):
    arch = query(["rpm", "--eval", "%{_arch}"]).strip()
    info = {n: package_info() for n in names if "*" not in n}
    available = {}
    for installed, args in (
        (False, ["dnf", "-q", "repoquery", "--available", "--qf", "%{name}|%{epoch}:%{version}-%{release}|%{arch};", *names]),
        (True, ["rpm", "-qa", "--qf", "%{NAME}|%{EPOCHNUM}:%{VERSION}-%{RELEASE}|%{ARCH};", *names])
    ):
        for row in query(args).strip().split(";"):
            fields = row.strip().split("|")
            if len(fields) != 3 or fields[2] not in (arch, "noarch"):
                continue
            name, version = fields[:2]
            if name not in info:
                continue
            version = re.sub(r"^(?:\(none\)|0):", "", version)
            if not VERSION.fullmatch(version):
                continue
            item = info.setdefault(name, package_info())
            if installed:
                item["installed"] = version
            else:
                available.setdefault(name, set()).add(version)
            if version not in item["versions"]:
                item["versions"].append(version)
    for name, item in info.items():
        if not item["versions"]:
            continue
        # Let RPM order EVRs (including epoch), even when Python RPM bindings are absent.
        values = ",".join('"' + v + '"' for v in item["versions"])
        script = ('%{lua:local v={' + values + '}; local function evr(s) local e,r=s:match("^(%d+):(.*)$"); '
                  'return tonumber(e) or 0,r or s end; table.sort(v,function(a,b) local x,p=evr(a); '
                  'local y,q=evr(b); if x~=y then return x>y end; local pv,pr=p:match("^(.*)%-(.*)$"); '
                  'local qv,qr=q:match("^(.*)%-(.*)$"); local cmp=rpm.vercmp(pv,qv); '
                  'if cmp~=0 then return cmp>0 end; return rpm.vercmp(pr,qr)>0 end); print(table.concat(v," "))}')
        ordered = query(["rpm", "--eval", script]).split()
        if set(ordered) != set(item["versions"]):
            raise ValueError("无法比较 RPM 软件包版本")
        item["versions"] = ordered
        downloadable = available.get(name, set())
        item["default"] = next((v for v in ordered if v in downloadable), "")
        rank_versions(item, downloadable)
    return info


def catalog(product):
    if product not in PRODUCTS:
        raise ValueError("未知软件")
    apt = bool(shutil.which("apt-get") and shutil.which("apt-cache"))
    if not apt and not (shutil.which("dnf") and shutil.which("rpm")):
        raise ValueError("当前系统需要 APT 或 DNF 才能查询并安装软件")
    names = list(PRODUCTS[product][0 if apt else 1])
    extras = COMPOSE + ["docker-ce-cli"] if product == "docker" else []
    info = (apt_packages if apt else rpm_packages)(names + extras) if names or extras else {}
    primary = [n for n in info if n not in extras]
    primary.sort(key=lambda n: not bool(info[n]["installed"]))
    if product == "docker":
        primary = [next((n for n in primary if info[n]["installed"] or info[n]["versions"]), primary[0])]
    choices = []
    installed = {n: p["installed"] for n, p in info.items() if p["installed"]}
    reason = "当前软件源没有可安装版本，请检查主机的软件源和包索引"
    for name in primary:
        item = info[name]
        for version, action in item["versions"]:
            packages = {name: version}
            if product == "docker":
                if name == "docker-ce":
                    cli = next((v for v, _ in info["docker-ce-cli"]["versions"]
                                if v.split(":")[-1] == version.split(":")[-1]), "")
                    if not cli:
                        reason = "软件源缺少匹配版本的 Docker CLI"
                        continue
                    packages["docker-ce-cli"] = cli
                for plugin in COMPOSE:
                    candidate = info[plugin]["installed"] or info[plugin]["default"]
                    if not candidate or (plugin == "docker-compose" and not re.match(r"^(?:\d+:)?(?:[2-9]|\d{2,})\.", candidate)):
                        continue
                    if candidate == info[plugin]["installed"] or any(v == candidate for v, _ in info[plugin]["versions"]):
                        packages[plugin] = candidate
                        break
                else:
                    reason = "当前软件源缺少 Docker Compose 插件，请检查 Docker 软件源"
                    continue
                if action == "same" and any(installed.get(n) != v for n, v in packages.items()):
                    action = "complete"
            choices.append(dict(name=name, version=version, action=action, packages=packages,
                                preferred=version == item["default"]))
    return dict(manager="apt" if apt else "dnf", installed=installed, choices=choices,
                reason="" if choices else reason)


if __name__ == "__main__":
    try:
        request = json.load(sys.stdin)
        if request["kind"] == "softwareInventory":
            result = inventory(request["input"]["patterns"])
        else:
            product = request["input"]["product"]
            manager, source_options = prepare_official(product)
            result = catalog(product)
            if not result["choices"]:
                result["reason"] = result["reason"].replace("当前软件源没有可安装版本，请检查主机的软件源和包索引",
                                                           "官方软件源未发布与当前系统及架构匹配的软件包")
        print(json.dumps(dict(data=result)))
    except subprocess.TimeoutExpired:
        print(json.dumps(dict(error="查询软件源超时，请检查仓库连接后重试")))
    except (KeyError, OSError, ValueError) as exc:
        print(json.dumps(dict(error=str(exc)[:500])))
