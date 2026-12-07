#!/usr/bin/env python3
"""Real FreeRDP/NLA + synthetic bitmap loopback test, never a WAN/UI benchmark."""
from pathlib import Path
import argparse
import importlib.util
import json
import math
import os
import queue
import secrets
import subprocess
import sys
import tempfile
import threading
import time

HERE = Path(__file__).resolve().parent
sys.dont_write_bytecode = True
MAC = HERE.parent / 'native' / 'macos'
spec = importlib.util.spec_from_file_location('rdp_smoke', MAC / 'tests' / 'smoke.py')
smoke = importlib.util.module_from_spec(spec)
spec.loader.exec_module(smoke)
Helper, BASE, OPENSSL = smoke.Helper, smoke.BASE, smoke.OPENSSL


def compile_local_fixture():
    destination = HERE / '.cache' / 'fixture-server'
    destination.parent.mkdir(exist_ok=True)
    subprocess.run(['clang++', '-std=c++17', '-fobjc-arc', '-O1', '-framework', 'Foundation',
        '-I' + str(BASE / '.cache/prefix/include/freerdp3'),
        '-I' + str(BASE / '.cache/prefix/include/winpr3'), str(BASE / 'tests/fixture-server.mm'),
        '-L' + str(BASE / 'out/lib'), '-lfreerdp3.3', '-lwinpr3.3',
        '-Wl,-rpath,' + str(BASE / 'out/lib'), '-o', str(destination)], check=True)
    return destination


class Events:
    def __init__(self, stream=None, helper=None):
        self.events = queue.Queue(maxsize=4096)
        self.stopping = False
        self.error = None
        self.maximum_pending = 0
        self.pending_frames = set()
        self.lock = threading.Lock()

        def read():
            try:
                while not self.stopping:
                    if helper is not None:
                        header, payload = helper.read()
                        at = time.monotonic()
                        if header.get('type') == 'frame':
                            with self.lock:
                                self.pending_frames.add(header['seq'])
                                self.maximum_pending = max(self.maximum_pending, len(self.pending_frames))
                        self.events.put_nowait((at, header, payload))
                    else:
                        raw = stream.readline(65537)
                        if not raw:
                            break
                        if len(raw) > 65536:
                            raise AssertionError('event-line-exceeded-limit')
                        self.events.put_nowait((time.monotonic(), json.loads(raw), b''))
            except Exception as error:
                if not self.stopping:
                    self.error = type(error).__name__

        self.thread = threading.Thread(target=read, daemon=True)
        self.thread.start()

    def get(self, timeout=.01):
        try:
            return self.events.get(timeout=timeout)
        except queue.Empty:
            if self.error:
                raise AssertionError('event-reader-' + self.error)
            return None

    def acknowledge(self, seq):
        with self.lock:
            self.pending_frames.discard(seq)

    def stop(self):
        self.stopping = True


def send(process, value):
    process.stdin.write((json.dumps(value) + '\n').encode())
    process.stdin.flush()


def percentile(values, quantile):
    if not values:
        return None
    ordered = sorted(values)
    position = (len(ordered) - 1) * quantile
    low, high = math.floor(position), math.ceil(position)
    return round(ordered[low] + (ordered[high] - ordered[low]) * (position - low), 3)


