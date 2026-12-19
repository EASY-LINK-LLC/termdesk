'use strict'
// Fixtures only: no Electron import, real clipboard access or network connection.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const path = require('node:path')
const { tmpdir } = require('node:os')
const { createClipboardController } = require('../clipboard.cjs')

async function fixture(t, platform = 'darwin', settings = {}) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'rdp-clipboard-check-')))
  const sent = [], events = [], writes = [], fileWrites = []
  let localText = 'fixture text', localFiles = [], allowed = true, reads = 0, changeCount = 1
  const session = { id: 'fixture-session' }, other = { id: 'other-session' }
  const controller = createClipboardController({
    platform, stagingRoot: path.join(root, 'staging'), pollIntervalMs: 0, ...settings,
    clipboard: { readText() { reads++; return localText }, writeText(value) { writes.push(value); localText = value; localFiles = []; changeCount++ } },
    filesNative: { readFiles: () => [...localFiles], readChangeCount: () => changeCount, writeFiles(paths) { fileWrites.push([...paths]); localFiles = [...paths]; localText = ''; changeCount++ } },
    send(owner, packet) {
      sent.push({ owner: owner.id, ...packet })
      if (packet.type === 'clipboard-cancel' && settings.autoCancelAck !== false) queueMicrotask(() => { void controller.observe(owner, { type: 'clipboard-error', requestId: packet.requestId, code: 'clipboard-cancelled' }) })
      return true
    },
    emit: event => events.push(event), isAllowed: owner => allowed && owner === session
  })
  t.after(async () => { await controller.dispose(); await fs.rm(root, { recursive: true, force: true }) })
  controller.activate(session)
  return { root, controller, session, other, sent, events, writes, fileWrites,
    setAllowed: value => { allowed = value }, setText: value => { localText = value; localFiles = []; changeCount++ }, setFiles: value => { localFiles = value; changeCount++ }, reads: () => reads }
}
async function packet(f, type, since = 0) {
  for (let index = 0; index < 200; index++) {
    const found = f.sent.slice(since).find(value => value.type === type)
    if (found) return found
    await new Promise(resolve => setTimeout(resolve, 2))
  }
  throw new Error('fixture packet did not arrive: ' + type)
}
async function metadata(f, generation = 1, files = [{ index: 0, name: 'fixture.txt', size: 7, directory: false }]) {
  await f.controller.observe(f.session, { type: 'clipboard-files', generation, files })
}
async function finishFile(f, request, data = 'fixture') {
  const filename = path.join(request.directory, 'fixture.txt')
  await fs.writeFile(filename, data)
  await f.controller.observe(f.session, { type: 'clipboard-files-ready', requestId: request.requestId, generation: request.generation, paths: [filename] })
  return filename
}
async function removed(filename) {
  for (let index = 0; index < 100; index++) {
    try { await fs.access(filename) } catch { return }
    await new Promise(resolve => setTimeout(resolve, 2))
  }
  throw new Error('fixture staging was not removed')
}

test('text synchronization is active-only, waits for publication and does not echo a remote update', async t => {
  const f = await fixture(t)
  f.setAllowed(false)
  await f.controller.poll()
  assert.equal(f.reads(), 0)
  assert.equal(f.sent.filter(value => value.type === 'clipboard-enable').at(-1).enabled, false)
  f.setAllowed(true)
  const polling = f.controller.poll(), publish = await packet(f, 'clipboard-set')
  assert.equal(publish.text, 'fixture text')
  assert.equal(publish.generation, 1)
  await f.controller.observe(f.session, { type: 'clipboard-published', generation: 1, success: true })
  await polling
  const count = f.sent.length
  await f.controller.poll()
  assert.equal(f.sent.length, count)
  await f.controller.observe(f.session, { type: 'clipboard-text', generation: 1, text: 'remote fixture' })
  assert.deepEqual(f.writes, ['remote fixture'])
  await f.controller.poll()
  assert.equal(f.sent.length, count)
  f.setAllowed(false)
  await f.controller.observe(f.session, { type: 'clipboard-text', generation: 2, text: 'background fixture' })
  assert.deepEqual(f.writes, ['remote fixture'])
  assert.equal(JSON.stringify(f.events).includes('remote fixture'), false)
})

