"""Windows FIDO discovery. Device probes never send a PIN or a credential request."""
import ctypes
from contextlib import suppress
from functools import lru_cache
import time

from fido2.ctap import CtapError
from fido2.hid import CAPABILITY, CtapHidDevice, list_descriptors, open_connection
from fido2.pcsc import CtapPcscDevice
from smartcard import System
from smartcard.CardConnectionDecorator import CardConnectionDecorator
from smartcard.scard import SCARD_LEAVE_CARD, SCARD_PROTOCOL_T1, SCARD_SHARE_EXCLUSIVE, SCARD_SHARE_SHARED


@lru_cache(maxsize=1)
def _winscard():
    api = ctypes.WinDLL("winscard.dll", winmode=0x800)  # LOAD_LIBRARY_SEARCH_SYSTEM32
    ctx, word = ctypes.c_void_p, ctypes.c_uint32
    api.SCardEstablishContext.argtypes = [word, ctx, ctx, ctypes.POINTER(ctx)]
    api.SCardGetReaderDeviceInstanceIdW.argtypes = [
        ctx, ctypes.c_wchar_p, ctypes.c_wchar_p, ctypes.POINTER(word)]
    api.SCardReleaseContext.argtypes = [ctx]
    api.SCardConnectW.argtypes = [
        ctx, ctypes.c_wchar_p, word, word, ctypes.POINTER(ctx), ctypes.POINTER(word)]
    api.SCardTransmit.argtypes = [ctx, ctx, ctx, word, ctx, ctx, ctypes.POINTER(word)]
    api.SCardDisconnect.argtypes = [ctx, word]
    return api


def reader_device_id(name):
    """Resolve even a generic or localized CCID reader name to its USB device."""
    api = _winscard()
    context = ctypes.c_void_p()
    if api.SCardEstablishContext(0, None, None, ctypes.byref(context)):
        return ""
    try:
        path = ctypes.create_unicode_buffer(512)
        length = ctypes.c_uint32(len(path))
        if api.SCardGetReaderDeviceInstanceIdW(context, name, path, ctypes.byref(length)):
            return ""
        return path.value
    finally:
        api.SCardReleaseContext(context)


def _yubico(path):
    return path.upper().startswith("USB\\VID_1050&")


def _matches(name):
    path = ""
    with suppress(AttributeError, OSError):
        path = reader_device_id(name)
    if path.upper().startswith("USB\\VID_"):
        return _yubico(path)
    # Redirected readers may have no local PnP ID.
    name = name.casefold()
    return "yubico" in name or "yubikey" in name


def usb_present():
    # Presence only. Never open a device or select it for authentication by this list.
    api = ctypes.WinDLL("cfgmgr32.dll", winmode=0x800)
    size = ctypes.c_uint32()
    flags = 0x100 | 0x1  # CM_GETIDLIST_FILTER_PRESENT | CM_GETIDLIST_FILTER_ENUMERATOR
    if api.CM_Get_Device_ID_List_SizeW(ctypes.byref(size), "USB", flags) or not 0 < size.value <= 1048576:
        return False
    paths = ctypes.create_unicode_buffer(size.value)
    if api.CM_Get_Device_ID_ListW("USB", paths, size, flags):
        return False
    return any(_yubico(path) for path in paths[:].split("\0"))


class _ReaderConnection(CardConnectionDecorator):
    def __init__(self, connection, mode):
        super().__init__(connection)
        self.mode = mode

    def connect(self, protocol=None, mode=None, disposition=None):
        # pyscard otherwise defaults to SCARD_UNPOWER_CARD, including on
        # release after an unsuccessful probe, before the next connection.
        self.component.connect(protocol, self.mode, SCARD_LEAVE_CARD)


class _CardFailure(Exception):
    def __init__(self, stage, status):
        self.stage = stage
        self.status = status & 0xffffffff


class _WindowsCard:
    """USB CCID fallback for CtapPcscDevice. One WinSCard handle until close."""
    def __init__(self, name):
        self.api = _winscard()
        self.name = name
        self.context = ctypes.c_void_p()
        self.card = ctypes.c_void_p()

    def connect(self):
        status = self.api.SCardEstablishContext(0, None, None, ctypes.byref(self.context))
        if status:
            raise _CardFailure("建立上下文", status)
        protocol = ctypes.c_uint32()
        status = self.api.SCardConnectW(self.context, self.name, SCARD_SHARE_SHARED,
                                        SCARD_PROTOCOL_T1, ctypes.byref(self.card), ctypes.byref(protocol))
        if status:
            raise _CardFailure("连接", status)
        if protocol.value != SCARD_PROTOCOL_T1:
            raise _CardFailure("协议协商", 0)

    def transmit(self, packet, protocol=None):
        # The NFC adapter appends an optional Le=0 to short commands with
        # data. Use YubiKey USB short APDUs without that trailing length.
        data = bytes(packet)
        if len(data) > 6 and len(data) == 6 + data[4] and data[-1] == 0:
            data = data[:-1]
        header = (ctypes.c_uint32 * 2)(SCARD_PROTOCOL_T1, 8)
        response = ctypes.create_string_buffer(65538)
        length = ctypes.c_uint32(len(response))
        status = self.api.SCardTransmit(self.card, header, data, len(data), None,
                                        response, ctypes.byref(length))
        if status:
            stage = "选择应用" if data[1] == 0xA4 else "读取 FIDO2 信息" if data[:2] == b"\x80\x10" else "通信"
            raise _CardFailure(stage, status)
        if not 2 <= length.value <= len(response):
            raise _CardFailure("响应长度", 0)
        reply = response[:length.value]
        return list(reply[:-2]), reply[-2], reply[-1]

    def disconnect(self):
        if self.card.value:
            self.api.SCardDisconnect(self.card, SCARD_LEAVE_CARD)
            self.card.value = None

    def release(self):
        self.disconnect()
        if self.context.value:
            self.api.SCardReleaseContext(self.context)
            self.context.value = None


