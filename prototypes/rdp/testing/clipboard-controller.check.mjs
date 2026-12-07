#!/usr/bin/env node
// Real loopback RDP/CLIPRDR and production controller; OS clipboard stays in memory.
// Requires the existing Mac helper and clipboard-smoke.py's compiled test peer.
import assert from 'node:assert/strict'
import { spawn, execFile } from 'node:child_process'
import { X509Certificate, randomBytes } from 'node:crypto'
import { createRequire } from 'node:module'
import { access, chmod, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'

const require = createRequire(import.meta.url)
const { createClipboardController } = require('../clipboard.cjs')
const { EnvelopeDecoder } = require('../protocol.cjs')
const execFileAsync = promisify(execFile)
const project = fileURLToPath(new URL('../../../', import.meta.url))
const native = join(project, 'prototypes/rdp/native/macos')
const helperFile = join(native, 'out/termdesk-freerdp')
const peerFile = join(native, '.cache/clipboard-fixture')
const openssl = join(process.env.TERMDESK_RDP_OPENSSL_DIR || '/opt/homebrew/opt/openssl@3', 'bin/openssl')
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
const expectedFile = Buffer.from(Array.from({ length: 180013 }, (_, index) => (index * 31 + 17) % 251))
const events = [], observing = new Set(), exits = new Map(), fileWrites = []
const session = { id: 'controller-native-fixture', focused: true, visible: true }
let helper, peer, controller, directory, peerLines, fatal, closing = false
let allowed = true, localText = 'fixture initial clipboard', localFiles = [], changeCount = 1, changeDuringDownload = false

function record(source, event) { events.push({ source, event }) }
function send(process, packet) {
  assert.ok(process && !process.stdin.destroyed, 'fixture process stdin is closed')
  process.stdin.write(JSON.stringify(packet) + '\n')
}
function fakeUserCopy(text) { localText = text; localFiles = []; changeCount++; record('fake-os', { type: 'user-copy' }) }
function sendHelper(packet) { send(helper, packet) }
function bounds(visible, focused) { session.visible = visible; session.focused = focused; sendHelper({ type: 'bounds', visible, focused }) }
function capture(value) { allowed = value; controller.activate(value ? session : null) }
async function wait(source, predicate, after = 0, timeout = 10000) {
  const expires = Date.now() + timeout
  while (Date.now() < expires) {
    if (fatal) throw fatal
    const found = events.slice(after).find(item => item.source === source && predicate(item.event))
    if (found) return found.event
    await delay(5)
  }
  throw new Error(`Timed out waiting for ${source}; recent event types: ${events.slice(-16).map(item => item.source + ':' + item.event.type).join(',')}`)
}
function start(file, args = []) {
  const process = spawn(file, args, { stdio: ['pipe', 'pipe', 'pipe'], env: { ...globalThis.process.env, WLOG_LEVEL: 'ERROR' } })
  process.stderr.on('data', () => {}) // Never forward native diagnostics or fixture NLA material.
  process.stdin.on('error', () => {})
  process.on('error', () => { fatal ||= new Error('fixture process could not start') })
  exits.set(process, new Promise(resolve => process.once('close', code => { if (!closing && code) fatal ||= new Error('fixture process exited unexpectedly'); resolve(code) })))
  return process
}
async function barrier(name) {
  const after = events.length
  sendHelper({ type: 'clipboard-cancel', requestId: name })
  await wait('helper', event => event.type === 'clipboard-error' && event.requestId === name && event.code === 'clipboard-cancelled', after)
}
function keys(code) {
  for (const [scanCode, down] of [[0x1d, true], [code, true], [code, false], [0x1d, false]]) sendHelper({ type: 'input', kind: 'key', scanCode, down, extended: false })
}

async function connect() {
  assert.equal(process.platform, 'darwin', 'This integration check requires the macOS helper.')
  await Promise.all([access(helperFile), access(peerFile), access(openssl)])
  directory = await realpath(await mkdtemp(join(tmpdir(), 'termdesk-rdp-controller-')))
  await chmod(directory, 0o700)
  const key = join(directory, 'key.pem'), cert = join(directory, 'cert.pem'), config = join(directory, 'fixture.json')
  const password = randomBytes(32).toString('base64url')
  await execFileAsync(openssl, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'], { maxBuffer: 8192 })
  await chmod(key, 0o600)
  const fingerprint = new X509Certificate(await readFile(cert)).fingerprint256.replaceAll(':', '').toLowerCase()
  await writeFile(config, JSON.stringify({ password, key, cert, directory }), { mode: 0o600 })
  peer = start(peerFile, [config])
  peerLines = createInterface({ input: peer.stdout })
  peerLines.on('line', line => { try { record('peer', JSON.parse(line)) } catch { fatal ||= new Error('invalid fixture peer event') } })
  const { port } = await wait('peer', event => event.type === 'listening')
  helper = start(helperFile)
  controller = createClipboardController({
    platform: 'darwin', stagingRoot: join(directory, 'staging'), pollIntervalMs: 0, requestTimeoutMs: 8000,
    clipboard: {
      readText: () => localText,
      writeText(text) { localText = text; localFiles = []; changeCount++; record('fake-os', { type: 'write-text' }) }
    },
    filesNative: {
      readFiles: () => [...localFiles], readChangeCount: () => changeCount,
      writeFiles(paths) { localFiles = [...paths]; localText = ''; changeCount++; fileWrites.push([...paths]); record('fake-os', { type: 'write-files', count: paths.length }) }
    },
    isAllowed: owner => owner === session && allowed,
    send(owner, packet) {
      assert.equal(owner, session)
      record('controller-send', packet)
      if (packet.type === 'clipboard-files-request' && changeDuringDownload) { changeDuringDownload = false; fakeUserCopy('fixture copy from another local app') }
      sendHelper(packet)
      return true
    },
    emit: event => record('controller', event)
  })
  const decoder = new EnvelopeDecoder(event => {
    if (event.type === 'frame') { record('helper', { type: 'frame', seq: event.seq }); sendHelper({ type: 'frame-ack', seq: event.seq }); return }
    record('helper', event)
    if (event.type === 'certificate') {
      const actual = String(event.fingerprint).replaceAll(':', '').toLowerCase()
      sendHelper({ type: 'certificate-decision', fingerprint: event.fingerprint, accept: actual === fingerprint })
      return
    }
    if (event.type.startsWith('clipboard-')) {
      const task = controller.observe(session, event).catch(() => { fatal ||= new Error('controller observation failed') })
      observing.add(task); void task.finally(() => observing.delete(task))
    }
  })
  helper.stdout.on('data', data => { try { decoder.write(data) } catch { fatal ||= new Error('invalid helper envelope') } })
  await wait('helper', event => event.type === 'ready')
  sendHelper({ type: 'connect', host: '127.0.0.1', port, username: 'fixture', domain: 'fixture', password, width: 320, height: 240, network: 'tcp' })
  await wait('helper', event => event.type === 'state' && event.state === 'connected')
  bounds(true, true); capture(true)
  await wait('peer', event => event.type === 'clipboard-started' && event.code === 0)
  await barrier('initial-controller-barrier')
}

async function copyThenLoseFocus(changeLocal) {
  bounds(true, true); capture(true)
  await barrier(changeLocal ? 'second-capture' : 'first-capture')
  const after = events.length, beforeWrites = fileWrites.length
  const previousGeneration = Math.max(0, ...events.filter(item => item.source === 'helper' && item.event.type === 'clipboard-files').map(item => item.event.generation))
  assert.deepEqual(await controller.copyIntent(session), { armed: true })
  changeDuringDownload = changeLocal
  keys(0x2e)
  await wait('peer', event => event.type === 'keyboard' && event.code === 0x2e && !(event.flags & 0x8000), after)
  send(peer, { type: 'offer-file' })
  capture(false); bounds(false, false)
  const offered = await wait('helper', event => event.type === 'clipboard-files' && event.generation > previousGeneration && event.files?.length === 1, after)
  const finished = await wait('controller', event => event.type === 'clipboard-status' && event.generation === offered.generation && event.state === (changeLocal ? 'error' : 'ready'), after)
  const ready = await wait('helper', event => event.type === 'clipboard-files-ready' && event.generation === offered.generation, after)
  assert.equal(session.focused, false)
  assert.equal(allowed, false)
  assert.equal(ready.paths.length, 1)
  assert.deepEqual(await readFile(ready.paths[0]), expectedFile)
  if (changeLocal) {
    assert.equal(finished.code, 'clipboard-local-changed')
    assert.equal(fileWrites.length, beforeWrites)
    assert.equal(localText, 'fixture copy from another local app')
    assert.deepEqual(localFiles, [])
  } else {
    assert.equal(fileWrites.length, beforeWrites + 1)
    assert.deepEqual(localFiles, ready.paths)
  }
  process.stdout.write(`Passed controller → real Ctrl+C/CLIPRDR → focus loss → ${changeLocal ? 'preserved newer fake local clipboard' : 'materialized file in fake local clipboard'}.\n`)
}

async function toolbarPasteUnfocused() {
  fakeUserCopy('toolbar fixture 中文🙂')
  bounds(true, false); capture(true) // Explicit toolbar authorization, not keyboard capture.
  await barrier('explicit-toolbar-barrier')
  const after = events.length
  const result = await controller.toRemote(session)
  assert.equal(result.kind, 'text')
  const published = await wait('helper', event => event.type === 'clipboard-published' && event.generation === result.generation && event.success === true, after)
  sendHelper({ type: 'key', action: 'paste' })
  const pasted = await wait('peer', event => event.type === 'keyboard' && event.code === 0x2f && !(event.flags & 0x8000), after)
  assert.equal(session.focused, false)
  assert.ok(events.findIndex(item => item.event === published) < events.findIndex(item => item.event === pasted), 'paste reached peer before publication ACK')
  send(peer, { type: 'request-local' })
  const text = await wait('peer', event => event.type === 'local-text', after)
  assert.equal(text.text, 'toolbar fixture 中文🙂')
  process.stdout.write('Passed unfocused explicit toolbar → real publication ACK → atomic Ctrl+V and peer text read.\n')
}

async function close() {
  closing = true
  const forced = []
  for (const [child, name] of [[helper, 'helper'], [peer, 'peer']]) if (child) {
    child.stdin.end()
    const exited = await Promise.race([exits.get(child).then(() => true), delay(5000).then(() => false)])
    if (!exited) { forced.push(name); child.kill('SIGKILL'); await exits.get(child) }
  }
  peerLines?.close()
  await Promise.allSettled([...observing])
  await controller?.dispose() // Only after helpers have stopped touching staging.
  if (directory) await rm(directory, { recursive: true, force: true })
  assert.deepEqual(forced, [], 'fixture cleanup required forced process termination')
}

try {
  await connect()
  await copyThenLoseFocus(false)
  await copyThenLoseFocus(true)
  await toolbarPasteUnfocused()
  assert.equal(fatal, undefined)
} finally { await close() }