test('returning to an RDP window diagnoses background sync without a transfer alert', async t => {
  const f = await fixture(t)
  f.setText('x'.repeat(4097))
  for (let n = 0; n < 3; n++) {
    f.controller.activate(null)
    f.controller.activate(f.session)
    await f.controller.poll()
  }
  assert.deepEqual(f.events.map(e => [e.type, e.code]), [['clipboard-diagnostic', 'clipboard-invalid-data']])
  await f.controller.observe(f.session, {type:'clipboard-error', code:'clipboard-read-failed'})
  assert.equal(f.events.at(-1).type, 'clipboard-diagnostic')
  await assert.rejects(f.controller.toRemote(f.session), /clipboard-invalid-data/)
  f.setText('ok')
  await f.controller.copyIntent(f.session)
  await f.controller.observe(f.session, {type:'clipboard-error', code:'clipboard-read-failed'})
  assert.equal(f.events.at(-1).type, 'clipboard-error')
  const next = f.controller.poll()
  const sent = await packet(f, 'clipboard-set')
  await f.controller.observe(f.session, {type:'clipboard-published', generation:sent.generation, success:true})
  await next
  assert.equal(sent.text,'ok')
})

test('a passive format error during a focus change leaves an explicit download intact', async t => {
  const f = await fixture(t)
  await metadata(f)
  const transfer = f.controller.materialize(f.session)
  const request = await packet(f, 'clipboard-files-request')
  f.controller.activate(null)
  f.controller.activate(f.session)
  for (const code of ['clipboard-read-failed', 'clipboard-invalid-text', 'clipboard-invalid-files']) {
    await f.controller.observe(f.session, { type: 'clipboard-error', code })
    assert.equal(f.events.at(-1).type, 'clipboard-diagnostic')
  }
  const filename = await finishFile(f, request)
  assert.deepEqual(await transfer, [filename])
})

test('oversized, NUL and unpaired-surrogate text is rejected without clipboard writes', async t => {
  const f = await fixture(t)
  for (const text of ['x'.repeat(4097), 'a\0b', '\ud800', '\udc00']) {
    await f.controller.observe(f.session, { type: 'clipboard-text', generation: 1, text })
    f.setText(text)
    await assert.rejects(f.controller.toRemote(f.session), /clipboard-invalid-data/)
  }
  assert.equal(f.writes.length, 0)
  assert.ok(f.events.every(event => !Object.hasOwn(event, 'text')))
  f.setText('😀\nfixture')
  const transfer = f.controller.toRemote(f.session), publish = await packet(f, 'clipboard-set')
  await f.controller.observe(f.session, { type: 'clipboard-published', generation: publish.generation, success: true })
  assert.equal((await transfer).kind, 'text')
})

test('local file offers use canonical paths and safe names, without deleting source data', async t => {
  const f = await fixture(t), directory = path.join(f.root, 'source')
  await fs.mkdir(directory); await fs.writeFile(path.join(directory, 'data.txt'), 'source fixture')
  const transfer = f.controller.toRemote(f.session, [directory]), offer = await packet(f, 'clipboard-set')
  assert.deepEqual(offer.files, [{ path: directory, name: 'source' }])
  assert.equal(Object.hasOwn(offer, 'text'), false)
  await f.controller.observe(f.session, { type: 'clipboard-published', generation: offer.generation, success: true })
  assert.equal((await transfer).kind, 'files')
  await f.controller.dispose()
  assert.equal(await fs.readFile(path.join(directory, 'data.txt'), 'utf8'), 'source fixture')
})

test('polling preserves a script offer across focus changes until the local clipboard changes', async t => {
  const f = await fixture(t), script = path.join(f.root, 'Setup-TermDeskGateway.ps1')
  await fs.writeFile(script, 'fixture')
  const transfer = f.controller.toRemote(f.session, [script])
  const offer = await packet(f, 'clipboard-set')
  const polling = f.controller.poll()
  await f.controller.observe(f.session, { type: 'clipboard-published', generation: offer.generation, success: true })
  await transfer
  await polling
  f.controller.activate(null)
  f.controller.activate(f.session)
  await f.controller.poll()
  assert.equal(f.sent.filter(p => p.type === 'clipboard-set').length, 1)
  f.setText('new local copy')
  const nextPoll = f.controller.poll()
  const next = await packet(f, 'clipboard-set', f.sent.length)
  assert.equal(next.text, 'new local copy')
  await f.controller.observe(f.session, { type: 'clipboard-published', generation: next.generation, success: true })
  await nextPoll
})

