#!/usr/bin/env python3
"""Real loopback CLIPRDR/Unicode checks, isolated files and ephemeral NLA secrets.

Builds only the test peer using the already cached upstream server channel sources.
Does not access the system clipboard or connect to any user-configured destination.
"""
from pathlib import Path
import hashlib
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


def compile_fixture():
    includes = ['-I' + str(BASE / '.cache/prefix/include/freerdp3'), '-I' + str(BASE / '.cache/prefix/include/winpr3')]
    upstream = BASE / '.cache/FreeRDP-3.33.1/channels/cliprdr'
    objects = []
    sources = [
        ('clipboard-server', upstream / 'server/cliprdr_main.c'),
        ('clipboard-common', upstream / 'cliprdr_common.c'),
        ('display-server', upstream.parent / 'disp/server/disp_main.c'),
        ('display-common', upstream.parent / 'disp/disp_common.c'),
    ]
    for name, source in sources:
        output = BASE / ('.cache/' + name + '.o')
        subprocess.run(['clang', '-std=gnu17', '-O1', *includes, '-c', str(source), '-o', str(output)], check=True)
        objects.append(str(output))
    subprocess.run(['clang++', '-std=c++17', '-fobjc-arc', '-O1', '-framework', 'Foundation', *includes,
        str(BASE / 'tests/clipboard-fixture.mm'), *objects, '-L' + str(BASE / 'out/lib'), '-lfreerdp3.3', '-lwinpr3.3',
        '-Wl,-rpath,@executable_path/../out/lib', '-o', str(BASE / '.cache/clipboard-fixture')], check=True)