def fixture_markers(header, payload, max_sequence):
    assert header.get('format') == 'rgba', 'unexpected-pixel-format'
    assert header['width'] == 320 and header['height'] == 240, 'unexpected-desktop-size'
    rect = header['rect']
    x, y, width, height = (rect[name] for name in ('x', 'y', 'width', 'height'))
    assert all(isinstance(value, int) for value in (x, y, width, height)), 'invalid-frame-rectangle'
    assert x >= 0 and y >= 0 and width > 0 and height > 0 and x + width <= 320 and y + height <= 240, 'frame-out-of-bounds'
    assert header['stride'] == width * 4, 'invalid-frame-stride'
    assert len(payload) == header['bytes'] == width * height * 4, 'incomplete-frame-data'
    observed = set()
    for offset in range(0, len(payload), 4):
        red, green, blue, alpha = payload[offset:offset + 4]
        if blue != 173 or alpha != 255:
            continue
        seq = red | green << 8
        if not 1 <= seq <= max_sequence:
            continue
        global_x = x + (offset // 4) % width
        global_y = y + (offset // 4) // width
        expected_x, expected_y = seq * 17 % 305, seq * 11 % 225
        if expected_x <= global_x < expected_x + 16 and expected_y <= global_y < expected_y + 16:
            observed.add(seq)
    return observed


def stop_process(process):
    if process is None:
        return
    if process.poll() is None:
        try:
            if process.stdin:
                process.stdin.close()
        except (BrokenPipeError, OSError):
            pass
        try:
            process.wait(timeout=4)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait(timeout=4)


def scenario(binary, name, rtt, jitter, mbps, duration, pause=False):
    helper = server = proxy = None
    helper_events = server_events = proxy_events = None
    handles = []
    start_time = time.monotonic()
    try:
        with tempfile.TemporaryDirectory(prefix='termdesk-rdp-weaknet-') as temporary:
            directory = Path(temporary)
            key, cert = directory / 'key.pem', directory / 'cert.pem'
            subprocess.run([str(OPENSSL), 'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
                '-keyout', str(key), '-out', str(cert), '-days', '1', '-subj', '/CN=localhost',
                '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'],
                check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            key.chmod(0o600)
            fingerprint = subprocess.check_output([str(OPENSSL), 'x509', '-in', str(cert), '-noout', '-fingerprint', '-sha256']).decode().split('=', 1)[1].strip().lower().replace(':', '')
            password = secrets.token_urlsafe(32)
            config = directory / 'fixture.json'
            config.write_text(json.dumps(dict(password=password, key=str(key), cert=str(cert), directory=str(directory), timeoutSeconds=90)))
            config.chmod(0o600)
            server_stderr, proxy_stderr = tempfile.TemporaryFile(), tempfile.TemporaryFile()
            handles.extend((server_stderr, proxy_stderr))
            server = subprocess.Popen([str(binary), str(config)], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=server_stderr, bufsize=0)
            server_events = Events(stream=server.stdout)
            listening = server_events.get(5)
            assert listening and listening[1]['type'] == 'listening', 'fixture-not-listening'
            proxy = subprocess.Popen(['node', str(HERE / 'weaknet.mjs'), '--target-host', '127.0.0.1',
                '--target-port', str(listening[1]['port']), '--transport', 'tcp', '--listen-port', '0',
                '--rtt-ms', str(rtt), '--jitter-ms', str(jitter), '--mbps', str(mbps), '--seed', '31'],
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=proxy_stderr, bufsize=0)
            proxy_events = Events(stream=proxy.stdout)
            bound = proxy_events.get(5)
            assert bound and bound[1]['type'] == 'listening', 'proxy-not-listening'
            helper = Helper()
            helper_events = Events(helper=helper)
            ready = helper_events.get(5)
            assert ready and ready[1]['type'] == 'ready', 'helper-not-ready'
            helper.send(dict(type='connect', host='127.0.0.1', port=bound[1]['port'], username='fixture',
                domain='fixture', password=password, width=320, height=240, network='tcp'))

            certificates = 0
            connected = False
            baseline_pixels = False
            frame_count = ack_count = 0
            last_frame_sequence = 0
            errors = []
            reception_times = []
            sequence_seen_at = {}
            complete_frames = 0
            planned_updates = round(duration * 20)

            def receive(event):
                nonlocal certificates, connected, baseline_pixels, frame_count, ack_count, last_frame_sequence, complete_frames
                at, message, payload = event
                if message['type'] == 'certificate':
                    certificates += 1
                    assert certificates == 1, 'duplicate-certificate-request'
                    assert message['fingerprint'].lower().replace(':', '') == fingerprint, 'fixture-certificate-mismatch'
                    helper.send(dict(type='certificate-decision', fingerprint=message['fingerprint'], accept=True))
                elif message['type'] == 'state':
                    if message['state'] == 'connected':
                        connected = True
                        helper.send(dict(type='bounds', visible=True, focused=True))
                    elif message['state'] in ('error', 'closed'):
                        errors.append(message.get('code', message['state']))
                elif message['type'] == 'frame':
                    assert connected, 'frame-before-authentication'
                    assert message['seq'] > last_frame_sequence, 'frame-sequence-regressed'
                    last_frame_sequence = message['seq']
                    markers = fixture_markers(message, payload, planned_updates)
                    complete_frames += 1
                    if bytes((33, 66, 99, 255)) in payload:
                        baseline_pixels = True
                    if markers:
                        reception_times.append(at)
                        for sequence in markers:
                            sequence_seen_at.setdefault(sequence, at)
                    frame_count += 1
                    helper_events.acknowledge(message['seq'])
                    helper.send(dict(type='frame-ack', seq=message['seq']))
                    ack_count += 1

            deadline = time.monotonic() + 40
            while not (connected and baseline_pixels):
                assert time.monotonic() < deadline, 'rdp-setup-timeout'
                assert not errors, 'rdp-error-during-setup'
                event = helper_events.get(.05)
                if event:
                    receive(event)
            setup_seconds = time.monotonic() - start_time
            sending_start = time.monotonic()
            next_sequence = 1
            parent_command_sent_at = {}
            paused = resumed = False
            pause_duration = .6
            while time.monotonic() - sending_start < duration or next_sequence <= planned_updates:
                now = time.monotonic()
                elapsed = now - sending_start
                if pause and not paused and elapsed >= 1:
                    proxy.stdin.write(b'pause\n'); proxy.stdin.flush(); paused = True
                if pause and paused and not resumed and elapsed >= 1 + pause_duration:
                    proxy.stdin.write(b'resume\n'); proxy.stdin.flush(); resumed = True
                if next_sequence <= planned_updates and elapsed >= (next_sequence - 1) / 20:
                    parent_command_sent_at[next_sequence] = time.monotonic()
                    send(server, dict(type='update', seq=next_sequence))
                    next_sequence += 1
                event = helper_events.get(.005)
                if event:
                    receive(event)
                assert not errors, 'rdp-disconnected-during-updates'
                assert time.monotonic() - sending_start < duration + 8, 'rdp-send-loop-timeout'

            assert not pause or paused and resumed, 'pause-control-not-run'
            drain_start = time.monotonic()
            deadline = drain_start + max(3, rtt / 1000 * 8)
            while planned_updates not in sequence_seen_at or time.monotonic() - drain_start < .5:
                assert time.monotonic() < deadline, 'latest-pixel-not-recovered'
                event = helper_events.get(.02)
                if event:
                    receive(event)
                assert not errors, 'rdp-disconnected-during-drain'
            final_sequence_recovery_seconds = max(0, sequence_seen_at[planned_updates] - parent_command_sent_at[planned_updates])
            # This is only a parent-process command-to-receive observation. It
            # includes peer stdin scheduling and isn't an optical input delay.
            status = None
            for _ in range(10):
                proxy.stdin.write(b'status\n'); proxy.stdin.flush()
                status_deadline = time.monotonic() + 1
                while time.monotonic() < status_deadline:
                    status_event = proxy_events.get(.05)
                    if status_event and status_event[1].get('command') == 'status':
                        status = status_event[1]
                        break
                if status and status.get('queuedBytes') == 0:
                    break
                event = helper_events.get(.05)
                if event:
                    receive(event)
            assert status and status.get('queuedBytes') == 0, 'proxy-queue-not-drained'
            helper_events.stop()
            helper.close()
            server.wait(timeout=5)
            server_events.stop()
            server_records = []
            while True:
                event = server_events.get(0)
                if not event:
                    break
                server_records.append(event[1])
            sent = [entry for entry in server_records if entry.get('type') == 'update-sent']
            assert len(sent) == planned_updates and all(entry.get('ok') for entry in sent), 'fixture-update-send-failed'
            assert frame_count == ack_count == complete_frames, 'incomplete-frame-or-ack'
            assert helper_events.maximum_pending <= 1, 'unbounded-helper-frame-inflight'
            proxy.stdin.write(b'quit\n'); proxy.stdin.flush()
            proxy.wait(timeout=5)
            closed = None
            until = time.monotonic() + 2
            while time.monotonic() < until:
                event = proxy_events.get(.05)
                if event and event[1].get('type') == 'closed':
                    closed = event[1]; break
            assert closed and all(closed.get(key) == 0 for key in ('tcpConnections', 'udpFlows', 'queues', 'queuedBytes', 'scheduledTimers')), 'proxy-cleanup-incomplete'
            gaps = [(right - left) * 1000 for left, right in zip(reception_times, reception_times[1:])]
            return {
                'name': name, 'passed': True, 'transport': 'TCP-only',
                'configured': {'rttMs': rtt, 'jitterMsPerDirection': jitter, 'mbpsPerFlowDirection': mbps, 'durationSeconds': duration, 'updatesPerSecond': 20, 'pauseSeconds': pause_duration if pause else 0},
                'setupSecondsIncludingCertificateDecision': round(setup_seconds, 3),
                'serverUpdatesSuccessfullySubmitted': len(sent),
                'uniqueUpdateMarkersObserved': len(sequence_seen_at),
                'coalescedOrNotIndividuallyObservedMarkers': planned_updates - len(sequence_seen_at),
                'completeHelperFramesReceived': frame_count, 'helperFrameAcksSent': ack_count,
                'maximumHelperFramesBeforeAck': helper_events.maximum_pending,
                'markerFrameReceiveIntervalMs': {'samples': len(gaps), 'p50': percentile(gaps, .5), 'p95': percentile(gaps, .95), 'max': round(max(gaps), 3) if gaps else None},
                'latestSequencePixelsRecovered': planned_updates in sequence_seen_at,
                'lastCommandToHelperReceiveObservationMs': round(final_sequence_recovery_seconds * 1000, 3),
                'inputToPhotonLatencyMs': None,
                'unexpectedDisconnects': len(errors), 'incompleteFrames': 0,
                'proxyPeakQueuedBytes': status['peakQueuedBytes'],
                'proxyQueueDrained': True, 'proxyCleanupComplete': True,
                'certificateDecisions': certificates,
                'limitations': ['320x240 desktop, only 16x16 uncompressed synthetic bitmap updates.', 'Helper ACK is sent by Python immediately after validation, not by a real UI renderer.', 'Receive intervals use only this Python process monotonic clock; peer sentNs is not subtracted.', 'Command-to-helper observation includes peer stdin scheduling and is not input-to-photon latency.', 'No UDP, packet-loss/retransmission, H264/video, Windows native control, or real WAN result.']
            }
    finally:
        for reader in (helper_events, server_events, proxy_events):
            if reader:
                reader.stop()
        if helper:
            if helper.p.poll() is None:
                try:
                    helper.close()
                except Exception:
                    helper.p.kill(); helper.p.wait(timeout=4)
            try:
                helper.stderr.close()
            except Exception:
                pass
        stop_process(server); stop_process(proxy)
        for handle in handles:
            handle.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--duration-seconds', type=float, default=4)
    parser.add_argument('--output', type=Path, default=HERE / 'rdp-loopback-weaknet-result.json')
    args = parser.parse_args()
    assert 3 <= args.duration_seconds <= 5, 'duration-must-be-3-to-5-seconds'
    binary = compile_local_fixture()
    result = {'schemaVersion': 1, 'scope': 'real-freerdp-protocol-synthetic-loopback-small-bitmaps', 'date': time.strftime('%Y-%m-%d'), 'backend': 'FreeRDP 3.33.1 macOS arm64 headless helper', 'inputToPhotonLatencyMs': None, 'windowsNativeKernelMeasured': False, 'realWanMeasured': False, 'scenarios': [], 'passed': False}
    profiles = [('baseline', 0, 0, 1000, False), ('rtt250-jitter20-5mbps', 250, 20, 5, False), ('rtt350-jitter30-2mbps', 350, 30, 2, False), ('pause-resume', 250, 20, 5, True)]
    try:
        for name, rtt, jitter, mbps, pause in profiles:
            entry = scenario(binary, name, rtt, jitter, mbps, args.duration_seconds, pause)
            result['scenarios'].append(entry)
            print(json.dumps({'type': 'scenario-complete', 'name': name, 'passed': entry['passed'], 'updates': entry['serverUpdatesSuccessfullySubmitted'], 'markersObserved': entry['uniqueUpdateMarkersObserved'], 'frames': entry['completeHelperFramesReceived'], 'receiveIntervalP95Ms': entry['markerFrameReceiveIntervalMs']['p95'], 'scope': result['scope']}, ensure_ascii=False), flush=True)
        result['passed'] = True
    except Exception as error:
        result['failure'] = {'type': type(error).__name__, 'message': str(error) if isinstance(error, AssertionError) else 'loopback-check-failed'}
        raise
    finally:
        args.output.write_text(json.dumps(result, ensure_ascii=False, indent=2) + '\n')


if __name__ == '__main__':
    main()