test('local drop validation rejects roots, traversal, symlinks, unsupported nodes and excessive size', async t => {
  const f = await fixture(t), directory = path.join(f.root, 'source'), file = path.join(f.root, 'source.txt')
  await fs.mkdir(directory); await fs.writeFile(file, 'source')
  const link = path.join(f.root, 'link.txt'); await fs.symlink(file, link)
  await assert.rejects(f.controller.toRemote(f.session, [path.parse(f.root).root]), /clipboard-invalid-files/)
  await assert.rejects(f.controller.toRemote(f.session, [path.join(f.root, 'source') + '/../source.txt']), /clipboard-invalid-files/)
  await assert.rejects(f.controller.toRemote(f.session, [link]), /clipboard-invalid-files/)
  await fs.symlink(file, path.join(directory, 'nested.txt'))
  await assert.rejects(f.controller.toRemote(f.session, [directory]), /clipboard-invalid-files/)
  const huge = path.join(f.root, 'huge.bin'); await fs.writeFile(huge, '')
  await fs.truncate(huge, 8 * 1024 * 1024 * 1024 + 1)
  await assert.rejects(f.controller.toRemote(f.session, [huge]), /clipboard-too-large/)
  assert.equal(f.sent.some(value => value.type === 'clipboard-set'), false)
})

test('remote file metadata is bounded, sanitized and does not start a download', async t => {
  const f = await fixture(t)
  await metadata(f)
  assert.equal(f.sent.some(value => value.type === 'clipboard-files-request'), false)
  await assert.rejects(fs.access(path.join(f.root, 'staging')))
  assert.deepEqual(f.events[0], { id: f.session.id, type: 'clipboard-files', generation: 1, files: [{ index: 0, name: 'fixture.txt', size: 7, directory: false }] })
  for (const name of ['../escape', 'folder/file', 'folder\\file', 'CON', 'name.']) await metadata(f, 2, [{ index: 0, name, size: 1, directory: false }])
  assert.equal(f.events.filter(value => value.type === 'clipboard-files').length, 1)
})

test('a user-authorized drag materializes once and may finish after Finder takes focus', async t => {
  const f = await fixture(t)
  await metadata(f)
  const first = f.controller.materialize(f.session), second = f.controller.prepareFiles(f.session)
  const request = await packet(f, 'clipboard-files-request')
  f.setAllowed(false)
  const filename = await finishFile(f, request)
  assert.deepEqual(await first, [filename]); assert.deepEqual(await second, [filename])
  assert.equal(f.sent.filter(value => value.type === 'clipboard-files-request').length, 1)
  assert.deepEqual(await f.controller.localFiles(f.session), [filename])
  assert.equal(f.fileWrites.length, 0)
  assert.equal(JSON.stringify(f.events).includes(f.root), false)
})

test('toLocal publishes validated file paths only while the owning session is still active', async t => {
  const f = await fixture(t)
  await metadata(f)
  const transfer = f.controller.toLocal(f.session), request = await packet(f, 'clipboard-files-request')
  f.setAllowed(false)
  const rejected = assert.rejects(transfer, /clipboard-inactive/)
  const filename = await finishFile(f, request)
  await rejected
  assert.equal(f.fileWrites.length, 0)
  f.setAllowed(true)
  assert.deepEqual(await f.controller.toLocal(f.session), { kind: 'files', count: 1 })
  assert.deepEqual(f.fileWrites, [[filename]])
  const before = f.sent.length
  await f.controller.poll()
  assert.equal(f.sent.length, before)
})

test('downloads reject external or symlink paths and never delete an outside fixture', async t => {
  const f = await fixture(t), external = path.join(f.root, 'outside.txt')
  await fs.writeFile(external, 'outside fixture')
  await metadata(f)
  let transfer = f.controller.materialize(f.session), request = await packet(f, 'clipboard-files-request')
  let rejected = assert.rejects(transfer, /clipboard-invalid-files/)
  await f.controller.observe(f.session, { type: 'clipboard-files-ready', requestId: request.requestId, generation: 1, paths: [external] })
  await rejected
  const since = f.sent.length
  transfer = f.controller.materialize(f.session); request = await packet(f, 'clipboard-files-request', since)
  const link = path.join(request.directory, 'fixture.txt'); await fs.symlink(external, link)
  rejected = assert.rejects(transfer, /clipboard-invalid-files/)
  await f.controller.observe(f.session, { type: 'clipboard-files-ready', requestId: request.requestId, generation: 1, paths: [link] })
  await rejected
  assert.equal(await fs.readFile(external, 'utf8'), 'outside fixture')
  assert.equal(f.fileWrites.length, 0)
})

