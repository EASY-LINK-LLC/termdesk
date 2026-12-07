"""Official package repositories for a single TermDesk transaction."""
import fcntl
import hashlib
import os
from pathlib import Path
import pwd
import re
import shlex
import subprocess
import tempfile
import time
import urllib.request


def platform_release():
    fields = {}
    for line in Path("/etc/os-release").read_text().splitlines():
        key, _, value = line.partition("=")
        if key in ("ID", "VERSION_CODENAME", "VERSION_ID", "NAME"):
            parts = shlex.split(value)
            fields[key] = parts[0] if parts else ""
    return fields


def write_atomic(path, data):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as stream:
        tmp = Path(stream.name)
        try:
            stream.write(data)
            stream.flush()
            tmp.chmod(0o644)
            os.replace(str(tmp), str(path))
        finally:
            if tmp.exists():
                tmp.unlink()


def official_key(path, url):
    if path.is_file() and time.time() - path.stat().st_mtime < 86400:
        return
    with urllib.request.urlopen(url, timeout=30) as response:
        key = response.read(65537)
    if not key.startswith(b"-----BEGIN PGP PUBLIC KEY BLOCK-----") or len(key) > 65536:
        raise ValueError("官方仓库签名公钥格式无效")
    write_atomic(path, key)


def apt_source(directory, distro, suite, arch, vendor):
    if not re.fullmatch(r"[a-z][a-z0-9-]+", suite) or not re.fullmatch(r"[a-z0-9]+", arch):
        raise ValueError("无法识别发行版代号或体系架构")
    if distro == "debian":
        base = "https://deb.debian.org/debian"
        security = "https://deb.debian.org/debian-security"
        components = "main"
    else:
        ports = arch not in ("amd64", "i386")
        base = "https://ports.ubuntu.com/ubuntu-ports" if ports else "https://archive.ubuntu.com/ubuntu"
        security = base if ports else "https://security.ubuntu.com/ubuntu"
        components = "main restricted universe multiverse"
    archive_key = "/usr/share/keyrings/" + distro + "-archive-keyring.gpg"
    def entry(url, release, sections, key):
        return "deb [arch={} signed-by={}] {} {} {}".format(arch,key,url,release,sections)
    entries = [entry(base, suite, components, archive_key), entry(base, suite+"-updates", components, archive_key),
               entry(security, suite+"-security", components, archive_key)]
    if vendor == "docker":
        url = "https://download.docker.com/linux/" + distro
        key = directory / "docker.asc"
        official_key(key, url + "/gpg")
        entries.append(entry(url, suite, "stable", key))
    if vendor == "mysql":
        key = directory / "mysql.asc"
        official_key(key, "https://repo.mysql.com/RPM-GPG-KEY-mysql-2025")
        entries.append(entry("https://repo.mysql.com/apt/debian", suite, "mysql-8.4-lts", key))
    listing = directory / "official.list"
    body = ("\n".join(entries)+"\n").encode()
    if not listing.exists() or listing.read_bytes() != body:
        write_atomic(listing, body)
    lists = directory / "lists"
    lists.mkdir(exist_ok=True)
    opts = ["-o","Dir::Etc::sourcelist="+str(listing),"-o","Dir::Etc::sourceparts=-",
            "-o","Dir::State::lists="+str(lists),"-o","Dir::Cache::pkgcache=","-o","Dir::Cache::srcpkgcache=",
            "-o","Acquire::Retries=1","-o","Acquire::https::Timeout=25",
            "-o","Acquire::AllowInsecureRepositories=false","-o","APT::Get::AllowUnauthenticated=false"]
    stamp = directory / "updated"
    if not (stamp.exists() and time.time()-stamp.stat().st_mtime < 3600 and any(lists.glob("*_Packages*"))):
        run_source(["apt-get",*opts,"-o","APT::Update::Error-Mode=any","update","-q"])
        stamp.touch()
    return opts


