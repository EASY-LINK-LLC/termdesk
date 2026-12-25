"""TermDesk FIDO2 helper. A single request owns one device handle until it exits."""
import base64
import hashlib
import json
import os
import sys
import time
import uuid
from contextlib import ExitStack

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec, ed25519, rsa, utils
from fido2.ctap import CtapError
from fido2.ctap2 import Ctap2, ClientPin, CredentialManagement
from fido2.hid import CTAPHID, CtapHidDevice

PER_KEY_LIMIT = 99
R = CredentialManagement.RESULT


class UserError(Exception):
    pass


class NoMatchingCredential(UserError):
    def __init__(self):
        super().__init__("当前 YubiKey 未匹配这台主机的登录钥匙")


def capacity(manager):
    meta = manager.get_metadata()
    used, remaining = meta[R.EXISTING_CRED_COUNT], meta[R.MAX_REMAINING_COUNT]
    if type(used) is not int or type(remaining) is not int or min(used, remaining) < 0:
        raise UserError("无法确认 YubiKey 剩余容量，请重新读取")
    return used, max(0, min(PER_KEY_LIMIT, used + remaining - 1))


def format_public_key(application, cose):
    """Export the public fields returned by CTAP credential management."""
    if not cose:
        return None
    kind = cose.get(1)
    ssh_fields = None
    if kind == 2:
        curve = {1: ec.SECP256R1, 2: ec.SECP384R1, 3: ec.SECP521R1}.get(cose[-1])
        if curve is None:
            return None
        point = b"\x04" + cose[-2] + cose[-3]
        key = ec.EllipticCurvePublicKey.from_encoded_point(curve(), point)
        if cose[-1] == 1 and cose.get(3) == -7:
            ssh_fields = [b"sk-ecdsa-sha2-nistp256@openssh.com", b"nistp256", point]
    elif kind == 1 and cose[-1] == 6:
        key = ed25519.Ed25519PublicKey.from_public_bytes(cose[-2])
        if cose.get(3) == -8:
            ssh_fields = [b"sk-ssh-ed25519@openssh.com", cose[-2]]
    elif kind == 3:
        key = rsa.RSAPublicNumbers(int.from_bytes(cose[-2], "big"), int.from_bytes(cose[-1], "big")).public_key()
    else:
        return None
    if application.lower().startswith("ssh:") and ssh_fields:
        fields = [*ssh_fields, application.encode("utf-8")]
        blob = b"".join(len(field).to_bytes(4, "big") + field for field in fields)
        return ssh_fields[0].decode("ascii") + " " + base64.b64encode(blob).decode("ascii")
    return key.public_bytes(serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo).decode().strip()


def device_serial(device):
    """Read Yubico device-info page zero on the same connection used for FIDO."""
    if isinstance(device, CtapHidDevice):
        try:
            info = device.call(0x42, b"\x00")
        except (CtapError, OSError):
            return None
    else:
        # PC/SC shares one card between applets. Restore FIDO even on failure.
        select = bytes.fromhex("00a4040008")
        ok = b"\x90\x00"
        try:
            if not device.call(CTAPHID.MSG, select + bytes.fromhex("a000000527471117")).endswith(ok):
                return None
            reply = device.call(CTAPHID.MSG, bytes.fromhex("001d0000"))
            if not reply.endswith(ok):
                return None
            info = reply[:-2]
        finally:
            if not device.call(CTAPHID.MSG, select + bytes.fromhex("a0000006472f0001")).endswith(ok):
                raise UserError("无法重新连接 FIDO2 接口，请重新插入钥匙")
    if not info or info[0] != len(info) - 1:
        return None
    pos = 1
    while pos + 2 <= len(info):
        tag, size = info[pos:pos + 2]
        pos += 2
        if pos + size > len(info):
            return None
        if tag == 0x02 and size == 4:
            return int.from_bytes(info[pos:pos + size], "big") or None
        pos += size
    return None