test('generation changes and session disposal cancel pending downloads; late data cannot publish', async t => {
  const f = await fixture(t)
  await metadata(f)
  let transfer = f.controller.materialize(f.session), request = await packet(f, 'clipboard-files-request')
  let rejected = assert.rejects(transfer, /clipboard-generation-changed/)
  await metadata(f, 2)
  await rejected
  await f.controller.observe(f.session, { type: 'clipboard-files-ready', requestId: request.requestId, generation: 1, paths: [] })
  const since = f.sent.length
  transfer = f.controller.materialize(f.session); request = await packet(f, 'clipboard-files-request', since)
  rejected = assert.rejects(transfer, /clipboard-cancelled/)
  f.controller.disposeSession(f.session)
  await rejected
  await f.controller.observe(f.session, { type: 'clipboard-files-ready', requestId: request.requestId, generation: 2, paths: [] })
  assert.equal(f.fileWrites.length, 0)
  await assert.rejects(f.controller.localFiles(f.session), /clipboard-cancelled/)
})

test('Windows leaves clipboard formats and ordinary paste entirely to ActiveX', async t => {
  const f = await fixture(t, 'win32')
  await f.controller.poll()
  await f.controller.observe(f.session,{type:'clipboard-intent',direction:'to-remote'})
  await assert.rejects(f.controller.toRemote(f.session), /clipboard-unsupported/)
  await assert.rejects(f.controller.toLocal(f.session), /clipboard-unsupported/)
  assert.equal(f.reads(), 0)
  assert.equal(f.sent.some(p=>p.type!=='clipboard-enable'),false)
})

test('Windows cannot resume an old file paste after an intervening user switch', async t => {
  const f = await fixture(t, 'win32')
  const paste = f.controller.pasteFiles(f.session)
  const pending = await packet(f, 'key')
  const rejected = assert.rejects(paste,/clipboard-cancelled/)
  f.controller.activate(null)
  f.controller.activate(f.session)
  await f.controller.observe(f.session,{type:'clipboard-paste',request:pending.request,success:true})
  await rejected
  assert.equal(f.sent.filter(p=>p.type==='key').length,1)
})

test('Windows explicit file import and materialization use correlated, path-contained requests', async t => {
  const f = await fixture(t, 'win32'), source = path.join(f.root, 'source.txt')
  await fs.writeFile(source, 'source fixture')
  const imported = f.controller.toRemote(f.session, [source]), offer = await packet(f, 'clipboard-set-files')
  assert.deepEqual(offer.paths, [source])
  await f.controller.observe(f.session, { type: 'clipboard-set-files', request: offer.request, success: true })
  assert.equal((await imported).kind, 'files')
  await metadata(f)
  const materializing = f.controller.materialize(f.session), request = await packet(f, 'clipboard-files-list')
  const downloaded = path.join(request.directory, 'exported.txt'); await fs.writeFile(downloaded, 'downloaded fixture')
  await f.controller.observe(f.session, { type: 'clipboard-files-list', request: request.request, success: true, paths: [downloaded] })
  assert.deepEqual(await materializing, [downloaded])
  assert.equal(JSON.stringify(f.events).includes(f.root), false)
})

test('a replaced staging directory cannot turn cached download paths into a different filesystem tree', async t => {
  const f = await fixture(t), outside = path.join(f.root, 'outside')
  await fs.mkdir(outside); await fs.writeFile(path.join(outside, 'fixture.txt'), 'outside')
  await metadata(f)
  const materializing = f.controller.materialize(f.session), request = await packet(f, 'clipboard-files-request')
  await finishFile(f, request); await materializing
  await fs.rm(request.directory, { recursive: true }); await fs.symlink(outside, request.directory)
  await assert.rejects(f.controller.localFiles(f.session), /clipboard-invalid-files/)
  await assert.rejects(f.controller.materialize(f.session), /clipboard-invalid-files/)
  assert.equal(await fs.readFile(path.join(outside, 'fixture.txt'), 'utf8'), 'outside')
})

