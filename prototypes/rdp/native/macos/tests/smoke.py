#!/usr/bin/env python3
"""Isolated helper checks. Network tests bind 127.0.0.1 only, with fresh secrets."""
from pathlib import Path
import json
import os
import secrets
import select
import struct
import subprocess
import tempfile
import time

BASE = Path(__file__).resolve().parents[1]
HELPER = BASE / 'out/termdesk-freerdp'
OPENSSL = Path(os.environ.get('TERMDESK_RDP_OPENSSL_DIR', '/opt/homebrew/opt/openssl@3')) / 'bin/openssl'


class Helper:
    def __init__(self, synthetic=False):
        self.stderr = tempfile.TemporaryFile()
        self.p = subprocess.Popen([str(HELPER)] + (['--self-test'] if synthetic else []),
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=self.stderr, bufsize=0)

    def send(self, value):
        self.p.stdin.write((json.dumps(value) + '\n').encode())

    def exact(self, count, timeout=12):
        result = b''
        until = time.monotonic() + timeout
        while len(result) < count:
            assert select.select([self.p.stdout], [], [], max(0, until-time.monotonic()))[0], 'helper timeout'
            part = os.read(self.p.stdout.fileno(), count-len(result))
            assert part, 'unexpected helper EOF'
            result += part
        return result

    def read(self):
        length = struct.unpack('>I', self.exact(4))[0]
        assert 0 < length <= 65536
        header = json.loads(self.exact(length))
        assert 0 <= header['bytes'] <= 3840*2160*4
        return header, self.exact(header['bytes'])

    def close(self):
        if self.p.poll() is None:
            self.p.stdin.close()
            try: self.p.wait(timeout=5)
            except subprocess.TimeoutExpired: self.p.kill(); self.p.wait(); raise
        assert self.p.returncode == 0
        self.stderr.close()


def frame_protocol():
    h = Helper(synthetic=True)
    try:
        assert h.read()[0]['type'] == 'ready'
        assert h.read()[0]['state'] == 'connected'
        first, pixels = h.read()
        assert first['type'] == 'frame' and first['seq'] == 1
        assert first['rect'] == dict(x=0, y=0, width=8, height=6) and len(pixels) == 192
        h.send(dict(type='self-test-update', x=2, y=3, red=211))
        time.sleep(.08)
        assert not select.select([h.p.stdout], [], [], .08)[0], 'missing frame backpressure'
        h.send(dict(type='frame-ack', seq=999))
        assert not select.select([h.p.stdout], [], [], .08)[0], 'wrong ACK accepted'
        h.send(dict(type='frame-ack', seq=1))
        delta, pixels = h.read()
        assert delta['rect'] == dict(x=2, y=3, width=1, height=1)
        assert pixels == bytes([211, 42, 99, 255])
        h.send(dict(type='bounds', visible=False, focused=False))
        h.send(dict(type='frame-ack', seq=2))
        h.send(dict(type='self-test-update', x=4, y=1, red=155))
        assert not select.select([h.p.stdout], [], [], .15)[0], 'hidden frame sent'
        h.send(dict(type='bounds', visible=True, focused=True))
        full, pixels = h.read()
        assert full['rect'] == dict(x=0, y=0, width=8, height=6)
        assert pixels[(1*8+4)*4] == 155 and pixels[(3*8+2)*4] == 211
        h.send(dict(type='suspend', locked=True))
        h.send(dict(type='frame-ack', seq=full['seq']))
        h.send(dict(type='self-test-update', x=6, y=2, red=111))
        assert not select.select([h.p.stdout], [], [], .15)[0], 'locked frame sent'
        h.send(dict(type='suspend', locked=False))
        full, pixels = h.read()
        assert full['rect'] == dict(x=0, y=0, width=8, height=6)
        assert pixels[(2*8+6)*4] == 111
    finally:
        h.close()
    print('PASS binary frames, ACK, dirty baseline, hidden/locked resume, EOF cleanup')


def compile_fixture():
    subprocess.run(['clang++', '-std=c++17', '-fobjc-arc', '-O1', '-framework', 'Foundation',
        '-I'+str(BASE/'.cache/prefix/include/freerdp3'),
        '-I'+str(BASE/'.cache/prefix/include/winpr3'), str(BASE/'tests/fixture-server.mm'),
        '-L'+str(BASE/'out/lib'), '-lfreerdp3.3', '-lwinpr3.3',
        '-Wl,-rpath,@executable_path/../out/lib', '-o', str(BASE/'.cache/fixture-server')], check=True)


