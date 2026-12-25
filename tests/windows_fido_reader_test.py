"""Exercise Windows discovery with simulated transports only. Do not access a real key."""
import ctypes
import io
import json
import sys
import unittest
from contextlib import ExitStack, redirect_stderr
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "native" / "fido2"))
import credentials
import windows_reader as win


class WindowsReaderTests(unittest.TestCase):
    def setUp(self):
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        self.readers = self.stack.enter_context(patch.object(win.System, "readers", return_value=[]))
        self.device_id = self.stack.enter_context(patch.object(win, "reader_device_id", return_value=""))
        self.api = self.stack.enter_context(patch.object(win, "_winscard")).return_value
        self.api.SCardEstablishContext.return_value = 0x8010001d
        self.hid = self.stack.enter_context(patch.object(win, "list_descriptors", return_value=[]))
        self.open_hid = self.stack.enter_context(patch.object(win, "open_connection"))
        self.present = self.stack.enter_context(patch.object(win, "usb_present", return_value=False))
        self.now = 0
        self.stack.enter_context(patch.object(win.time, "monotonic", side_effect=lambda: self.now))
        self.stack.enter_context(patch.object(win.time, "sleep", side_effect=self.sleep))
        self.stages = []
        self.reader = MagicMock()
        self.reader.name = 'Microsoft Usbccid Smartcard Reader (WUDF) 0'
        self.connection = self.reader.createConnection.return_value
        self.connection.transmit.side_effect = self.transmit

    def sleep(self, seconds):
        self.now += seconds

    def transmit(self, packet, protocol=None):
        # Actual python-fido2 PC/SC constructor sends SELECT FIDO and CTAP2 getInfo.
        if packet[:4] == [0, 0xa4, 4, 0]:
            return list(b'U2F_V2'), 0x90, 0
        if packet[:2] == [0x80, 0x10]:
            return [0, 0xa0], 0x90, 0
        self.fail('Unexpected command during discovery')

    def discover(self):
        return win.open_windows_devices(self.stack, self.stages.append, credentials.UserError)[0]

    def test_shared_reader_never_probes_local_hid_or_usb(self):
        def shared():
            return win.open_windows_devices(self.stack, self.stages.append, credentials.UserError,
                                            multiple=True, redirected=True)
        with self.assertRaisesRegex(credentials.UserError, "未检测到"):
            shared()
        self.reader.name = "Yubico CCID 0"
        self.readers.return_value = [self.reader]
        with patch.object(win, "_open_reader", side_effect=ValueError()):
            with self.assertRaisesRegex(credentials.UserError, "FIDO over CCID"):
                shared()
        self.assertIsInstance(shared()[0], win.CtapPcscDevice)
        self.hid.assert_not_called()
        self.present.assert_not_called()

    def test_already_plugged_generic_reader_verified_by_usb_vendor(self):
        self.device_id.return_value = r'USB\VID_1050&PID_0407&MI_02\TEST'
        self.readers.return_value = [self.reader]
        self.assertIsInstance(self.discover(), win.CtapPcscDevice)
        self.assertEqual(self.stages, ['connecting', 'pcsc'])
        self.hid.assert_not_called()
        self.assertEqual(self.now, 0)
        self.connection.connect.assert_called_once_with(None, win.SCARD_SHARE_EXCLUSIVE, win.SCARD_LEAVE_CARD)
        self.stack.close()
        self.connection.release.assert_called_once()

    def test_hotplug_after_stopped_service_and_transient_busy(self):
        self.reader.name = "YUBIKEY 5 0"
        self.readers.side_effect = [OSError(), [], [self.reader], [self.reader]]
        self.connection.connect.side_effect = [OSError(), OSError(), None]
        self.assertIsInstance(self.discover(), win.CtapPcscDevice)
        self.assertEqual(self.readers.call_count, 4)
        self.assertEqual(self.connection.release.call_count, 2)
        self.assertEqual(self.stages[-1], 'pcsc')

    def test_exclusive_denied_shared_succeeds(self):
        self.reader.name = "yubico key 0"
        self.readers.return_value = [self.reader]
        self.connection.connect.side_effect = [OSError(), None]
        self.assertIsInstance(self.discover(), win.CtapPcscDevice)
        self.connection.release.assert_called_once()
        self.assertEqual(self.connection.connect.call_count, 2)
        self.connection.connect.assert_called_with(None, win.SCARD_SHARE_SHARED, win.SCARD_LEAVE_CARD)
        self.api.SCardConnectW.assert_not_called()

    def native_reader(self, connect_error=0, transmit_error=0, unsupported=False):
        self.reader.name = "Yubico 智能卡 0"
        self.readers.return_value = [self.reader]
        self.connection.connect.side_effect = OSError("private detail")
        self.packets = []

        def establish(scope, unused1, unused2, context):
            context._obj.value = 0x100000001
            return 0

        def connect(context, name, mode, protocol, card, active):
            if connect_error:
                return ctypes.c_int32(connect_error).value
            card._obj.value = 0x100000002
            active._obj.value = win.SCARD_PROTOCOL_T1
            return 0

        def transmit(card, header, data, size, unused, response, length):
            self.packets.append((card.value, list(header), data[:size]))
            if transmit_error:
                return ctypes.c_int32(transmit_error).value
            reply = b"\x6a\x82" if unsupported else {
                b"\x00\xa4": b"U2F_V2\x90\x00",
                b"\x80\x10": b"\0\xa0\x90\x00",
                b"\x00\x1d": b"\x06\x02\x04\0\0\0\x2a\x90\0",
            }[data[:2]]
            response[:len(reply)] = reply
            length._obj.value = len(reply)
            return 0

        self.api.SCardEstablishContext.side_effect = establish
        self.api.SCardConnectW.side_effect = connect
        self.api.SCardTransmit.side_effect = transmit

    def test_windows_unicode_t1_fallback_same_handle_through_serial_and_restore(self):
        self.native_reader()
        device = self.discover()
        self.assertEqual(credentials.device_serial(device), 42)
        self.assertEqual(self.api.SCardConnectW.call_args.args[1:4],
                         (self.reader.name, win.SCARD_SHARE_SHARED, win.SCARD_PROTOCOL_T1))
        self.assertEqual(self.connection.release.call_count, 2)
        self.assertEqual([packet.hex() for _, _, packet in self.packets], [
            "00a4040008a0000006472f0001", "801080000104",
            "00a4040008a000000527471117", "001d000000", "00a4040008a0000006472f0001"])
        self.assertTrue(all(card == 0x100000002 and header == [2, 8] for card, header, _ in self.packets))
        self.stack.close()
        self.api.SCardDisconnect.assert_called_once()
        self.assertEqual(self.api.SCardDisconnect.call_args.args[1], win.SCARD_LEAVE_CARD)
        self.api.SCardReleaseContext.assert_called_once()

    def test_windows_error_code_and_stage_only(self):
        self.native_reader(connect_error=0x8010000B)
        with self.assertRaisesRegex(credentials.UserError, r"连接失败.*0x8010000B.*被占用") as result:
            self.discover()
        self.assertNotIn("private", str(result.exception))
        self.assertNotIn(self.reader.name, str(result.exception))
        self.api.SCardTransmit.assert_not_called()
        self.api.SCardDisconnect.assert_not_called()
        self.assertEqual(self.api.SCardReleaseContext.call_count, self.api.SCardConnectW.call_count)

    def test_winscard_transmit_uses_pointer_sized_handle_and_large_binary_response(self):
        # Exercise ctypes conversion, including embedded zeroes, with a local
        # callback instead of the system DLL. A short response buffer must fail.
        ptr, word = ctypes.c_void_p, ctypes.c_uint32
        incoming = bytes(range(256)) * 3 + b"\x90\x00"
        sent = []

        @ctypes.CFUNCTYPE(ctypes.c_int32, ptr, ptr, ptr, word, ptr, ptr, ctypes.POINTER(word))
        def transmit(handle, pci, data, length, unused, response, size):
            sent.append((handle, ctypes.string_at(data, length)))
            if size[0] < len(incoming):
                return -1
            ctypes.memmove(response, incoming, len(incoming))
            size[0] = len(incoming)
            return 0

        self.api.SCardTransmit = transmit
        card = win._WindowsCard("fixture")
        card.card.value = 0x100000002
        result, sw1, sw2 = card.transmit([0x80, 0x10, 0x80, 0, 1, 4, 0])
        self.assertEqual(sent, [(0x100000002, b"\x80\x10\x80\x00\x01\x04")])
        self.assertEqual(bytes(result), incoming[:-2])
        self.assertEqual((sw1, sw2), (0x90, 0))

    def test_windows_reset_during_probe_does_not_claim_reader_busy(self):
        self.native_reader(transmit_error=0x80100068)
        with self.assertRaisesRegex(credentials.UserError, r"选择应用失败.*0x80100068.*重置") as result:
            self.discover()
        self.assertNotIn("占用", str(result.exception))
        self.assertEqual(self.api.SCardDisconnect.call_count, self.api.SCardConnectW.call_count)
        self.assertEqual(self.api.SCardReleaseContext.call_count, self.api.SCardConnectW.call_count)

    def test_failed_windows_reader_still_allows_hid_before_pin(self):
        self.native_reader(connect_error=0x80100027)
        self.hid.return_value = [SimpleNamespace(vid=0x1050)]
        with patch.object(win, "CtapHidDevice") as hid:
            self.assertIs(self.discover(), hid.return_value)
        self.assertEqual(self.stages[-1], "hid")

    def test_serial_and_restore_fido_on_same_pcsc_handle(self):
        self.reader.name = 'Yubico YubiKey 0'
        self.readers.return_value = [self.reader]
        device = self.discover()
        self.connection.transmit.reset_mock()
        self.connection.transmit.side_effect = [
            ([], 0x90, 0), ([6, 2, 4, 0, 0, 0, 42], 0x90, 0), (list(b'U2F_V2'), 0x90, 0)
        ]
        self.assertEqual(credentials.device_serial(device), 42)
        self.assertEqual([bytes(call.args[0]).hex() for call in self.connection.transmit.call_args_list], [
            '00a4040008a00000052747111700', '001d000000', '00a4040008a0000006472f000100'
        ])
        self.reader.createConnection.assert_called_once()

    def test_no_pin_or_commands_to_unrelated_readers(self):
        self.reader.name = 'Yubico key 0'
        self.device_id.return_value = r'USB\VID_1234&PID_0001\TEST'
        self.readers.return_value = [self.reader]
        self.hid.return_value = [SimpleNamespace(vid=0x1234)]
        with self.assertRaisesRegex(credentials.UserError, '未检测到'):
            self.discover()
        self.reader.createConnection.assert_not_called()
        self.open_hid.assert_not_called()
        self.assertGreaterEqual(self.now, 40)

    def test_non_management_multiple_keys_stop_before_connect(self):
        self.reader.name = "Yubico YubiKey 0"
        self.readers.return_value = [self.reader, self.reader]
        with self.assertRaisesRegex(credentials.UserError, '只插入'):
            self.discover()
        self.reader.createConnection.assert_not_called()

    def test_management_collects_both_readers_and_deduplicates_hid(self):
        other = MagicMock()
        other.name = 'Yubico Key 1'
        self.reader.name = 'Yubico Key 0'
        self.readers.return_value = [self.reader, other]
        self.hid.return_value = [SimpleNamespace(vid=0x1050)]
        pcsc1, pcsc2, hid = MagicMock(), MagicMock(), MagicMock()
        with patch.object(win, '_open_reader',side_effect=[pcsc1,pcsc2]), patch.object(win, '_open_hid',return_value=hid), \
             patch.object(credentials, 'device_serial',side_effect=[22,11,22]), patch.object(credentials, 'Ctap2'), \
             patch.object(credentials, 'check_management'):
            devices = win.open_windows_devices(self.stack, self.stages.append, credentials.UserError, multiple=True)
            available = credentials.management_devices(devices)
        self.assertEqual(sorted(available), [11,22])
        self.assertIs(available[22][0], pcsc1)
        self.assertIs(available[11][0], pcsc2)
        self.stack.close()
        pcsc1.close.assert_called_once_with(release=True)
        pcsc2.close.assert_called_once_with(release=True)
        hid.close.assert_called_once()

    def test_only_selected_device_receives_pin_and_removed_device_is_pruned(self):
        first, second = MagicMock(), MagicMock()
        first.get_info.side_effect = OSError()
        devices = {22:('second',second),11:('first',first)}
        output = SimpleNamespace(buffer=io.BytesIO())
        lines = b'{"check":true}\n{"serial":22,"pin":"test-only"}\n'
        with patch.object(sys,'stdout',output), patch.object(sys,'stdin',SimpleNamespace(buffer=io.BytesIO(lines))), \
             patch.object(credentials,'device_serial',return_value=22) as verify:
            ctap, serial, fields = credentials.wait_for_pin(devices)
        self.assertIs(ctap,second)
        self.assertEqual(serial,22)
        self.assertEqual(fields['pin'],'test-only')
        verify.assert_called_once_with('second')
        self.assertEqual([json.loads(line) for line in output.buffer.getvalue().splitlines()],
                         [{'serials':[11,22]}, {'serials':[22]}])

    def test_unknown_or_missing_selection_never_defaults_to_first_device(self):
        for line in [b'{}', b'{"serial":99}']:
            with patch.object(sys,'stdout',SimpleNamespace(buffer=io.BytesIO())), \
                 patch.object(sys,'stdin',SimpleNamespace(buffer=io.BytesIO(line))), \
                 patch.object(credentials,'device_serial') as verify, self.assertRaisesRegex(credentials.UserError,'不可用'):
                credentials.wait_for_pin({11:MagicMock(),22:MagicMock()})
            verify.assert_not_called()

    def test_pcsc_unavailable_does_not_block_hid(self):
        self.readers.side_effect = OSError()
        key = SimpleNamespace(vid=0x1050)
        self.hid.return_value = [SimpleNamespace(vid=0x1234), key]
        with patch.object(win, 'CtapHidDevice') as hid:
            self.assertIs(self.discover(), hid.return_value)
            self.open_hid.assert_called_once_with(key)
        self.assertEqual(self.stages[-1], 'hid')

    def test_present_but_unavailable_is_not_reported_as_absent(self):
        self.present.return_value = True
        with self.assertRaisesRegex(credentials.UserError, 'CCID'):
            self.discover()
        self.assertLess(self.now, 10)
        self.readers.side_effect = OSError()
        with self.assertRaisesRegex(credentials.UserError, 'SCardSvr'):
            self.discover()
        self.hid.return_value = [SimpleNamespace(vid=0x1050)]
        self.open_hid.side_effect = PermissionError()
        with self.assertRaisesRegex(credentials.UserError, '拒绝访问'):
            self.discover()

    def test_applet_selection_failed_before_pin(self):
        self.native_reader(unsupported=True)
        self.connection.connect.side_effect = None
        self.connection.transmit.side_effect = None
        self.connection.transmit.return_value = [], 0x6a, 0x82
        with self.assertRaisesRegex(credentials.UserError, 'FIDO over CCID'):
            self.discover()
        self.assertLess(self.now, 10)

    def run_management(self, serials, lines, unplug=False, invalid_pin=False):
        self.reader.name = 'Yubico YubiKey 0'
        self.readers.side_effect = [[], [self.reader], [self.reader]]
        self.connection.connect.side_effect = [OSError(), OSError(), None]
        output = SimpleNamespace(buffer=io.BytesIO())
        errors = io.StringIO()
        with patch.object(sys, 'platform', 'win32'), patch.object(sys, 'stdout', output), \
             patch.object(sys, 'stdin', SimpleNamespace(buffer=io.BytesIO(b'{"action":"read"}\n'+lines))), \
             patch.object(credentials, 'device_serial', side_effect=serials), patch.object(credentials, 'Ctap2') as ctap, \
             patch.object(credentials.CredentialManagement, 'is_supported', return_value=True), \
             patch.object(credentials, 'manage', return_value={'entries':[]}) as manage, \
             patch('fido2.hid.list_descriptors',return_value=[]), patch.object(ctypes, 'WinDLL', create=True, side_effect=OSError()), redirect_stderr(errors):
            if unplug:
                ctap.return_value.get_info.side_effect = OSError()
            if invalid_pin:
                manage.side_effect = credentials.CtapError(credentials.CtapError.ERR.PIN_INVALID)
            credentials.main()
        self.assertNotIn('12345', errors.getvalue())
        self.assertNotIn('test-only', errors.getvalue())
        self.assertNotIn(b'test-only', output.buffer.getvalue())
        return [json.loads(line) for line in output.buffer.getvalue().splitlines()], manage, errors.getvalue().splitlines()

    def test_only_private_pipe_receives_serial_then_pin_checked_once(self):
        replies, manage, stages = self.run_management([12345,12345], b'{"check":true}\n{"serial":12345,"pin":"test-only"}\n', invalid_pin=True)
        manage.assert_called_once()
        self.assertEqual(stages, ['connecting', 'pcsc', 'reading'])
        self.assertEqual(replies, [{'serials':[12345]}, {'error':'FIDO2 PIN 错误'}])

    def test_missing_serial_never_prompts_or_verifies(self):
        replies, manage, _ = self.run_management([None], b'')
        manage.assert_not_called()
        self.assertEqual(len(replies), 1)
        self.assertIn('序列号', replies[0]['error'])

    def test_pin_never_sent_to_replacement(self):
        replies, manage, _ = self.run_management([12345,54321], b'{"serial":12345,"pin":"test-only"}\n')
        manage.assert_not_called()
        self.assertIn('更换', replies[1]['error'])

    def test_removed_while_typing(self):
        replies, manage, _ = self.run_management([12345], b'{"check":true}\n', unplug=True)
        manage.assert_not_called()
        self.assertIn('断开', replies[1]['error'])

    def test_cancel_while_typing(self):
        replies, manage, _ = self.run_management([12345], b'')
        manage.assert_not_called()
        self.assertIn('取消', replies[1]['error'])


if __name__ == "__main__":
    unittest.main()
