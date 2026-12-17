"""Run the packaged Python protocol with isolated in-memory CTAP devices."""
from hashlib import sha256
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock
import sys
import time

from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec, ed25519
from fido2.webauthn import AuthenticatorData

root, profile, mode = sys.argv[1:]
sys.path.insert(0, root)
import credentials as fido

R = fido.R
seed = Path(profile, 'test-seed').read_bytes()


class Device:
    def __init__(self, serial):
        self.serial = serial
        self.info = SimpleNamespace(extensions=['credProtect'], options={'clientPin': True, 'alwaysUv': mode == 'uv'})
        material = sha256(seed + bytes([serial])).digest()
        self.handle = sha256(material).digest()
        self.rp = 'ssh:integration-test'
        if serial == 2 and Path(profile, 'backup-rp').exists():
            self.rp = Path(profile, 'backup-rp').read_text()
        if serial == 1:
            self.key = ed25519.Ed25519PrivateKey.from_private_bytes(material)
            self.cose = {1: 1, -1: 6, 3: -8, -2: self.key.public_key().public_bytes_raw()}
        else:
            self.key = ec.derive_private_key(int.from_bytes(material[:31], 'big')+1, ec.SECP256R1())
            point = self.key.public_key().public_numbers()
            self.cose = {1: 2, -1: 1, 3: -7, -2: point.x.to_bytes(32, 'big'), -3: point.y.to_bytes(32, 'big')}

    def make_credential(self, challenge, rp, user, algorithms, **kwargs):
        assert self.serial == 2 and len(challenge) == 32 and algorithms[0]['alg'] == -7
        assert user['name'] == 'fixture' and kwargs['options']['rk']
        self.rp = rp['id']
        Path(profile, 'backup-rp').write_text(self.rp)

    def get_metadata(self):
        return {R.EXISTING_CRED_COUNT: 1, R.MAX_REMAINING_COUNT: 20}

    def enumerate_rps(self):
        return [{R.RP: {'id': self.rp}, R.RP_ID_HASH: sha256(self.rp.encode()).digest()}]

    def enumerate_creds(self, _):
        return [{R.USER: {'name': 'fixture', 'displayName': 'lab-' + str(self.serial)},
                 R.PUBLIC_KEY: self.cose, R.CREDENTIAL_ID: {'id': self.handle},
                 R.CRED_PROTECT: 3 if self.serial == 2 else 2}]

    def get_assertion(self, rp, challenge, descriptors, options, **kwargs):
        assert descriptors[0]['id'] == self.handle and rp == self.rp and options['up']
        if mode == 'delay':
            time.sleep(10)
        verified = 'pin_uv_param' in kwargs
        assert self.serial != 2 or verified
        auth = AuthenticatorData.create(sha256(rp.encode()).digest(), 5 if verified else 1, 1)
        digest = auth + challenge
        signature = (self.key.sign(digest) if self.serial == 1 else
                     self.key.sign(digest, ec.ECDSA(hashes.SHA256())))
        return SimpleNamespace(auth_data=auth, signature=signature)


def token(value, *_):
    if value != seed.hex():
        raise fido.CtapError(fido.CtapError.ERR.PIN_INVALID)
    return bytes(32)


# No actual device enumeration, PIN verification or USB traffic.
fido.open_devices = lambda stack, multiple: ([Device(1), Device(2)] if multiple else
                                             [Device(2 if mode == 'backup' else 1)])
fido.device_serial = lambda device: device.serial
fido.Ctap2 = lambda device: device
fido.CredentialManagement = MagicMock(side_effect=lambda device, *_: device)
fido.CredentialManagement.is_supported.return_value = True
fido.ClientPin = MagicMock()
fido.ClientPin.return_value.get_pin_token.side_effect = token
fido.main()
