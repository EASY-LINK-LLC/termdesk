"""Isolated CTAP boundary tests. No connected authenticator is accessed."""
import base64
import io
import json
import subprocess
import hashlib
import tempfile
from contextlib import ExitStack
from types import SimpleNamespace
from cryptography.hazmat.primitives import hashes
from fido2.webauthn import AuthenticatorData
import sys
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec, ed25519
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "native" / "fido2"))
import credentials as fido


class DeviceCredentialsTest(unittest.TestCase):
    def setUp(self):
        self.ctap = MagicMock()
        self.ctap.info.extensions = ["credProtect"]
        self.reader = MagicMock()
        self.patch("CredentialManagement.is_supported", return_value=True)
        self.patch("ClientPin")
        self.patch("CredentialManagement", return_value=self.reader)
        self.request = {"action": "create", "pin": "test-only", "username": "dev", "name": ""}

    def patch(self, name, **options):
        patcher = patch.object(fido, name, **options) if "." not in name else patch("credentials." + name, **options)
        self.addCleanup(patcher.stop)
        return patcher.start()

    def stock(self, used, remaining):
        self.reader.get_metadata.return_value = {fido.R.EXISTING_CRED_COUNT: used, fido.R.MAX_REMAINING_COUNT: remaining}

    def pin_device(self, configured, minimum=4):
        ctap = MagicMock()
        ctap.info.options = {"clientPin": configured}
        ctap.info.min_pin_length = minimum
        ctap.info.extensions = ["credProtect"]
        ctap.get_info.return_value = ctap.info
        return ctap

    def exchange(self, available, action, *packets):
        source = io.BytesIO(b"".join(json.dumps(m).encode() + b"\n" for m in packets))
        output = io.BytesIO()
        with patch.object(sys, "stdin", SimpleNamespace(buffer=source)), patch.object(
                sys, "stdout", SimpleNamespace(buffer=output)):
            result = fido.wait_for_pin(available, action)
        self.assertNotIn(b"test-only", output.getvalue())
        return result, [json.loads(line) for line in output.getvalue().splitlines()]

    def test_new_pin_then_create_on_same_handle(self):
        device, before, after = MagicMock(), self.pin_device(False, 6), self.pin_device(True, 6)
        self.patch("device_serial", return_value=51)
        connect = self.patch("Ctap2", side_effect=[before, after])
        available = fido.management_devices([device], "create")
        (ctap, serial, fields), frames = self.exchange(available, "create",
            dict(serial=51, step="setup", newPin="test-only"), {"check": True},
            dict(serial=51, step="continue", name="", username="dev"))
        self.assertIs(ctap, after)
        self.assertEqual(serial, 51)
        self.assertEqual(fields["pin"], "test-only")
        self.assertEqual(frames, [
            {"devices": [dict(serial=51, pinSet=False, minimum=6)]},
            {"devices": [dict(serial=51, pinSet=True, minimum=6, ready=True)]}])
        self.assertEqual([call.args[0] for call in connect.call_args_list], [device, device])
        fido.ClientPin.return_value.set_pin.assert_called_once_with("test-only")
        before.make_credential.assert_not_called()
        self.stock(0, 99)
        self.reader.enumerate_rps.return_value = []
        fido.manage(ctap, dict(fields, action="create"), serial)
        after.make_credential.assert_called_once()

    def test_configured_key_never_changes_pin(self):
        self.patch("device_serial", return_value=51)
        configured = self.pin_device(True)
        for step in ("setup", "change"):
            with self.assertRaises(fido.UserError):
                self.exchange({51: (MagicMock(), configured)}, "create",
                              dict(serial=51, step=step, pin="old-test-only", newPin="test-only"))
        fido.ClientPin.assert_not_called()
        configured.make_credential.assert_not_called()

    def test_refuse_invalid_or_unsupported_pin_setup(self):
        self.patch("device_serial", return_value=51)
        before = self.pin_device(False, 6)
        unsupported = self.pin_device(None)
        unsupported.info.options.clear()
        with self.assertRaises(fido.UserError):
            fido.pin_info(unsupported, 51)
        for action, new in [("read", "test-only"), ("login", "test-only"), ("create", "short"),
                            ("create", "字"*22)]:
            with self.assertRaises(fido.UserError):
                self.exchange({51: (MagicMock(), before)}, action,
                              dict(serial=51, step="setup", newPin=new))
        before.get_info.return_value = self.pin_device(True).info
        with self.assertRaises(fido.UserError):
            self.exchange({51: (MagicMock(), before)}, "create",
                          dict(serial=51, step="setup", newPin="test-only"))
        fido.ClientPin.return_value.set_pin.assert_not_called()

    def test_setup_requires_confirmation_and_cannot_follow_switch_or_removal(self):
        self.patch("device_serial", return_value=51)
        connect = self.patch("Ctap2")
        for case in ("unconfirmed", "different", "discard", "unplug", "cancel"):
            after = self.pin_device(case != "unconfirmed")
            connect.return_value = after
            steps = [dict(serial=51, step="setup", newPin="test-only")]
            if case == "discard":
                steps.append(dict(serial=51, step="discard"))
            if case == "unplug":
                after.get_info.side_effect = OSError()
                steps.append({"check": True})
            if case != "cancel":
                steps.append(dict(serial=52 if case == "different" else 51,
                                  step="continue", username="dev", name=""))
            with self.assertRaises(fido.UserError):
                self.exchange({51: (MagicMock(), self.pin_device(False)),
                               52: (MagicMock(), self.pin_device(True))}, "create", *steps)
            after.make_credential.assert_not_called()

    def test_management_keeps_both_usb_keys_until_selection(self):
        first, second, unrelated = MagicMock(), MagicMock(), MagicMock()
        first.descriptor.vid = second.descriptor.vid = 0x1050
        unrelated.descriptor.vid = 0x1234
        with patch.object(sys, 'platform', 'darwin'), patch.object(fido.CtapHidDevice, 'list_devices',
                return_value=[first, unrelated, second]), ExitStack() as stack:
            self.assertEqual(fido.open_devices(stack, multiple=True), [first, second])
            unrelated.close.assert_called_once()
            first.close.assert_not_called()
            second.close.assert_not_called()
        first.close.assert_called_once()
        second.close.assert_called_once()

    def test_list_site_and_ssh(self):
        self.stock(2, 98)
        self.reader.enumerate_rps.return_value = [
            {fido.R.RP: {"id": rp}, fido.R.RP_ID_HASH: rp} for rp in ("example.com", "ssh:")
        ]
        self.reader.enumerate_creds.side_effect = lambda rp: [
            {fido.R.USER: {"name": "dev"}, fido.R.CREDENTIAL_ID: {"id": rp.encode()}}
        ]
        result = fido.manage(self.ctap, dict(self.request, action="read"))
        self.assertEqual([e["application"] for e in result["entries"]], ["example.com", "ssh:"])
        self.assertEqual(result["limit"], 99)
        self.ctap.make_credential.assert_not_called()

    def test_match_only_the_inserted_bound_handle(self):
        self.ctap.info.options = {}
        rp = "ssh:test"
        handles = [b"master", b"standby"]
        candidates = [{"application": rp, "handle": base64.b64encode(h).decode(),
                       "id": hashlib.sha256(h).hexdigest()} for h in handles]
        request = {"action": "match", "candidates": candidates}
        for inserted in [*handles, b"other"]:
            def probe(application, challenge, allow, options):
                self.assertEqual(application, rp)
                self.assertEqual(options, {"up": False})
                if allow[0]["id"] != inserted:
                    raise fido.CtapError(fido.CtapError.ERR.NO_CREDENTIALS)
                return SimpleNamespace(credential=None, auth_data=SimpleNamespace(
                    rp_id_hash=hashlib.sha256(rp.encode()).digest()))
            self.ctap.get_assertion.side_effect = probe
            if inserted in handles:
                self.assertEqual(fido.manage(self.ctap, request), {"matched": hashlib.sha256(inserted).hexdigest()})
            else:
                with self.assertRaisesRegex(fido.UserError, "未匹配"):
                    fido.manage(self.ctap, request)
        self.ctap.info.options = {"alwaysUv": True}
        self.assertEqual(fido.manage(self.ctap, request), {"pinRequired": True})
        self.reader.enumerate_rps.return_value = [{fido.R.RP: {"id": rp}, fido.R.RP_ID_HASH: bytes(32)}]
        self.reader.enumerate_creds.return_value = [{fido.R.CREDENTIAL_ID: {"id": handles[1]}}]
        self.assertEqual(fido.manage(self.ctap, dict(request, pin="test-only")), {"matched": candidates[1]["id"]})

    def test_mac_login_uses_local_reference_without_pin_or_enumeration(self):
        ref = dict(id="key", deviceSerial=17, publicKey="key", application="ssh:test", handle="ref")
        request = dict(action="login", publicKey="key", challenge="hash", references=[ref])
        devices = {17: (None, self.ctap), 21: (None, MagicMock())}
        self.ctap.info.options = {}
        with patch.object(fido, "sign_ssh", return_value={"signature": "signed"}) as sign:
            self.assertEqual(fido.touch_login(devices, request), {"signature": "signed"})
            sign.assert_called_once_with(self.ctap, {**ref, "challenge": "hash"})
            fido.ClientPin.assert_not_called()
            self.reader.enumerate_creds.assert_not_called()
            for refs in ([], [{**ref, "requiresPin": True}], [{**ref, "publicKey": "other"}]):
                self.assertIsNone(fido.touch_login(devices, dict(request, references=refs)))
            self.ctap.info.options = {"alwaysUv": True}
            self.assertIsNone(fido.touch_login(devices, request))
            sign.assert_called_once()

    def test_mac_touch_selects_backup_before_signing_and_pins_only_that_key_on_fallback(self):
        devices = {22: (None, self.ctap)}
        self.ctap.info.options = {"clientPin": True}
        keys = ["first", "backup"]
        refs = [dict(id=key, publicKey=key, deviceSerial=serial) for key, serial in zip(keys, [11, 22])]
        candidates = [dict(publicKey=key, challenge=key+"-hash") for key in keys]
        request = dict(action="login", candidates=candidates, references=refs)
        with patch.object(fido, "sign_ssh", return_value={"pinRequired": True}) as sign, \
                patch.object(sys, "stdin") as stdin, patch("builtins.print") as output:
            self.assertIsNone(fido.touch_login(devices, dict(request, references=refs[:1])))
            stdin.buffer.readline.return_value = b""
            with self.assertRaisesRegex(fido.UserError, "取消"):
                fido.touch_login(devices, request)
            sign.assert_not_called()
            output.reset_mock()
            stdin.buffer.readline.return_value = b'{"ready":true}\n'
            self.assertIsNone(fido.touch_login(devices, request))
            output.assert_called_once_with('{"matchedIndex": 1}', flush=True)
            sign.assert_called_once_with(self.ctap, {**refs[1], "challenge": "backup-hash"})
            self.assertNotIn("candidates", request)
            self.assertEqual(request["publicKey"], "backup")
            with patch.object(fido, "credential_list", return_value={"entries": [refs[0]]}):
                with self.assertRaisesRegex(fido.UserError, "没有本次登录公钥"):
                    fido.manage(self.ctap, dict(request, pin="test-only"), 22)
            sign.assert_called_once()

    def test_mac_login_learns_only_the_matching_reference_after_pin(self):
        ref = dict(id="key", publicKey="key", application="ssh:test", handle="ref", deviceSerial=17)
        request = dict(action="login", publicKey="key", challenge="hash", references=[], pin="test-only")
        with patch.object(fido, "credential_list", return_value={"entries": [dict(ref, name="name")]}), \
                patch.object(fido, "sign_ssh", return_value={"signature": "signed"}):
            self.assertEqual(fido.manage(self.ctap, request, 17), {"signature": "signed", "reference": ref})

    def test_mac_pin_login_requires_a_matching_resident_key(self):
        request = dict(action="login", publicKey="fixture-public", pin="test-only", challenge="fixture")
        entry = dict(publicKey="fixture-public", handle="fixture-ref", application="ssh:demo")
        with patch.object(fido, "credential_list", return_value={"entries": [entry]}), patch.object(fido, "sign_ssh") as sign:
            with self.assertRaises(fido.UserError):
                fido.manage(self.ctap, dict(request, publicKey="other"), 15)
            sign.assert_not_called()
            fido.manage(self.ctap, request, 15)
            sign.assert_called_once_with(self.ctap, {**entry, "pin": "test-only", "challenge": "fixture"})

    def test_login_matches_inserted_key_and_waits_for_the_server(self):
        request = dict(action="login", pin="test-only", candidates=[
            dict(publicKey=key, challenge=key+"-challenge") for key in ("master", "standby")])
        for name in ("master", "standby", "other"):
            entry = dict(publicKey=name, application="ssh:test")
            with patch.object(fido, "credential_list", return_value={"entries": [entry]}), \
                    patch.object(fido, "sign_ssh") as sign, patch.object(sys, "stdin") as stdin, \
                    patch("builtins.print") as output:
                stdin.buffer.readline.return_value = b''
                with self.assertRaises(fido.UserError):
                    fido.manage(self.ctap, request, 12)
                sign.assert_not_called()
                if name == "other":
                    output.assert_not_called()
                    continue
                output.assert_called_once_with('{"matchedIndex": %d}' % int(name == "standby"), flush=True)
                stdin.buffer.readline.return_value = b'{"ready":true}\n'
                fido.manage(self.ctap, request, 12)
                sign.assert_called_once_with(self.ctap, {**entry, "pin": "test-only", "challenge": name+"-challenge"})

    def test_shared_login_keeps_one_connection_for_resolution_and_signature(self):
        entry = dict(publicKey="fixture", application="ssh:test", id="a"*64, handle="fixture")
        request = {"entry": dict(publicKey="fixture", application="ssh:test", digest=entry["id"]),
                   "challenge": "test-challenge"}
        with patch.object(fido, "manage", return_value={"entries": [entry]}) as read, \
                patch.object(fido, "sign_ssh", return_value={"signature": "test"}) as sign, \
                patch.object(sys, "stdin") as stdin, patch("builtins.print") as output:
            stdin.buffer.readline.return_value = b'{"pin":"test-only"}\n'
            result = fido.sign_card(self.ctap, request)
            read.assert_called_once_with(self.ctap, {"action": "read", "pin": "test-only"})
            sign.assert_called_once_with(self.ctap, {**entry, "pin": "test-only", "challenge": "test-challenge"})
            self.assertEqual(result["reference"], entry)
            output.assert_called_once_with("card-pin", file=sys.stderr, flush=True)
            request["entry"] = entry
            fido.sign_card(self.ctap, request)
            self.assertEqual(sign.call_args.args[1], {**entry, "challenge": "test-challenge"})
            stdin.buffer.readline.assert_called_once()

    def test_shared_key_matches_bound_public_key_and_digest_after_pin(self):
        entry = dict(publicKey="fixture", application="ssh:test", id="a"*64, handle="fixture")
        candidate = dict(publicKey="fixture", application="ssh:test", digest=entry["id"])
        request = {"candidates": [dict(candidate, publicKey="other"), candidate]}
        with patch.object(fido, "manage", return_value={"entries": [entry]}) as read:
            self.assertEqual(fido.resolve_card_key(self.ctap, request), {"pinRequired": True})
            read.assert_not_called()
            request["pin"] = "test-only"
            self.assertEqual(fido.resolve_card_key(self.ctap, request), {"reference": entry})
            read.assert_called_once_with(self.ctap, {"action": "read", "pin": "test-only"})
            candidate["digest"] = "b"*64
            with self.assertRaises(fido.NoMatchingCredential):
                fido.resolve_card_key(self.ctap, request)
            del candidate["digest"]
            self.assertEqual(fido.resolve_card_key(self.ctap, request), {"reference": entry})

    def test_serial_selects_bound_backup_without_probing(self):
        request = {"action": "match", "candidates": [
            {"id": "primary", "deviceSerial": 11}, {"id": "backup", "deviceSerial": 22}]}
        self.assertEqual(fido.manage(self.ctap, request, 22), {"matched": "backup"})
        with self.assertRaisesRegex(fido.UserError, "未匹配"):
            fido.manage(self.ctap, request, 33)
        self.ctap.get_assertion.assert_not_called()
        fido.ClientPin.assert_not_called()

    def test_serial_limits_legacy_or_ambiguous_probes(self):
        self.ctap.info.options = {}
        self.ctap.get_assertion.side_effect = fido.CtapError(fido.CtapError.ERR.NO_CREDENTIALS)
        candidates = []
        for i, serial in enumerate([11, 22, 22, None]):
            raw = bytes([i])
            candidates.append({"id": hashlib.sha256(raw).hexdigest(), "application": "ssh:test",
                               "handle": base64.b64encode(raw).decode(), "deviceSerial": serial})
        for serial, expected in [(22, [1, 2]), (33, [3]), (None, [0, 1, 2, 3])]:
            self.ctap.get_assertion.reset_mock()
            with self.assertRaisesRegex(fido.UserError, "未匹配"):
                fido.manage(self.ctap, {"action": "match", "candidates": candidates}, serial)
            self.assertEqual([call.args[2][0]["id"][0] for call in self.ctap.get_assertion.call_args_list], expected)

    def test_serial_reads_same_device_and_restores_fido_on_pcsc(self):
        info = bytes.fromhex("0901010102040000002a")
        hid = MagicMock(spec=fido.CtapHidDevice)
        hid.call.return_value = info
        self.assertEqual(fido.device_serial(hid), 42)
        hid.call.assert_called_once_with(0x42, bytes(1))
        hid.call.return_value = info[:-1]
        self.assertIsNone(fido.device_serial(hid))
        pcsc = MagicMock()
        ok = bytes.fromhex("9000")
        for reply, expected in [(info + ok, 42), (bytes.fromhex("6d00"), None)]:
            pcsc.call.side_effect = [ok, reply, ok]
            self.assertEqual(fido.device_serial(pcsc), expected)
            self.assertTrue(pcsc.call.call_args.args[1].endswith(bytes.fromhex("a0000006472f0001")))

    def test_copy_public_keys(self):
        key = ec.generate_private_key(ec.SECP256R1()).public_key()
        point = key.public_bytes(serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint)
        cose = {1: 2, 3: -7, -1: 1, -2: point[1:33], -3: point[33:]}
        rp = "ssh:termdesk-fixture"
        ed = ed25519.Ed25519PrivateKey.generate().public_key().public_bytes_raw()
        for obj, fields in [(cose, [b"sk-ecdsa-sha2-nistp256@openssh.com", b"nistp256", point]),
                            ({1: 1, 3: -8, -1: 6, -2: ed}, [b"sk-ssh-ed25519@openssh.com", ed])]:
            line = fido.format_public_key(rp, obj)
            blob = base64.b64decode(line.split()[1])
            for field in [*fields, rp.encode()]:
                length = int.from_bytes(blob[:4], "big")
                self.assertEqual(blob[4:4 + length], field)
                blob = blob[4 + length:]
            self.assertEqual(blob, b"")
            subprocess.run(["ssh-keygen", "-lf", "-"], input=line+"\n", text=True, capture_output=True, check=True)
        pem = fido.format_public_key("example.test", cose)
        self.assertEqual(serialization.load_pem_public_key(pem.encode()).public_numbers(), key.public_numbers())

    def test_signatures_verify_in_openssh(self):
        for touch_only in [False, True]:
            with self.subTest(touch_only=touch_only):
                self.verify_signatures(touch_only)

    def verify_signatures(self, touch_only):
        field = lambda data: len(data).to_bytes(4, 'big') + data
        digest = lambda data: hashlib.sha256(data).digest()
        message = b"isolated signing fixture"
        namespace = b"test"
        envelope = field(namespace) + field(b"") + field(b"sha256")
        challenge = digest(b"SSHSIG" + envelope + field(digest(message)))
        rp = "ssh:test"
        auth = AuthenticatorData(digest(rp.encode()) + bytes([1 if touch_only else 5, 0, 0, 0, 1]))
        handle = {"type": "public-key", "id": b"selected"}
        for private in [ec.generate_private_key(ec.SECP256R1()), ed25519.Ed25519PrivateKey.generate()]:
            key = private.public_key()
            signed = bytes(auth) + challenge
            if isinstance(key, ec.EllipticCurvePublicKey):
                point = key.public_bytes(serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint)
                cose = {1: 2, 3: -7, -1: 1, -2: point[1:33], -3: point[33:]}
                sig = private.sign(signed, ec.ECDSA(hashes.SHA256()))
            else:
                cose = {1: 1, 3: -8, -1: 6, -2: key.public_bytes_raw()}
                sig = private.sign(signed)
            public = fido.format_public_key(rp, cose)
            self.reader.enumerate_creds.return_value = [{fido.R.CREDENTIAL_ID: handle, fido.R.PUBLIC_KEY: cose}]
            self.ctap.get_assertion.return_value = SimpleNamespace(auth_data=auth, signature=sig)
            request = dict(self.request, action="sign", application=rp, publicKey=public,
                           challenge=base64.b64encode(challenge), id=digest(handle["id"]).hex())
            request["handle"] = base64.b64encode(handle["id"]).decode()
            if touch_only:
                del request["pin"]
                self.reader.enumerate_creds.reset_mock()
                fido.ClientPin.reset_mock()
            with self.assertRaises(fido.UserError):
                fido.manage(self.ctap, dict(request, id="0"*64))
            self.ctap.get_assertion.assert_not_called()
            reply = fido.manage(self.ctap, request)
            self.assertEqual(self.ctap.get_assertion.call_args.args, (rp, challenge, [handle]))
            if touch_only:
                self.reader.enumerate_creds.assert_not_called()
                fido.ClientPin.assert_not_called()
                self.assertNotIn("pin_uv_param", self.ctap.get_assertion.call_args.kwargs)
                self.assertTrue(self.ctap.get_assertion.call_args.kwargs["options"]["up"])
            self.ctap.get_assertion.reset_mock()
            body = base64.b64decode(reply["signature"])
            algorithm, blob = public.split()
            ssh_sig = field(algorithm.encode()) + field(body[:-5]) + body[-5:]
            encoded = base64.b64encode(b"SSHSIG" + (1).to_bytes(4, "big") +
                                       field(base64.b64decode(blob)) + envelope + field(ssh_sig))
            with tempfile.TemporaryDirectory() as path:
                allowed = Path(path) / "allowed"
                allowed.write_text("test " + public + "\n")
                signature = Path(path) / "signature"
                signature.write_bytes(b"-----BEGIN SSH SIGNATURE-----\n" + encoded + b"\n-----END SSH SIGNATURE-----\n")
                subprocess.run(["ssh-keygen", "-Y", "verify", "-f", str(allowed), "-I", "test",
                                "-n", namespace.decode(), "-s", str(signature)], input=message, capture_output=True, check=True)

    def test_touch_only_obeys_device_pin_policy_and_requires_real_presence(self):
        raw_id = b"selected"
        rp = "ssh:test"
        request = {"action": "sign", "handle": base64.b64encode(raw_id),
                   "id": hashlib.sha256(raw_id).hexdigest(), "application": rp,
                   "challenge": base64.b64encode(bytes(32))}
        self.ctap.info.options = {"alwaysUv": True}
        self.assertEqual(fido.manage(self.ctap, request), {"pinRequired": True})
        self.ctap.get_assertion.assert_not_called()
        self.ctap.info.options = {}
        self.ctap.get_assertion.side_effect = fido.CtapError(fido.CtapError.ERR.PUAT_REQUIRED)
        self.assertEqual(fido.manage(self.ctap, request), {"pinRequired": True})
        self.ctap.get_assertion.side_effect = None
        auth = AuthenticatorData(hashlib.sha256(rp.encode()).digest() + bytes(5))
        self.ctap.get_assertion.return_value = SimpleNamespace(auth_data=auth)
        with self.assertRaisesRegex(fido.UserError, "未完成"):
            fido.manage(self.ctap, request)

    def test_create_99th_and_distinct_rp(self):
        self.stock(98, 2)
        with patch.object(fido, "credential_list", return_value={"used": 99}):
            for _ in range(2):
                self.assertEqual(fido.manage(self.ctap, self.request)["used"], 99)
        first, second = self.ctap.make_credential.call_args_list
        self.assertTrue(first.args[1]["id"].startswith("ssh:"))
        self.assertNotEqual(first.args[1]["id"], second.args[1]["id"])
        self.assertEqual(first.kwargs["options"], {"rk": True})

    def test_full_or_reserved_slot(self):
        for used, remaining in ((99, 1), (99, 30), (100, 0), (24, 1), (23, 0)):
            with self.subTest(used=used, remaining=remaining):
                self.stock(used, remaining)
                with self.assertRaises(fido.UserError):
                    fido.manage(self.ctap, self.request)
        self.ctap.make_credential.assert_not_called()

    def test_full_key_does_not_block_another_key(self):
        second_key = MagicMock()
        second_key.info.extensions = ["credProtect"]
        second_reader = MagicMock()
        second_reader.get_metadata.return_value = {fido.R.EXISTING_CRED_COUNT: 98, fido.R.MAX_REMAINING_COUNT: 2}
        readers = {self.ctap: self.reader, second_key: second_reader}
        fido.CredentialManagement.side_effect = lambda ctap, *_: readers[ctap]
        self.stock(99, 1)
        with self.assertRaises(fido.UserError):
            fido.manage(self.ctap, self.request)
        with patch.object(fido, "credential_list", return_value={"used": 99}):
            fido.manage(second_key, self.request)
        self.ctap.make_credential.assert_not_called()
        second_key.make_credential.assert_called_once()

    def test_unknown_capacity_and_delete_never_write(self):
        self.reader.get_metadata.return_value = {}
        with self.assertRaises(KeyError):
            fido.manage(self.ctap, self.request)
        with self.assertRaises(fido.UserError):
            fido.manage(self.ctap, dict(self.request, action="delete"))
        self.ctap.make_credential.assert_not_called()
        self.reader.delete_cred.assert_not_called()

    def test_created_but_refresh_failed(self):
        self.stock(98, 2)
        with patch.object(fido, "credential_list", side_effect=ValueError):
            with self.assertRaisesRegex(fido.UserError, "已创建"):
                fido.manage(self.ctap, self.request)
        self.ctap.make_credential.assert_called_once()


if __name__ == "__main__":
    unittest.main()