test('lock cancels in-flight work without retiring the session and resume can retry', async t => {
  const f = await fixture(t)
  await metadata(f)
  const transfer = f.controller.materialize(f.session), request = await packet(f, 'clipboard-files-request')
  const rejected = assert.rejects(transfer, /clipboard-cancelled/)
  f.setAllowed(false); f.controller.cancelPending(f.session)
  assert.equal(f.sent.filter(value => value.type === 'clipboard-enable').at(-1).enabled, false)
  assert.ok(f.sent.some(value => value.type === 'clipboard-cancel' && value.requestId === request.requestId))
  await rejected
  await removed(request.directory)
  await f.controller.observe(f.session, { type: 'clipboard-files-ready', requestId: request.requestId, generation: 1, paths: [] })
  const before = f.sent.length
  await f.controller.poll(); assert.equal(f.sent.length, before)
  f.setAllowed(true); f.controller.activate(f.session)
  assert.equal(f.sent.at(-1).enabled, true)
  const retry = f.controller.materialize(f.session), next = await packet(f, 'clipboard-files-request', f.sent.length - 1)
  assert.notEqual(next.requestId, request.requestId)
  const filename = await finishFile(f, next)
  assert.deepEqual(await retry, [filename])
})

test('text replacing a remote file offer clears the UI manifest and uncorrelated native errors fail promptly', async t => {
  const f = await fixture(t)
  await metadata(f)
  await f.controller.observe(f.session, { type: 'clipboard-text', generation: 2, text: 'text fixture' })
  assert.deepEqual(f.events.filter(event => event.type === 'clipboard-files').at(-1), { id: f.session.id, type: 'clipboard-files', generation: 2, files: [] })
  const publishing = f.controller.toRemote(f.session)
  await packet(f, 'clipboard-set')
  const rejected = assert.rejects(publishing, /clipboard-transfer-failed/)
  await f.controller.observe(f.session, { type: 'clipboard-error', code: 'native-raw-private-path' })
  await rejected
  assert.equal(JSON.stringify(f.events).includes('native-raw-private-path'), false)
})

test('one remote copy intent authorizes only a newer file generation and can finish after switching to Finder', async t => {
  const f = await fixture(t)
  await metadata(f, 1)
  assert.deepEqual(await f.controller.copyIntent(f.session), { armed: true })
  assert.ok(f.sent.some(value => value.type === 'clipboard-copy-intent'))
  assert.equal(f.reads(), 0, 'a native change counter does not read old clipboard contents')
  await metadata(f, 1)
  assert.equal(f.sent.some(value => value.type === 'clipboard-files-request'), false)
  await f.controller.poll()
  assert.equal(f.reads(), 0, 'pending remote copy prevents polling old local text back to the server')
  f.setAllowed(false); f.controller.activate(null)
  const observing = f.controller.observe(f.session, { type: 'clipboard-files', generation: 2, files: [{ index: 0, name: 'fixture.txt', size: 7, directory: false }] })
  const request = await packet(f, 'clipboard-files-request')
  const filename = await finishFile(f, request)
  await observing
  assert.deepEqual(f.fileWrites, [[filename]])
  assert.deepEqual(f.events.filter(value => value.type === 'clipboard-status').map(value => value.state), ['busy', 'ready'])
  await metadata(f, 3)
  assert.equal(f.sent.filter(value => value.type === 'clipboard-files-request').length, 1)
})

test('a user copy elsewhere prevents a late remote file download from overwriting the local clipboard', async t => {
  const f = await fixture(t)
  await f.controller.copyIntent(f.session)
  const observing = f.controller.observe(f.session, { type: 'clipboard-files', generation: 1, files: [{ index: 0, name: 'fixture.txt', size: 7, directory: false }] })
  const request = await packet(f, 'clipboard-files-request')
  f.setAllowed(false); f.controller.activate(null); f.setText('newer local user copy')
  await finishFile(f, request); await observing
  assert.equal(f.fileWrites.length, 0)
  assert.equal(f.events.filter(value => value.type === 'clipboard-status').at(-1).code, 'clipboard-local-changed')
  assert.equal(JSON.stringify(f.events).includes('newer local user copy'), false)
})

