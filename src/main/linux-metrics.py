# Shared by the read-only metrics command and the Linux tuning helper.
import json
import os
import re
import sys
import time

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

def mounts(local_only=False):
    rows = []
    for line in contents("/proc/self/mountinfo").splitlines():
        left, right = line.split(" - ",1)
        fstype = right.split()[0]
        if fstype in ("proc","sysfs","devpts","cgroup","cgroup2","debugfs","tracefs","squashfs","tmpfs","devtmpfs","mqueue","nsfs","autofs"):
            continue
        path = re.sub(r"\\([0-7]{3})", lambda m: chr(int(m[1],8)), left.split()[4])
        # Avoid probing remote filesystems and container overlays on every tick.
        if local_only and path != "/" and not right.split()[1].startswith("/dev/"):
            continue
        if not os.path.isdir(path): continue
        try: st = os.statvfs(path)
        except OSError: continue
        if st.f_blocks:
            rows.append(dict(path=path,total=st.f_blocks*st.f_frsize,
                        used=(st.f_blocks-st.f_bfree)*st.f_frsize,
                        inodes=round(100*(st.f_files-st.f_ffree)/st.f_files) if st.f_files else 0))
    return rows


def performance():
    if not sys.platform.startswith("linux"):
        raise ValueError("机器性能仅支持 Linux 主机")
    with open("/proc/stat") as stream:
        # Guest time is already counted in user and nice.
        ticks = [int(n) for n in stream.readline().split()[1:9]]
        cores = sum(line.startswith("cpu") for line in stream)
    cpu = dict(total=sum(ticks), idle=sum(ticks[3:5]), cores=cores)
    mem = {}
    for line in contents("/proc/meminfo").splitlines():
        key, value = line.split(":", 1)
        mem[key] = int(value.split()[0]) * 1024
    total = mem["MemTotal"]
    available = mem.get("MemAvailable")
    if available is None:
        available = sum(mem.get(k, 0) for k in ("MemFree", "Buffers", "Cached", "SReclaimable")) - mem.get("Shmem", 0)
    memory = dict(total=total, used=max(0, min(total, total - available)))
    return dict(cpu=cpu, memory=memory, network=network(), disks=mounts(local_only=True))


def metrics_main():
    try:
        kind = json.load(sys.stdin)["kind"]
        probe = {"performance": performance, "network": network, "mounts": mounts}[kind]
        print(json.dumps({"data": probe()}))
    except Exception as exc:
        print(json.dumps({"error": str(exc)[:800]}))