def loopback(mode):
    with tempfile.TemporaryDirectory(prefix='termdesk-rdp-fixture-') as tmp:
        directory = Path(tmp)
        key, cert = directory/'key.pem', directory/'cert.pem'
        subprocess.run([str(OPENSSL), 'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
            '-keyout', str(key), '-out', str(cert), '-days', '1', '-subj', '/CN=localhost',
            '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'],
            check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        key.chmod(0o600)
        password = secrets.token_urlsafe(32)
        config = directory/'fixture.json'
        config.write_text(json.dumps(dict(password=password, key=str(key), cert=str(cert), directory=str(directory), files=mode=='success')))
        config.chmod(0o600)
        stderr = tempfile.TemporaryFile()
        server = subprocess.Popen([str(BASE/'.cache/fixture-server'), str(config)],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=stderr, bufsize=0)
        helper = None
        try:
            assert select.select([server.stdout], [], [], 5)[0], 'fixture did not start'
            raw = server.stdout.readline()
            assert raw, 'fixture could not bind loopback or initialize crypto'
            listening = json.loads(raw)
            helper = Helper()
            assert helper.read()[0]['type'] == 'ready'
            helper.send(dict(type='connect', host='127.0.0.1', port=listening['port'],
                username='fixture', domain='fixture', password=(password if mode!='bad-password' else password+'invalid'),
                width=320, height=240, network='tcp'))
            certificate_seen = connected = fixture_pixels = False
            messages = []
            for _ in range(30):
                message, payload = helper.read()
                messages.append(message)
                if message['type'] == 'certificate':
                    assert not certificate_seen, 'unexpected duplicate certificate prompt'
                    certificate_seen = True
                    helper.send(dict(type='certificate-decision', fingerprint=message['fingerprint'], accept=mode!='reject-certificate'))
                elif message['type'] == 'state':
                    connected |= message['state'] == 'connected'
                    if message['state'] == 'connected':
                        helper.send(dict(type='bounds', visible=True, focused=True))
                    if message['state'] in ('error', 'closed'): break
                elif message['type'] == 'frame':
                    assert connected
                    helper.send(dict(type='frame-ack', seq=message['seq']))
                    if bytes([33, 66, 99, 255]) in payload:
                        fixture_pixels = True
                        break
            if not certificate_seen:
                helper.stderr.seek(0); stderr.seek(0)
                print('Fixture diagnostic:', messages)
                print('Helper diagnostic:', helper.stderr.read().decode(errors='replace').replace(password, '[redacted]')[-4000:])
                print('Server diagnostic:', stderr.read().decode(errors='replace').replace(password, '[redacted]')[-4000:])
            assert certificate_seen
            if mode == 'success':
                assert connected and fixture_pixels, 'NLA or GDI bitmap roundtrip failed'
                # Confirm all three static channels coexist and stay separate.
                for channel, expected, value in [('file-response', 'file-channel', 'fixture'),
                                                  ('public-key-request', 'public-key-request', 'get:' + 'a'*32),
                                                  ('login-request', 'login-request', 'c'*32+':'+'A'*3100)]:
                    server.stdin.write((json.dumps(dict(type=channel, packet=value))+'\n').encode())
                    for _ in range(20):
                        header, _ = helper.read()
                        if header['type']=='frame':
                            helper.send(dict(type='frame-ack', seq=header['seq']))
                        if header['type']==expected:
                            assert header['packet']==value
                            break
                    else: raise AssertionError('channel not received: '+expected)
                helper.send(dict(type='login-response',packet='c'*32+':'+'B'*100))
                helper.send(dict(type='public-key-response',packet='a'*32+':'+ 'b'*3000))
                server.stdin.write(b'{"type":"rtt"}\n{"type":"update","seq":7}\n')
                for _ in range(10):
                    message, payload = helper.read()
                    if message['type'] == 'frame':
                        helper.send(dict(type='frame-ack', seq=message['seq']))
                        if bytes([7, 0, 173, 255]) in payload: break
                else: raise AssertionError('fixture commanded update was not displayed')
                helper.send(dict(type='input', kind='key', scanCode=30, down=True, extended=False))
                helper.send(dict(type='input', kind='pointer', x=12, y=13, flags=0x9000))
                helper.send(dict(type='release-input'))
                time.sleep(.15)
            else:
                assert not connected and not fixture_pixels, 'unapproved certificate / wrong credentials accepted'
            helper.close()
            server.wait(timeout=5)
            events = [json.loads(line) for line in server.stdout.read().splitlines() if line.startswith(b'{')]
            if mode == 'success':
                assert any(x['type']=='login-response' and x['packet']=='c'*32+':'+'B'*100 for x in events)
                assert any(x['type']=='public-key-response' and x['packet']=='a'*32+':'+ 'b'*3000 for x in events)
                assert any(x['type']=='authenticated' for x in events)
                assert any(x['type']=='rtt-sent' and x['ok'] for x in events)
                assert any(x['type']=='update-sent' and x['seq']==7 and x['ok'] for x in events)
                assert any(x['type']=='key' and x['code']==30 and not x['flags']&0x8000 for x in events)
                assert any(x['type']=='key' and x['code']==30 and x['flags']&0x8000 for x in events)
                assert any(x['type']=='pointer' and x['x']==12 and x['y']==13 and x['flags']&0x8000 for x in events)
                assert any(x['type']=='pointer' and x['flags']==0x1000 for x in events)
            else:
                assert not any(x['type']=='authenticated' for x in events)
        finally:
            if helper and helper.p.poll() is None:
                helper.p.kill(); helper.p.wait()
            if server.poll() is None: server.kill(); server.wait()
            stderr.close()
    print('PASS loopback '+mode)


if __name__ == '__main__':
    frame_protocol()
    compile_fixture()
    for mode in ('reject-certificate', 'success', 'bad-password'):
        loopback(mode)