def credential_list(manager, serial=None):
    used, limit = capacity(manager)
    entries = []
    for rp in manager.enumerate_rps():
        for cred in manager.enumerate_creds(rp[R.RP_ID_HASH]):
            user = cred[R.USER]
            application = rp[R.RP]["id"]
            entry = {
                "id": hashlib.sha256(cred[R.CREDENTIAL_ID]["id"]).hexdigest(),
                "application": application,
                "name": user.get("displayName") or "",
                "username": user.get("name") or "",
            }
            public_key = format_public_key(application, cred.get(R.PUBLIC_KEY))
            if public_key:
                entry["publicKey"] = public_key
                if public_key.startswith("sk-"):
                    entry["handle"] = base64.b64encode(cred[R.CREDENTIAL_ID]["id"]).decode("ascii")
                    if serial is not None:
                        entry["deviceSerial"] = serial
                    if cred.get(R.CRED_PROTECT) == 3:
                        entry["requiresPin"] = True
            entries.append(entry)
    if len(entries) != used:
        raise UserError("钥匙上的凭据已变化，请重新读取")
    return {"entries": entries, "used": used, "limit": limit}


def sign_ssh(ctap, request):
    rp = request["application"]
    if not rp.startswith("ssh:"):
        raise UserError("请选择 SSH 安全密钥")
    challenge = base64.b64decode(request["challenge"], validate=True)
    if len(challenge) != 32:
        raise UserError("SSH 签名请求无效")
    rp_hash = hashlib.sha256(rp.encode()).digest()
    pin = request.get("pin")
    client = ClientPin(ctap) if pin else None
    if not request.get("handle"):
        raise UserError("请在密钥管理中点击「读取钥匙」，然后重新连接")
    raw_id = base64.b64decode(request["handle"], validate=True)
    if not raw_id or hashlib.sha256(raw_id).hexdigest() != request["id"]:
        raise UserError("已保存的 SSH 凭据引用无效，请重新读取钥匙")
    descriptor = {"type": "public-key", "id": raw_id}
    if not pin and ctap.info.options.get("alwaysUv") is True:
        return {"pinRequired": True}
    verification = {}
    if client:
        token = client.get_pin_token(pin, ClientPin.PERMISSION.GET_ASSERTION, rp)
        verification = {"pin_uv_param": client.protocol.authenticate(token, challenge),
                        "pin_uv_protocol": client.protocol.VERSION}
    print("touch", file=sys.stderr, flush=True)
    try:
        assertion = ctap.get_assertion(rp, challenge, [descriptor], options={"up": True}, **verification)
    except CtapError as error:
        if not pin and error.code == CtapError.ERR.PUAT_REQUIRED:
            return {"pinRequired": True}
        raise
    auth = assertion.auth_data
    flags = 5 if pin else 1
    if auth.rp_id_hash != rp_hash or len(auth) != 37 or auth.flags & flags != flags:
        raise UserError("YubiKey 未完成本次登录要求的验证")
    sig = assertion.signature
    key = serialization.load_ssh_public_key(request["publicKey"].encode())
    signed_data = bytes(auth) + challenge
    try:
        if isinstance(key, ec.EllipticCurvePublicKey):
            key.verify(sig, signed_data, ec.ECDSA(hashes.SHA256()))
        elif isinstance(key, ed25519.Ed25519PublicKey):
            key.verify(sig, signed_data)
        else:
            raise UserError("不支持此 SSH 密钥算法")
    except InvalidSignature:
        raise UserError("钥匙签名与已保存的公钥不匹配")
    if isinstance(key, ec.EllipticCurvePublicKey):
        parts = []
        for value in utils.decode_dss_signature(sig):
            data = value.to_bytes((value.bit_length() + 8) // 8, "big")
            parts.extend((len(data).to_bytes(4, "big"), data))
        sig = b"".join(parts)
    return {"signature": base64.b64encode(sig + bytes(auth)[32:]).decode("ascii")}


def match_ssh(ctap, request, serial=None):
    candidates = request["candidates"]
    if serial is not None:
        known = [item for item in candidates if item.get("deviceSerial") == serial]
        if len(known) == 1:
            return {"matched": known[0]["id"]}
        candidates = known or [item for item in candidates if item.get("deviceSerial") is None]
        if not candidates:
            raise NoMatchingCredential()
    needs_pin = bool(ctap.info.options.get("alwaysUv"))
    if request.get("pin"):
        client = ClientPin(ctap)
        token = client.get_pin_token(request["pin"], ClientPin.PERMISSION.CREDENTIAL_MGMT)
        reader = CredentialManagement(ctap, client.protocol, token)
        rps = {rp[R.RP]["id"]: rp[R.RP_ID_HASH] for rp in reader.enumerate_rps()}
        for rp in dict.fromkeys(item["application"] for item in candidates):
            if rp in rps:
                ids = {hashlib.sha256(c[R.CREDENTIAL_ID]["id"]).hexdigest()
                       for c in reader.enumerate_creds(rps[rp])}
                for item in candidates:
                    if item["application"] == rp and item["id"] in ids:
                        return {"matched": item["id"]}
    elif needs_pin:
        return {"pinRequired": True}
    else:
        for item in candidates:
            raw = base64.b64decode(item["handle"], validate=True)
            rp = item["application"]
            if not rp.startswith("ssh:") or hashlib.sha256(raw).hexdigest() != item["id"]:
                raise UserError("登录钥匙记录无效，请重新读取钥匙")
            if item.get("requiresPin"):
                needs_pin = True
                continue
            # Probe the bound handle with user presence disabled. Only the
            # later SSH signature (with presence) can authenticate the session.
            try:
                assertion = ctap.get_assertion(rp, os.urandom(32),
                                               [{"type": "public-key", "id": raw}], options={"up": False})
            except CtapError as error:
                if error.code == CtapError.ERR.NO_CREDENTIALS:
                    continue
                if error.code.name in ("PUAT_REQUIRED", "UNSUPPORTED_OPTION", "INVALID_OPTION", "OPERATION_DENIED"):
                    needs_pin = True
                    continue
                raise
            if assertion.auth_data.rp_id_hash == hashlib.sha256(rp.encode()).digest() and (
                    assertion.credential is None or assertion.credential["id"] == raw):
                return {"matched": item["id"]}
        if needs_pin:
            return {"pinRequired": True}
    raise NoMatchingCredential()


def check_management(ctap):
    if not CredentialManagement.is_supported(ctap.info):
        raise UserError("此钥匙不支持列出驻留凭据")
    if ctap.info.options.get("clientPin") is None:
        raise UserError("此钥匙不支持 FIDO2 PIN")
    if not ctap.info.options.get("clientPin"):
        raise UserError("请先在「新增 FIDO2」中设置 PIN")


def pin_info(ctap, serial):
    info = ctap.info
    configured = info.options.get("clientPin")
    if type(configured) is not bool:
        raise UserError("此钥匙不支持 FIDO2 PIN")
    minimum = getattr(info, "min_pin_length", None) or 4
    if type(minimum) is not int or not 4 <= minimum <= 63:
        raise UserError("无法确认 FIDO2 PIN 长度要求")
    return {"serial": serial, "pinSet": configured, "minimum": minimum}


def management_devices(devices, action="read"):
    # A single key may be visible via both PC/SC and HID. Prefer the first
    # usable connection and keep that handle for the entire operation.
    available = {}
    failure = None
    for device in devices:
        try:
            serial = device_serial(device)
            if not serial:
                raise UserError("无法读取 YubiKey 序列号，请检查设备接口后重新读取")
            if serial not in available:
                ctap = Ctap2(device)
                if action == "create":
                    pin_info(ctap, serial)
                    if not CredentialManagement.is_supported(ctap.info) or "credProtect" not in ctap.info.extensions:
                        raise UserError("此钥匙不支持受保护的 SSH 驻留凭据")
                else:
                    check_management(ctap)
                available[serial] = (device, ctap)
        except UserError as error:
            failure = error
        except Exception:
            failure = UserError("无法访问 YubiKey，请检查设备和 FIDO2 接口后重新读取")
    if not available:
        raise failure or UserError("未检测到可用的 YubiKey")
    return available


def send_devices(available, action="read", ready=None):
    if not available:
        raise UserError("YubiKey 已断开，请重新插入后再试")
    if action == "create":
        devices = [pin_info(available[s][1], s) for s in sorted(available)]
        for item in devices:
            if item["serial"] == ready:
                item["ready"] = True
        update = {"devices": devices}
    else:
        update = {"serials": sorted(available)}
    sys.stdout.buffer.write(json.dumps(update).encode("ascii") + b"\n")
    sys.stdout.buffer.flush()


def setup_pin(device, ctap, serial, new):
    state = pin_info(ctap, serial)
    if state["pinSet"] or ctap.get_info().options.get("clientPin") is not False:
        raise UserError("FIDO2 PIN 状态已变化，请重新读取钥匙")
    if not isinstance(new, str) or len(new) < state["minimum"] or len(new.encode()) > 63 or "\0" in new:
        raise UserError("新 PIN 不符合钥匙的长度要求")
    ClientPin(ctap).set_pin(new)
    # Ctap2.info is cached. Build a fresh view on the same open transport.
    try:
        refreshed = Ctap2(device)
        if refreshed.info.options.get("clientPin") is True:
            return refreshed
    except Exception:
        pass
    raise UserError("PIN 已提交，未确认设备状态。请重新读取钥匙，勿重复设置")


def wait_for_pin(available, action="read"):
    """Only authenticate the exact device chosen in this prompt."""
    send_devices(available, action)
    ready = pending = None
    while True:
        line = sys.stdin.buffer.readline()
        if not line:
            raise UserError("已取消 YubiKey 操作")
        fields = json.loads(line)
        if fields == {"check": True}:
            before = len(available)
            for serial, (_, ctap) in list(available.items()):
                try:
                    ctap.get_info()
                except Exception:
                    del available[serial]
            if len(available) != before:
                if ready not in available:
                    ready = pending = None
                send_devices(available, action, ready)
            continue
        serial = fields.get("serial")
        if type(serial) is not int or serial not in available:
            raise UserError("所选 YubiKey 已不可用，请重新读取钥匙")
        step = fields.get("step")
        if ready is not None and (serial != ready or step not in ("continue", "discard")):
            raise UserError("请重新选择 YubiKey")
        if step == "discard" and ready == serial:
            ready = pending = None
            send_devices(available, action)
            continue
        device, ctap = available[serial]
        try:
            if device_serial(device) != serial:
                raise UserError("YubiKey 已更换，请重新读取钥匙")
        except UserError:
            raise
        except Exception:
            raise UserError("YubiKey 已断开，请重新插入后再试")
        if action == "create" and step == "setup":
            ctap = setup_pin(device, ctap, serial, fields.get("newPin"))
            available[serial] = (device, ctap)
            # Only this worker and this handle can finish the second step.
            ready, pending = serial, fields.pop("newPin")
            send_devices(available, action, ready)
            del fields, line
            continue
        if step == "continue" and action == "create" and ready == serial:
            fields["pin"] = pending
        elif step is not None:
            raise UserError("PIN 设置步骤已失效，请重新读取钥匙")
        if action == "create":
            if not pin_info(ctap, serial)["pinSet"] or ctap.get_info().options.get("clientPin") is not True:
                raise UserError("请先设置 FIDO2 PIN")
            if any(not isinstance(fields.get(k), str) or len(fields[k].encode()) > 64
                   for k in ("name", "username")) or not fields["username"].strip():
                raise UserError("请输入账号，名称与账号各最多 64 字节")
        return ctap, serial, fields


def confirm_match(index):
    print(json.dumps({"matchedIndex": index}), flush=True)
    if sys.stdin.buffer.readline() != b'{"ready":true}\n':
        raise UserError("已取消 SSH 登录")


def touch_login(available, request):
    """Use only local references. A PIN fallback stays on the same open device."""
    candidates = request.get("candidates", [request])
    refs = {entry["publicKey"]: entry for entry in request["references"]}
    bound = [refs[item["publicKey"]] for item in candidates if item["publicKey"] in refs]
    if not bound:
        return None
    if len(available) == 1:
        serial = next(iter(available))
    else:
        matches = {item.get("deviceSerial") for item in bound}.intersection(available)
        if len(matches) != 1 or len(bound) != len(candidates):
            raise UserError("请只插入本次要操作的一把 YubiKey")
        serial = next(iter(matches))
    _, ctap = available[serial]
    if len(candidates) == 1:
        entry = bound[0]
        index = 0
    else:
        try:
            selected = match_ssh(ctap, {"candidates": bound}, serial)
        except NoMatchingCredential:
            if len(bound) < len(candidates):
                return None
            raise
        if selected.get("pinRequired"):
            return None
        entry = next(item for item in bound if item["id"] == selected["matched"])
        index = next(i for i, item in enumerate(candidates) if item["publicKey"] == entry["publicKey"])
    if entry.get("requiresPin") or ctap.info.options.get("alwaysUv") is True:
        return None
    if "candidates" in request:
        confirm_match(index)
        # If the device now asks for UV, do not select or announce a second key.
        request.update(request.pop("candidates")[index])
    if len(available) > 1:
        # Restrict any following PIN prompt to the device selected above.
        chosen = available[serial]
        available.clear()
        available[serial] = chosen
    result = sign_ssh(ctap, {**entry, "challenge": request["challenge"]})
    return None if result.get("pinRequired") else result


def manage(ctap, request, serial=None):
    if request["action"] == "match":
        return match_ssh(ctap, request, serial)
    if request["action"] == "detect":
        return {"deviceReady": True}
    if request["action"] == "sign":
        return sign_ssh(ctap, request)
    check_management(ctap)
    client = ClientPin(ctap)
    pin = request["pin"]

    def manager():
        token = client.get_pin_token(pin, ClientPin.PERMISSION.CREDENTIAL_MGMT)
        return CredentialManagement(ctap, client.protocol, token)

    reader = manager()
    if request["action"] == "login":
        # Discover and use the matching resident key on this same connection.
        entries = credential_list(reader, serial)["entries"]
        def sign_login(match, challenge):
            result = sign_ssh(ctap, {**match, "pin": pin, "challenge": challenge})
            if "references" in request and not match.get("requiresPin"):
                result["reference"] = {key: match[key] for key in
                                       ("id", "publicKey", "handle", "application", "deviceSerial") if key in match}
            return result

        if "candidates" in request:
            # Keep the device open. Only the candidate index leaves before PK_OK.
            by_key = {entry["publicKey"]: entry for entry in entries if entry.get("publicKey")}
            for index, item in enumerate(request["candidates"]):
                match = by_key.get(item["publicKey"])
                if not match:
                    continue
                confirm_match(index)
                return sign_login(match, item["challenge"])
            raise UserError("当前 YubiKey 未匹配这台主机的登录钥匙")
        match = next((item for item in entries if item.get("publicKey") == request["publicKey"]), None)
        if not match:
            raise UserError("所选 YubiKey 上没有本次登录公钥")
        return sign_login(match, request["challenge"])
    if request["action"] == "read":
        return credential_list(reader, serial)
    if request["action"] != "create":
        raise UserError("未知操作")
    used, limit = capacity(reader)
    if used >= limit:
        raise UserError(f"这把 YubiKey 已使用 {used} 个凭据，已达单把钥匙的新增上限（{limit} 个）。可换一把钥匙继续。")
    if "credProtect" not in ctap.info.extensions:
        raise UserError("此钥匙不支持受保护的 SSH 驻留凭据")
    # A fresh RP prevents replacement of an existing account, including after a rename.
    rp = "ssh:termdesk-" + uuid.uuid4().hex
    username = request["username"]
    user = {"id": os.urandom(32), "name": username, "displayName": request["name"] or username}
    token = client.get_pin_token(pin, ClientPin.PERMISSION.MAKE_CREDENTIAL, rp)
    challenge = os.urandom(32)
    print("touch", file=sys.stderr, flush=True)
    ctap.make_credential(challenge, {"id": rp, "name": "TermDesk SSH"}, user,
                         [{"type": "public-key", "alg": -7}],
                         extensions={"credProtect": 2}, options={"rk": True},
                         pin_uv_param=client.protocol.authenticate(token, challenge),
                         pin_uv_protocol=client.protocol.VERSION)
    # A successful write must never be retried just because refreshing failed.
    try:
        return credential_list(manager(), serial)
    except Exception:
        raise UserError("凭据已创建，请重新读取 YubiKey 查看")


def open_devices(stack, multiple=False, redirected=False):
    if sys.platform == "win32":
        # Isolated Python (-I) excludes the script directory from sys.path.
        import runpy
        module = runpy.run_path(os.path.join(os.path.dirname(__file__), "windows_reader.py"))
        last = None

        def progress(stage):
            nonlocal last
            if last != stage:
                print(stage, file=sys.stderr, flush=True)
                last = stage

        return module["open_windows_devices"](stack, progress, UserError, multiple, redirected=redirected)
    deadline = time.monotonic() + 40
    while time.monotonic() < deadline:
        devices = []
        for device in CtapHidDevice.list_devices():
            if device.descriptor.vid == 0x1050:
                stack.callback(device.close)
                devices.append(device)
            else:
                device.close()
        if not multiple and len(devices) > 1:
            raise UserError("请只插入本次要操作的一把 YubiKey")
        if devices:
            return devices
        time.sleep(0.4)
    raise UserError("未检测到可用的 YubiKey，请检查连接和 FIDO2 接口")


def resolve_card_key(ctap, request):
    # Older authorized reads stored only the public key and (optionally)
    # the credential ID digest. Resolve just the selected SSH identity.
    if not request.get("pin"):
        return {"pinRequired": True}
    snapshot = manage(ctap, {"action": "read", "pin": request["pin"]})
    by_key = {entry["publicKey"]: entry for entry in snapshot["entries"] if entry.get("handle")}
    for item in request["candidates"]:
        entry = by_key.get(item["publicKey"])
        if (entry and item["application"] == entry["application"]
                and (not item.get("digest") or item["digest"] == entry["id"])):
            return {"reference": entry}
    raise NoMatchingCredential()


def sign_card(ctap, request):
    """Resolve a public-only entry and sign on the same redirected connection."""
    entry = request["entry"]
    if entry.get("handle") and not request.get("forcePin") and not entry.get("requiresPin"):
        result = sign_ssh(ctap, {**entry, "challenge": request["challenge"]})
        if not result.get("pinRequired"):
            return result
    print("card-pin", file=sys.stderr, flush=True)
    pin = json.loads(sys.stdin.buffer.readline())["pin"]
    if not isinstance(pin, str) or not 0 < len(pin.encode()) <= 63:
        raise UserError("请输入有效的 FIDO2 PIN")
    resolve = not entry.get("handle")
    if resolve:
        entry = resolve_card_key(ctap, {"pin": pin, "candidates": [entry]})["reference"]
    result = sign_ssh(ctap, {**entry, "pin": pin, "challenge": request["challenge"]})
    if resolve:
        result["reference"] = {k: entry[k] for k in
                               ("id", "application", "publicKey", "handle", "requiresPin") if k in entry}
    return result


def main():
    try:
        request = json.loads(sys.stdin.buffer.readline())
        with ExitStack() as stack:
            redirected = sys.argv[1:] == ["--rdp-card"]
            if redirected and (sys.platform != "win32" or request["action"] not in
                               ("read", "create", "detect", "match", "resolve", "sign", "card-sign")):
                raise UserError("智能卡操作无效")
            management = request["action"] in ("read", "create", "login")
            devices = open_devices(stack, multiple=management, redirected=redirected)
            if redirected and request["action"] in ("resolve", "card-sign"):
                operation = sign_card if request["action"] == "card-sign" else resolve_card_key
                result = operation(Ctap2(devices[0]), request)
                sys.stdout.write(json.dumps({"result": result}))
                return
            if management:
                available = management_devices(devices, request["action"])
                if request["action"] == "login" and "references" in request:
                    result = touch_login(available, request)
                    if result is not None:
                        sys.stdout.write(json.dumps({"result": result}))
                        return
                ctap, serial, fields = wait_for_pin(available, request["action"])
                if request["action"] == "login":
                    request = {**request, "pin": fields["pin"]}
                else:
                    request = {**fields, "action": request["action"]}
                print("reading", file=sys.stderr, flush=True)
            else:
                read_serial = request["action"] == "match" and any(
                    item.get("deviceSerial") for item in request["candidates"])
                serial = device_serial(devices[0]) if read_serial else None
                ctap = Ctap2(devices[0])
            result = manage(ctap, request, serial)
        reply = {"result": result}
    except UserError as error:
        reply = {"error": str(error)}
    except CtapError as error:
        messages = {"PIN_INVALID": "FIDO2 PIN 错误", "PIN_BLOCKED": "FIDO2 PIN 已锁定",
                    "PIN_POLICY_VIOLATION": "新 PIN 不符合这把钥匙的 PIN 策略",
                    "PIN_CHANGE_REQUIRED": "请先使用 Yubico Authenticator 更改 FIDO2 PIN",
                    "PIN_AUTH_BLOCKED": "请重新插拔 YubiKey 后再试",
                    "NO_CREDENTIALS": "当前 YubiKey 上没有所选 SSH 凭据", "OPERATION_DENIED": "YubiKey 拒绝了操作，请在提示时触摸钥匙并检查设备策略",
                    "KEY_STORE_FULL": "YubiKey 存储已满", "ACTION_TIMEOUT": "等待触摸超时"}
        reply = {"error": messages.get(error.code.name, "YubiKey 未完成操作，请重新读取设备")}
    except Exception:
        reply = {"error": "无法访问 YubiKey，请检查设备和 FIDO2 接口后重新读取"}
    sys.stdout.buffer.write(json.dumps(reply, ensure_ascii=True).encode("ascii"))


if __name__ == "__main__":
    main()