class Loopback:
    def __init__(self, directory):
        self.directory = directory
        self.stderr = []
        self.events = []
        self.helper = self.peer = None
        try:
            self.password = secrets.token_urlsafe(32)
            key, cert = directory / 'key.pem', directory / 'cert.pem'
            subprocess.run([str(OPENSSL), 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', str(key),
                '-out', str(cert), '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'],
                check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            key.chmod(0o600)
            config = directory / 'fixture.json'
            config.write_text(json.dumps(dict(password=self.password, key=str(key), cert=str(cert), directory=str(directory))))
            config.chmod(0o600)
            self.peer = self.start([str(BASE / '.cache/clipboard-fixture'), str(config)])
            self.wait(lambda event: event.get('type') == 'listening')
            port = next(event['port'] for source, event in self.events if source == 'peer' and event.get('type') == 'listening')
            self.helper = self.start([str(HELPER)])
            self.wait(lambda event: event.get('type') == 'ready', source='helper')
            self.send_helper(dict(type='connect', host='127.0.0.1', port=port, username='fixture', domain='fixture',
                password=self.password, width=320, height=240, scaleFactor=2, network='tcp'))
            self.wait(lambda event: event.get('type') == 'state' and event.get('state') == 'connected', source='helper')
            self.send_helper(dict(type='bounds', visible=True, focused=True))
            self.send_helper(dict(type='clipboard-enable', enabled=True))
            self.wait(lambda event: event.get('type') == 'clipboard-started' and event.get('code') == 0)
        except BaseException:
            self.diagnose()
            self.close()
            raise

    def start(self, args):
        log = tempfile.TemporaryFile()
        self.stderr.append(log)
        return subprocess.Popen(args, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=log, bufsize=0)

    def send(self, process, value):
        process.stdin.write((json.dumps(value, ensure_ascii=True) + '\n').encode())
        process.stdin.flush()

    def send_helper(self, value):
        self.send(self.helper, value)

    def send_peer(self, value):
        self.send(self.peer, value)

    def exact(self, stream, count, timeout=10):
        data = b''
        deadline = time.monotonic() + timeout
        while len(data) < count:
            assert select.select([stream], [], [], max(0, deadline - time.monotonic()))[0], 'fixture packet timeout'
            part = os.read(stream.fileno(), count - len(data))
            assert part, 'fixture unexpected EOF'
            data += part
        return data

    def receive(self, process, source):
        if source == 'helper':
            length = struct.unpack('>I', self.exact(process.stdout, 4))[0]
            assert 0 < length <= 65536
            event = json.loads(self.exact(process.stdout, length))
            count = event.get('bytes', 0)
            assert 0 <= count <= 3840 * 2160 * 4
            self.exact(process.stdout, count)
            if event.get('type') == 'frame':
                self.send_helper(dict(type='frame-ack', seq=event['seq']))
            if event.get('type') == 'certificate':
                self.send_helper(dict(type='certificate-decision', fingerprint=event['fingerprint'], accept=True))
        else:
            line = process.stdout.readline()
            assert line, 'fixture peer EOF'
            event = json.loads(line)
        self.events.append((source, event))
        return event

    def wait(self, predicate, source='peer', timeout=12, after=0):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            for origin, event in self.events[after:]:
                if origin == source and predicate(event):
                    return event
            processes = [(self.peer, 'peer'), (self.helper, 'helper')]
            streams = [process.stdout for process, _ in processes if process is not None]
            ready, _, _ = select.select(streams, [], [], max(0, deadline - time.monotonic()))
            for process, origin in processes:
                if process is not None and process.stdout in ready:
                    self.receive(process, origin)
        raise AssertionError('Timed out waiting for ' + source + ' event; types=' + ','.join(event.get('type', '?') for origin, event in self.events[-12:]))

    def collect(self, duration):
        deadline = time.monotonic() + duration
        while time.monotonic() < deadline:
            processes = [(self.peer, 'peer'), (self.helper, 'helper')]
            ready, _, _ = select.select([process.stdout for process, _ in processes], [], [], max(0, deadline - time.monotonic()))
            for process, origin in processes:
                if process.stdout in ready:
                    self.receive(process, origin)

    def diagnose(self):
        print('Fixture state events:', [(origin, event.get('type'), event.get('state'), event.get('code'), event.get('names')) for origin, event in self.events[-16:]])
        for index, log in enumerate(self.stderr):
            log.seek(0)
            text = log.read().decode(errors='replace').replace(self.password, '[redacted]')[-5000:]
            if text:
                print('Fixture log', index, text)

    def close(self):
        forced = []
        for process in [self.helper, self.peer]:
            if process is not None and process.poll() is None:
                if process == self.helper:
                    process.stdin.close()
                    try:
                        process.wait(timeout=5)
                    except subprocess.TimeoutExpired:
                        forced.append('helper' if process == self.helper else 'peer')
                        process.kill()
                        process.wait()
                else:
                    try:
                        process.wait(timeout=5)
                    except subprocess.TimeoutExpired:
                        forced.append('helper' if process == self.helper else 'peer')
                        process.kill()
                        process.wait()
        for log in self.stderr:
            log.close()
        assert not forced, 'EOF cleanup required forced termination: ' + ','.join(forced)


def exercise(directory):
    fixture = Loopback(directory)
    try:
        initial = next(event for source, event in fixture.events if source == 'peer' and event.get('type') == 'authenticated')
        assert (initial['width'], initial['height'], initial['desktopScale'], initial['deviceScale']) == (640, 480, 200, 180)
        for w, h, density, pixels, desktop_scale, device_scale in [
            (1021, 690, 1, (1020, 690), 100, 100),
            (1420, 862, 2, (2840, 1724), 200, 180),
            (2840, 1724, 1, (2840, 1724), 100, 100),
            (2560, 1440, 2, (3840, 2160), 150, 140),
        ]:
            fixture.send_helper(dict(type='bounds', visible=True, focused=True, rect=dict(width=w, height=h, scaleFactor=density)))
            fixture.wait(lambda event: event.get('type') == 'display-layout' and
                         (event['width'], event['height']) == pixels and
                         (event['desktopScale'], event['deviceScale']) == (desktop_scale, device_scale))
            fixture.send_peer(dict(type='apply-layout', width=pixels[0], height=pixels[1]))
            fixture.wait(lambda event: event.get('type') == 'frame' and
                         (event['width'], event['height']) == pixels, source='helper')
        text = '中文输入🙂'
        units = list(struct.unpack('<' + 'H' * (len(text.encode('utf-16-le')) // 2), text.encode('utf-16-le')))
        start = len(fixture.events)
        fixture.send_helper(dict(type='input', kind='text', text=text))
        fixture.wait(lambda event: event.get('type') == 'unicode' and event.get('unit') == units[-1] and event.get('flags', 0) & 0x8000, after=start)
        downs = [event['unit'] for origin, event in fixture.events[start:] if origin == 'peer' and event.get('type') == 'unicode' and not event.get('flags', 0) & 0x8000]
        assert downs == units, 'Unicode units or surrogate ordering changed'

        start = len(fixture.events)
        fixture.send_helper(dict(type='clipboard-set', generation=1, text='本地文本🙂'))
        fixture.wait(lambda event: event.get('type') == 'clipboard-published' and event.get('generation') == 1 and event.get('success') is True, source='helper', after=start)
        fixture.send_peer(dict(type='request-local'))
        fixture.wait(lambda event: event.get('type') == 'local-text' and event.get('text') == '本地文本🙂', after=start)

        start = len(fixture.events)
        fixture.send_peer(dict(type='offer-text', text='远端剪贴板🙂'))
        fixture.wait(lambda event: event.get('type') == 'clipboard-text' and event.get('text') == '远端剪贴板🙂', source='helper', after=start)

        local = directory / '本地文件.bin'
        data = bytes((n * 19 + 7) % 253 for n in range(6 * 1024 * 1024 + 123))
        local.write_bytes(data)
        start = len(fixture.events)
        fixture.send_helper(dict(type='clipboard-set', generation=2, files=[dict(path=str(local.resolve()), name=local.name)]))
        fixture.wait(lambda event: event.get('type') == 'clipboard-published' and event.get('generation') == 2 and event.get('success') is True, source='helper', after=start)
        fixture.send_peer(dict(type='request-local'))
        descriptor = fixture.wait(lambda event: event.get('type') == 'local-file-descriptor', after=start)
        assert descriptor['name'] == local.name and descriptor['size'] == len(data)
        received = fixture.wait(lambda event: event.get('type') == 'local-file-received', after=start)
        assert received['size'] == len(data) and received['sha256'] == hashlib.sha256(data).hexdigest()
        chunks = [event['count'] for origin, event in fixture.events[start:] if origin == 'peer' and event.get('type') == 'local-file-chunk']
        assert len(chunks) == 7 and max(chunks) == 1024 * 1024 and chunks[-1] == 123

        start = len(fixture.events)
        fixture.send_peer(dict(type='offer-file'))
        offered = fixture.wait(lambda event: event.get('type') == 'clipboard-files', source='helper', after=start)
        assert offered['generation'] > 0 and len(offered['files']) == 1
        assert offered['files'][0]['name'] == '远端文件.bin' and offered['files'][0]['size'] == 180013
        destination = directory / 'download'
        destination.mkdir(mode=0o700)
        fixture.send_helper(dict(type='clipboard-files-request', requestId='fixture-download', generation=offered['generation'], directory=str(destination.resolve())))
        ready = fixture.wait(lambda event: event.get('type') == 'clipboard-files-ready' and event.get('requestId') == 'fixture-download', source='helper', after=start)
        expected = bytes((n * 31 + 17) % 251 for n in range(180013))
        assert len(ready['paths']) == 1 and Path(ready['paths'][0]).parent == destination.resolve()
        assert Path(ready['paths'][0]).read_bytes() == expected
        requests = [event for origin, event in fixture.events[start:] if origin == 'peer' and event.get('type') == 'remote-file-request']
        assert len(requests) >= 3 and all(event['requested'] <= 65536 for event in requests)

        start = len(fixture.events)
        fixture.send_helper(dict(type='clipboard-files-request', requestId='fixture-no-overwrite', generation=offered['generation'], directory=str(destination.resolve())))
        fixture.wait(lambda event: event.get('type') == 'clipboard-error' and event.get('requestId') == 'fixture-no-overwrite', source='helper', after=start)
        assert Path(ready['paths'][0]).read_bytes() == expected, 'existing download file was overwritten'

        start = len(fixture.events)
        fixture.send_peer(dict(type='offer-text', text='clipboard-generation-changed'))
        fixture.wait(lambda event: event.get('type') == 'clipboard-text' and event.get('text') == 'clipboard-generation-changed', source='helper', after=start)
        stale = directory / 'stale-download'
        stale.mkdir(mode=0o700)
        fixture.send_helper(dict(type='clipboard-files-request', requestId='fixture-stale-generation', generation=offered['generation'], directory=str(stale.resolve())))
        fixture.wait(lambda event: event.get('type') == 'clipboard-error' and event.get('requestId') == 'fixture-stale-generation', source='helper', after=start)
        assert not list(stale.iterdir()), 'stale remote clipboard created local files'

        # Finder takes focus immediately after a remote Copy. Preserve only that
        # explicitly armed generation, then permit the main-authorized download.
        start = len(fixture.events)
        fixture.send_helper(dict(type='clipboard-copy-intent'))
        fixture.send_helper(dict(type='clipboard-enable', enabled=False))
        fixture.send_helper(dict(type='bounds', visible=False, focused=False))
        fixture.send_helper(dict(type='clipboard-cancel', requestId='hidden-copy-barrier'))
        fixture.wait(lambda event: event.get('type') == 'clipboard-error' and event.get('requestId') == 'hidden-copy-barrier' and event.get('code') == 'clipboard-cancelled', source='helper', after=start)
        fixture.send_peer(dict(type='offer-file'))
        hidden_offer = fixture.wait(lambda event: event.get('type') == 'clipboard-files', source='helper', after=start)
        hidden_destination = directory / 'finder-download'
        hidden_destination.mkdir(mode=0o700)
        fixture.send_helper(dict(type='clipboard-files-request', requestId='finder-download', generation=hidden_offer['generation'], directory=str(hidden_destination.resolve())))
        hidden_ready = fixture.wait(lambda event: event.get('type') == 'clipboard-files-ready' and event.get('requestId') == 'finder-download', source='helper', after=start)
        assert len(hidden_ready['paths']) == 1 and Path(hidden_ready['paths'][0]).read_bytes() == expected

        # No second copy-intent: a later remote clipboard update remains private.
        start = len(fixture.events)
        fixture.send_peer(dict(type='offer-text', text='disabled-unsolicited-text'))
        fixture.wait(lambda event: event.get('type') == 'remote-offer-acked' and event.get('success') is True, after=start)
        fixture.collect(.3)
        assert not any(origin == 'helper' and event.get('type') == 'clipboard-text' and event.get('text') == 'disabled-unsolicited-text' for origin, event in fixture.events[start:]), 'disabled session published unsolicited remote clipboard'

        # A fresh intent can reveal metadata while unfocused, but a subsequent
        # lock must reject even a valid-generation explicit download request.
        start = len(fixture.events)
        fixture.send_helper(dict(type='clipboard-copy-intent'))
        fixture.send_helper(dict(type='clipboard-cancel', requestId='locked-copy-barrier'))
        fixture.wait(lambda event: event.get('type') == 'clipboard-error' and event.get('requestId') == 'locked-copy-barrier', source='helper', after=start)
        fixture.send_peer(dict(type='offer-file'))
        locked_offer = fixture.wait(lambda event: event.get('type') == 'clipboard-files', source='helper', after=start)
        fixture.send_helper(dict(type='suspend', locked=True))
        fixture.send_helper(dict(type='clipboard-cancel', requestId='lock-barrier'))
        fixture.wait(lambda event: event.get('type') == 'clipboard-error' and event.get('requestId') == 'lock-barrier', source='helper', after=start)
        locked_destination = directory / 'locked-download'
        locked_destination.mkdir(mode=0o700)
        fixture.send_helper(dict(type='clipboard-files-request', requestId='locked-download', generation=locked_offer['generation'], directory=str(locked_destination.resolve())))
        fixture.wait(lambda event: event.get('type') == 'clipboard-error' and event.get('requestId') == 'locked-download', source='helper', after=start)
        assert not list(locked_destination.iterdir()), 'locked session created download files'
        print('PASS server-applied display sizes, real loopback NLA/Unicode, bidirectional CLIPRDR text/files (1MiB reads from client, 64KiB reads from server), no-overwrite, stale generation, Finder copy-intent, disabled privacy and lock rejection')
    except BaseException:
        fixture.diagnose()
        raise
    finally:
        fixture.close()


if __name__ == '__main__':
    compile_fixture()
    with tempfile.TemporaryDirectory(prefix='termdesk-rdp-clipboard-') as path:
        exercise(Path(path).resolve())