test('a fresh remote text generation consumes copy intent and writes only if the OS clipboard is unchanged', async t => {
  const f = await fixture(t)
  await metadata(f, 1)
  await f.controller.copyIntent(f.session)
  f.setAllowed(false); f.controller.activate(null)
  await f.controller.observe(f.session, { type: 'clipboard-text', generation: 2, text: 'copied remote fixture' })
  assert.deepEqual(f.writes, ['copied remote fixture'])
  assert.deepEqual(f.events.filter(value => value.type === 'clipboard-files').at(-1).files, [])
  await metadata(f, 3)
  assert.equal(f.sent.some(value => value.type === 'clipboard-files-request'), false)
  f.setAllowed(true); f.controller.activate(f.session)
  await f.controller.copyIntent(f.session)
  f.setText('replacement local copy')
  await f.controller.observe(f.session, { type: 'clipboard-text', generation: 4, text: 'stale remote fixture' })
  assert.deepEqual(f.writes, ['copied remote fixture'])
})

test('lock clears copy intent without poisoning the resumed session', async t => {
  const f = await fixture(t)
  await f.controller.copyIntent(f.session)
  f.setAllowed(false); f.controller.cancelPending(f.session)
  f.setAllowed(true); f.controller.activate(f.session)
  await metadata(f, 1)
  assert.equal(f.sent.some(value => value.type === 'clipboard-files-request'), false)
  assert.equal(f.fileWrites.length, 0)
  await f.controller.copyIntent(f.session)
  const observing = f.controller.observe(f.session, { type: 'clipboard-files', generation: 2, files: [{ index: 0, name: 'fixture.txt', size: 7, directory: false }] })
  const request = await packet(f, 'clipboard-files-request'); await finishFile(f, request); await observing
  assert.equal(f.fileWrites.length, 1)
})

test('expired copy intent and Windows native copying do not trigger automatic file downloads', async t => {
  const f = await fixture(t, 'darwin', { copyIntentTimeoutMs: 15 })
  await f.controller.copyIntent(f.session)
  await new Promise(resolve => setTimeout(resolve, 25))
  await metadata(f)
  assert.equal(f.sent.some(value => value.type === 'clipboard-files-request'), false)
  const windows = await fixture(t, 'win32')
  assert.deepEqual(await windows.controller.copyIntent(windows.session), { armed: false })
  await metadata(windows)
  assert.equal(windows.sent.some(value => value.type === 'clipboard-files-list'), false)
})

test('cancellation rejects the UI immediately but waits for the matching native stop ACK before removing staging', async t => {
  const f = await fixture(t, 'darwin', { autoCancelAck: false })
  await metadata(f)
  const transfer = f.controller.materialize(f.session), request = await packet(f, 'clipboard-files-request')
  const rejected = assert.rejects(transfer, /clipboard-cancelled/)
  f.controller.cancelPending(f.session)
  await rejected
  await fs.access(request.directory)
  assert.ok(f.sent.some(value => value.type === 'clipboard-cancel' && value.requestId === request.requestId))
  const before = f.events.length
  await f.controller.observe(f.session, { type: 'clipboard-error', requestId: request.requestId, code: 'clipboard-cancelled' })
  await removed(request.directory)
  assert.equal(f.events.length, before, 'a cancelled worker ACK must not become a fresh global error')
})

test('missing cancellation ACK retains staging until helper-exit/controller disposal, including retired sessions', async t => {
  const f = await fixture(t, 'darwin', { autoCancelAck: false, cancelAckTimeoutMs: 15 })
  await metadata(f)
  const transfer = f.controller.materialize(f.session), request = await packet(f, 'clipboard-files-request')
  const rejected = assert.rejects(transfer, /clipboard-cancelled/)
  f.controller.disposeSession(f.session)
  await rejected
  await new Promise(resolve => setTimeout(resolve, 30))
  await fs.access(request.directory)
  const before = f.events.length
  await f.controller.observe(f.session, { type: 'clipboard-error', requestId: request.requestId, code: 'clipboard-cancelled' })
  assert.equal(f.events.length, before)
  await fs.access(request.directory)
  await f.controller.dispose()
  await assert.rejects(fs.access(request.directory))
})
