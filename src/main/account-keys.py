# Run the login-file modes as the SSH login user, never as the elevated shell.
import base64
import hashlib
import json
import os
import pwd
import shutil
import stat
import subprocess
import sys
import tempfile

LIMIT = 1024 * 1024


def read_file(path):
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        return b''
    with os.fdopen(fd, 'rb') as stream:
        st = os.fstat(stream.fileno())
        if not stat.S_ISREG(st.st_mode) or st.st_uid != os.geteuid() or st.st_nlink != 1:
            raise ValueError()
        data = stream.read(LIMIT + 1)
        if len(data) > LIMIT:
            raise ValueError()
        return data


def replace_file(path, before, after):
    if before == after:
        return
    fd, temp = tempfile.mkstemp(dir=os.path.dirname(path))
    try:
        with os.fdopen(fd, 'wb') as stream:
            stream.write(after)
            stream.flush()
            if os.path.exists(path):
                shutil.copystat(path, temp, follow_symlinks=False)
            os.fsync(stream.fileno())
        if read_file(path) != before:
            sys.exit(36)
        os.replace(temp, path)
    finally:
        if os.path.exists(temp):
            os.unlink(temp)


def inventory(data):
    rows, by_key = [], {}
    lines = data.splitlines(True)
    if len(lines) > 4096:
        raise ValueError()
    for line in lines:
        fp = None
        parts = line.strip().split(None, 2)
        if parts and not parts[0].startswith(b'#'):
            result = subprocess.run(['ssh-keygen', '-E', 'sha256', '-lf', '-'], input=line,
                                    stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
            if result.returncode == 0:
                fields = result.stdout.strip().split()
                fp = fields[1].decode('ascii')
                algo = fields[-1].strip(b'()').decode('ascii')
                # Entries with options (including CA entries) must retain their restrictions.
                plain = parts[0].startswith((b'ssh-', b'ecdsa-', b'sk-')) and not parts[0].endswith(b'-cert-v01@openssh.com')
                entry = by_key.setdefault(fp, dict(fingerprint=fp, algorithm=algo, restricted=False))
                entry['restricted'] |= not plain
                if len(by_key) > 512:
                    raise ValueError()
        rows.append((fp, line))
    return rows, by_key


def login_file(mode, path, plan):
    data = read_file(path)
    revision = hashlib.sha256(data).hexdigest()
    if mode != 'list' and revision != plan['revision']:
        sys.exit(36)
    rows, keys = inventory(data)
    if mode == 'list':
        print(json.dumps(dict(revision=revision, keys=list(keys.values()))))
        return
    remove = set(plan['remove'])
    if any(k not in keys or keys[k]['restricted'] for k in remove):
        sys.exit(36)
    if remove and not any(k not in remove and not v['restricted'] for k,v in keys.items()):
        sys.exit(37)
    after = b''.join(line for fp,line in rows if fp not in remove)
    for key in plan['add']:
        blob = key.split()[1]
        fp = 'SHA256:' + base64.b64encode(hashlib.sha256(base64.b64decode(blob)).digest()).decode().rstrip('=')
        if fp in remove or (fp in keys and keys[fp]['restricted']):
            sys.exit(36)
        if fp not in keys:
            if after and not after.endswith(b'\n'):
                after += b'\n'
            after += key.encode('ascii') + b'\n'
            keys[fp] = {}
    if len(after) > LIMIT or len(after.splitlines()) > 4096 or len(keys) - len(remove) > 512:
        raise ValueError()
    if mode == 'apply' and after != data:
        os.makedirs(os.path.dirname(path), mode=0o700, exist_ok=True)
        replace_file(path, data, after)


def revoke_signers(path, user, remove):
    # The PAM verifier accepts a .pub file only if its exact key is in signers.
    if not remove:
        return
    data = read_file(path)
    remaining = []
    for line in data.splitlines(True):
        parts = line.split()
        if len(parts) != 3 or parts[0] != user.encode():
            raise ValueError()
        fingerprint = base64.b64encode(hashlib.sha256(base64.b64decode(parts[2], validate=True)).digest()).decode().rstrip('=')
        if 'SHA256:' + fingerprint not in remove:
            remaining.append(line)
    if data and not remaining:
        sys.exit(38)
    replace_file(path, data, b''.join(remaining))


if __name__ == '__main__':
    try:
        mode, user = sys.argv[1:3]
        plan = {} if mode == 'list' else json.loads(base64.b64decode(REVIEWED_CHANGE))
        if mode == 'signers':
            revoke_signers('/etc/termdesk-sudo/' + user + '/signers', user, plan['remove'])
        else:
            account = pwd.getpwuid(os.geteuid())
            if account.pw_name != user or account.pw_uid == 0:
                raise ValueError()
            folder = os.path.join(account.pw_dir, '.ssh')
            if os.path.islink(folder):
                raise ValueError()
            login_file(mode, os.path.join(folder, 'authorized_keys'), plan)
    except Exception:
        sys.exit(39)