def _open_reader(reader):
    # Avoid another smart-card application switching applets during a CTAP operation.
    # Shared access remains possible when the Windows minidriver holds a connection.
    for mode in (SCARD_SHARE_EXCLUSIVE, SCARD_SHARE_SHARED, None):
        connection = None
        try:
            connection = (_WindowsCard(reader.name) if mode is None
                          else _ReaderConnection(reader.createConnection(), mode))
            device = CtapPcscDevice(connection, reader.name)
            if device.capabilities & CAPABILITY.CBOR:
                return device
            raise ValueError("FIDO2 unavailable")
        except Exception:
            if connection is not None:
                with suppress(Exception):
                    connection.release()
            if mode is None:
                raise


def _open_hid(descriptor):
    connection = open_connection(descriptor)
    try:
        return CtapHidDevice(descriptor, connection)
    except Exception:
        connection.close()
        raise


def _close_reader(device):
    # A removed card can fail disconnect. Don't mask the operation's result.
    with suppress(Exception):
        device.close(release=True)


def _card_message(failure):
    status = failure.status
    if status == 0x8010000B:
        reason = "读卡器被占用，请关闭其他正在使用钥匙的程序后重试。"
    elif status in (0x8010001D, 0x8010001E):
        reason = "请检查 Windows 智能卡服务（SCardSvr）。"
    elif status in (0x8010000C, 0x80100066, 0x80100067, 0x80100068, 0x80100069):
        reason = "钥匙已断开、重置或无响应，请重新插入。"
    elif status in (0x80100027, 0x80070005, 5):
        reason = "Windows 拒绝访问，请检查智能卡访问权限。"
    else:
        reason = "请检查 USB 连接和智能卡驱动。"
    code = f"（0x{status:08X}）" if status else ""
    return f"YubiKey 智能卡{failure.stage}失败{code}。{reason}"


def open_windows_devices(stack, progress, error, multiple=False, redirected=False):
    deadline = time.monotonic() + 40
    first_seen = None
    failure = None
    while time.monotonic() < deadline:
        # Enumerate again on every pass, including when the smart-card service
        # was stopped before the first USB reader was plugged in.
        try:
            readers = [r for r in System.readers() if _matches(r.name)]
            service_error = False
        except Exception:
            readers = []
            service_error = True
        devices = []
        if not multiple and len(readers) > 1:
            raise error("请只插入本次要操作的一把 YubiKey")
        for reader in readers:
            progress("connecting")
            try:
                device = _open_reader(reader)
            except ValueError:
                failure = "applet"
            except _CardFailure as exc:
                failure = _card_message(exc)
            except Exception:
                failure = "reader"
            else:
                stack.callback(_close_reader, device)
                progress("pcsc")
                devices.append(device)
                if not multiple:
                    return devices
        if redirected:
            # This process runs inside the interactive RDP session. WinSCard
            # supplies its reader context. Never enumerate the host's USB HID.
            if devices:
                return devices
            if service_error:
                raise error("无法访问 Windows 智能卡服务，请检查 Smart Card（SCardSvr）服务后重试。")
            if not readers:
                raise error("共享已开启，未检测到 YubiKey，请检查读卡器和 FIDO over CCID")
            if failure not in ("reader", "applet", None):
                raise error(failure)
            raise error("无法使用共享读卡器，请检查 YubiKey 的 FIDO over CCID 设置")

        # Filter the descriptors before opening anything. A denied unrelated
        # authenticator must not prevent us from finding the YubiKey.
        try:
            descriptors = [d for d in list_descriptors() if d.vid == 0x1050]
        except OSError:
            descriptors = []
        if not multiple and len(descriptors) > 1:
            raise error("请只插入本次要操作的一把 YubiKey")
        for descriptor in descriptors:
            progress("connecting")
            try:
                device = _open_hid(descriptor)
            except (OSError, CtapError, ValueError) as exc:
                if not readers:
                    failure = "denied" if isinstance(exc, PermissionError) else "hid"
            else:
                stack.callback(device.close)
                progress("hid")
                devices.append(device)

        if devices:
            return devices

        present = bool(readers or descriptors)
        if not present:
            with suppress(AttributeError, OSError):
                present = usb_present()
            failure = "service" if service_error else "usb" if present else None
        if present:
            progress("connecting")
            if first_seen is None:
                first_seen = time.monotonic()
            elif time.monotonic() - first_seen >= 8:
                break
        elif first_seen is not None:
            first_seen = None
            progress("waiting")
        time.sleep(0.4)

    reasons = {
        "service": "无法访问 Windows 智能卡服务，请检查 Smart Card（SCardSvr）服务后重试。",
        "applet": "已识别 YubiKey 读卡器，但 FIDO2 不可用。请检查钥匙的 USB FIDO2 和 FIDO over CCID 设置。",
        "reader": "已识别 YubiKey 读卡器，但 Windows 智能卡接口初始化失败。请检查读卡器驱动。",
        "denied": "Windows 拒绝访问 YubiKey 的 USB HID 接口。请检查钥匙的 CCID 接口和 Windows 智能卡服务。",
        "hid": "已检测到 YubiKey，但无法打开 FIDO2 接口。请关闭占用钥匙的程序后重试。",
        "usb": "已检测到 Yubico USB 设备，但没有可用的 FIDO2 通道。请检查 CCID 接口和 Windows 智能卡服务。",
    }
    raise error(reasons.get(failure, failure or "Windows 未检测到可用的 YubiKey，请检查 USB 连接和设备识别状态。"))