def rpm_source(directory, distro, major, arch, vendor):
    if not re.fullmatch(r"[0-9]+", major) or not re.fullmatch(r"[a-zA-Z0-9_]+", arch):
        raise ValueError("无法识别 RPM 发行版或体系架构")
    if distro == "centos" and int(major) < 9:
        raise ValueError("该 CentOS 版本的官方维护仓库已停止服务")
    if distro == "rocky":
        root = "https://dl.rockylinux.org/pub/rocky/" + major
        key = "file:///etc/pki/rpm-gpg/RPM-GPG-KEY-Rocky-" + major
        if major == "8":
            key = "file:///etc/pki/rpm-gpg/RPM-GPG-KEY-rockyofficial"
    else:
        root = "https://mirror.stream.centos.org/" + major + "-stream"
        key = "file:///etc/pki/rpm-gpg/RPM-GPG-KEY-centosofficial"
    repos = [(n, root+"/"+n+"/"+arch+"/os/", key) for n in ("BaseOS","AppStream")]
    if vendor == "docker":
        url = "https://download.docker.com/linux/" + ("rhel" if distro == "rocky" else "centos")
        repos.append(("docker",url+"/"+major+"/"+arch+"/stable/",url+"/gpg"))
    elif vendor == "epel":
        builder = "PowerTools" if major == "8" else "CRB"
        repos.append((builder,root+"/"+builder+"/"+arch+"/os/",key))
        # EPEL 10 tracks individual RHEL minor releases.
        epel_release = major if int(major)<10 else major+".0"
        if int(major)>=10:
            minor = platform_release()["VERSION_ID"]
            epel_release = minor if "." in minor else major
        epel_url = "https://dl.fedoraproject.org/pub/epel/"
        repos.append(("epel",epel_url+epel_release+"/Everything/"+arch+"/",epel_url+"RPM-GPG-KEY-EPEL-"+major))
    content = "".join("[td-{0}]\nname={0}\nbaseurl={1}\ngpgkey={2}\ngpgcheck=1\nsslverify=1\n"
                      "enabled=1\nskip_if_unavailable=0\nmetadata_expire=1h\n\n".format(*r) for r in repos)
    file = directory/"official.repo"
    if not file.exists() or file.read_text()!=content:
        write_atomic(file,content.encode())
    return ["--setopt=reposdir="+str(directory),"--disablerepo=*","--enablerepo=td-*",
            "--setopt=cachedir="+str(directory/"metadata"),
            "--setopt=retries=2","--setopt=timeout=25"]


def run_source(args):
    result = subprocess.run(args, stdout=subprocess.PIPE,stderr=subprocess.STDOUT,timeout=240,encoding="utf-8",errors="replace")
    if result.returncode:
        raise ValueError("官方软件源更新失败：" + result.stdout.strip()[-650:])


def prepare_official(product):
    os.environ.update(PATH="/usr/sbin:/usr/bin:/sbin:/bin",LC_ALL="C")
    release = platform_release()
    distro = release.get("ID","")
    if distro not in ("debian","ubuntu","rocky","centos"):
        raise ValueError("官方源安装支持 Ubuntu、Debian、CentOS Stream 和 Rocky Linux")
    apt = distro in ("ubuntu","debian")
    arch = subprocess.check_output(["dpkg","--print-architecture"] if apt else ["rpm","--eval","%{_arch}"]).decode().strip()
    suite = release.get("VERSION_CODENAME","") if apt else release["VERSION_ID"].split(".")[0]
    vendor = "base"
    if product == "docker":
        vendor = "docker"
    elif product == "mysql" and distro=="debian":
        if arch != "amd64":
            raise ValueError("Oracle MySQL 官方 Debian APT 仓库未提供此架构的 MySQL Server 包（"+arch+"）")
        vendor = "mysql"
    elif product=="supervisor" and not apt:
        vendor = "epel"
    uid = os.geteuid()
    parent = Path("/var/cache") if uid == 0 else Path(pwd.getpwuid(uid).pw_dir)/".cache"
    path = parent/"termdesk-software"/hashlib.sha256("|".join([distro,suite,arch,vendor]).encode()).hexdigest()[:24]
    path.mkdir(parents=True,exist_ok=True,mode=0o755 if uid==0 else 0o700)
    fd = os.open(str(path),os.O_RDONLY|os.O_DIRECTORY)
    try:
        fcntl.flock(fd,fcntl.LOCK_EX)
        opts = apt_source(path,distro,suite,arch,vendor) if apt else rpm_source(path,distro,suite,arch,vendor)
    finally:
        os.close(fd)
    return ("apt" if apt else "dnf"),opts


def install_official(product, manager, packages, downgrade):
    actual, opts = prepare_official(product)
    if actual != manager:
        raise ValueError("包管理器已变化，请刷新软件版本")
    if manager=="apt":
        os.environ["DEBIAN_FRONTEND"]="noninteractive"
        args=["apt-get",*opts,"-o","Dpkg::Options::=--force-confold","--no-remove","-y"]
        if downgrade:
            args.append("--allow-downgrades")
        args+=["install"]+[n+"="+v for n,v in packages.items()]
    else:
        args=["dnf",*opts,"-y","install"]+[n+"-"+v for n,v in packages.items()]
    subprocess.run(args,check=True)
    if product=="docker":
        subprocess.run(["docker","compose","version"],check=True)
