'use strict'
// Isolated model checks; reuse the existing TypeScript compiler without a build.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const { runInNewContext } = require('node:vm')
const ts = require('typescript')

const modelFile = join(__dirname, '../renderer/model.ts')
const compiled = ts.transpileModule(readFileSync(modelFile, 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  fileName: modelFile
}).outputText
const modelExports = {}
runInNewContext(compiled, { exports: modelExports, crypto: require('node:crypto').webcrypto }, { filename: modelFile })
const { createPrototypeModel } = modelExports
const request = Object.freeze({ host: 'fixture.invalid', port: 3389, username: 'fixture', domain: '', password: '', width: 1024, height: 768, network: 'auto' })

function fixture(options = {}) {
  let session = 0, key = 0, listener
  const retired = new Set()
  const calls = { activate: [], bounds: [], close: [], connect: [], clipboard: [], dropFiles: [], drag: [] }
  const api = {
    info: async () => ({ platform: 'win32', backend: 'fixture', rendering: 'native', available: true }),
    connect: async request => { calls.connect.push({...request}); return { id: `session-${++session}` } },
    activate: async id => { calls.activate.push(id); if (id && retired.has(id)) throw new Error('unknown-session') },
    bounds: async request => { calls.bounds.push(request); if (retired.has(request.id)) throw new Error('unknown-session') },
    close: async id => { calls.close.push(id) },
    command: async () => {},
    suspend: async () => {},
    onEvent: callback => { listener = callback; return () => { listener = undefined } },
    present: async () => {},
    input: async () => {},
    releaseInput: async () => {},
    clipboard: async request => { calls.clipboard.push(request) },
    dropFiles: async (id, files) => { calls.dropFiles.push({ id, files }) },
    startFileDrag: id => { calls.drag.push(id) }
  }
  const model = createPrototypeModel(api, { key: () => `tab-${++key}`, ...options })
  const connect = async (input = request) => {
    await model.loadInfo()
    await model.connect(input)
  }
  const emit = event => {
    if (event.type === 'state' && ['closed', 'error', 'certificate-required'].includes(event.state)) retired.add(event.id)
    listener?.(event)
  }
  return { model, calls, connect, emit, api }
}
const settled = () => new Promise(resolve => setImmediate(resolve))

test('opens the toolbar on connection and preserves a manual collapse per tab', async () => {
  const { model, connect, emit } = fixture()
  await connect()
  const first = model.state.tabs[0]
  assert.equal(first.toolbarVisible, false)
  emit({ id: first.id, type: 'state', state: 'connected' })
  assert.equal(first.toolbarVisible, true)
  model.toggleToolbar()
  emit({ id: first.id, type: 'state', state: 'connected' })
  await connect()
  const second = model.state.tabs[1]
  emit({ id: second.id, type: 'state', state: 'connected' })
  model.selectTab(first.key)
  assert.equal(first.toolbarVisible, false)
  assert.equal(second.toolbarVisible, true)
  model.dispose()
})

test('cancel keeps the initial connection form visible when no tab exists', () => {
  const { model, calls } = fixture()
  model.closeForm()
  assert.equal(model.state.formOpen, true)
  assert.equal(model.state.tabs.length, 0)
  assert.equal(model.state.activeKey, '')
  assert.equal(calls.activate.length, 0)
  model.dispose()
})

test('cancel returns from a new connection form to the existing selected tab', async () => {
  const { model, calls, connect } = fixture()
  await connect()
  const selected = model.state.activeKey
  model.openForm()
  assert.equal(model.state.formOpen, true)
  model.closeForm()
  await settled()
  assert.equal(model.state.formOpen, false)
  assert.equal(model.state.activeKey, selected)
  assert.equal(model.state.tabs.length, 1)
  assert.equal(calls.activate.at(-1), 'session-1')
  model.dispose()
})

test('closing the last connection returns to a form that cannot be cancelled into an empty workspace', async () => {
  const { model, calls, connect } = fixture()
  await connect()
  model.closeTab(model.state.activeKey)
  model.closeForm()
  await settled()
  assert.equal(model.state.formOpen, true)
  assert.equal(model.state.activeKey, '')
  assert.equal(model.state.tabs.length, 0)
  assert.deepEqual(calls.close, ['session-1'])
  assert.equal(calls.activate.at(-1), null)
  model.dispose()
})

test('a rejected certificate remains a terminal message without reactivating or presenting its retired session', async () => {
  const { model, calls, connect, emit } = fixture()
  await connect()
  await settled()
  calls.activate.length = 0
  emit({ id: 'session-1', type: 'state', state: 'certificate-required', code: 'certificate-required', message: '服务器证书需要验证，连接未继续。' })
  await settled()
  calls.bounds.length = 0
  await model.presentation([{ id: 'session-1', rect: { x: 0, y: 48, width: 1024, height: 768 }, visible: true, focused: true }])
  assert.equal(model.state.tabs[0].state, 'certificate-required')
  assert.equal(model.state.tabs[0].message, '服务器证书需要验证，连接未继续。')
  assert.equal(model.state.notice, '')
  assert.deepEqual(calls.activate, [null])
  assert.equal(calls.bounds.length, 0)
  emit({ id: 'session-1', type: 'state', state: 'closed' })
  assert.equal(model.state.tabs[0].state, 'certificate-required')
  model.dispose()
})

test('diagnostics preserve both boolean request flags without inferring measured capabilities or accepting objects', async () => {
  const { model, connect, emit } = fixture()
  await connect()
  emit({ id: 'session-1', type: 'metrics', metrics: { urcpRequested: true, hardwareDecodeRequested: false, transport: null, udp: null, rttMs: null, object: { enabled: true }, array: [true], invalidNumber: Infinity } })
  const metrics = model.state.tabs[0].metrics
  assert.equal(metrics.urcpRequested, true)
  assert.equal(metrics.hardwareDecodeRequested, false)
  assert.equal(metrics.transport, null)
  assert.equal(metrics.udp, null)
  assert.equal(metrics.rttMs, null)
  for (const key of ['object', 'array', 'invalidNumber']) assert.equal(Object.hasOwn(metrics, key), false)
  emit({ id: 'session-1', type: 'metrics', metrics: { urcpRequested: false, hardwareDecodeRequested: true } })
  assert.equal(metrics.urcpRequested, false)
  assert.equal(metrics.hardwareDecodeRequested, true)
  assert.equal(metrics.udp, null)
  model.dispose()
})

test('empty and whitespace-only accounts default to lowercase administrator without changing the caller input', async () => {
  for (const username of ['', ' \t ']) {
    const { model, calls, connect } = fixture()
    const input = Object.freeze({ ...request, username, domain: 'LAB', password: ' fixture-only\n密码 ' })
    await connect(input)
    assert.equal(calls.connect[0].username, 'administrator')
    assert.equal(model.state.tabs[0].username, 'administrator')
    assert.equal(calls.connect[0].domain, input.domain)
    assert.equal(calls.connect[0].password, input.password)
    assert.equal(input.username, username)
    assert.notEqual(calls.connect[0], input)
    model.dispose()
  }
})

test('an explicit account is trimmed with its letter case preserved in both request and tab', async () => {
  const { model, calls, connect } = fixture()
  const input = Object.freeze({ ...request, username: '  Admin.User  ', domain: 'LAB', password: ' fixture-only ' })
  await connect(input)
  assert.equal(calls.connect[0].username, 'Admin.User')
  assert.equal(model.state.tabs[0].username, 'Admin.User')
  assert.equal(calls.connect[0].domain, 'LAB')
  assert.equal(calls.connect[0].password, input.password)
  assert.equal(input.username, '  Admin.User  ')
  model.dispose()
})

test('notice callbacks receive each occurrence after the model state is updated, including repeated errors', () => {
  const notices = []
  const { model } = fixture({ onNotice(message) { notices.push(message); assert.equal(model.state.notice, message) } })
  model.notify('相同错误')
  model.notify('相同错误')
  model.notify('x'.repeat(600))
  model.notify('')
  assert.deepEqual(notices, ['相同错误', '相同错误', 'x'.repeat(512), ''])
  assert.equal(model.state.notice, '')
  model.dispose()
})

test('native input-release events return focus through the owned session without changing its connection state', async () => {
  const released = []
  const { model, connect, emit } = fixture({ onInputReleased: id => released.push(id) })
  await connect()
  emit({ id: 'session-1', type: 'state', state: 'connected' })
  emit({ id: 'session-1', type: 'input-released' })
  assert.deepEqual(released, ['session-1'])
  assert.equal(model.state.tabs[0].state, 'connected')
  model.closeTab(model.state.activeKey)
  emit({ id: 'session-1', type: 'input-released' })
  assert.deepEqual(released, ['session-1'])
  model.dispose()
})

test('remote file manifests remain metadata until an explicit clipboard or drag action and stale generations are ignored', async () => {
  const { model, calls, connect, emit } = fixture()
  await connect()
  emit({ id: 'session-1', type: 'clipboard-files', generation: 2, files: [{ index: 0, name: 'fixture.txt', size: 42, directory: false, localPath: 'not-a-renderer-field' }, { index: 1, name: 'fixture-folder', size: 0, directory: true }, { index: -1, name: 'invalid', size: 0, directory: false }] })
  const tab = model.state.tabs[0]
  assert.equal(tab.clipboardFiles.length, 2)
  assert.equal(tab.clipboardFiles[0].name, 'fixture.txt')
  assert.equal(tab.clipboardFiles[1].directory, true)
  assert.equal(Object.hasOwn(tab.clipboardFiles[0], 'localPath'), false)
  assert.equal(tab.clipboardGeneration, 2)
  emit({ id: 'session-1', type: 'clipboard-files', generation: 1, files: [] })
  assert.equal(tab.clipboardFiles.length, 2)
  emit({ id: 'session-1', type: 'clipboard-files', generation: 3, files: [] })
  assert.equal(tab.clipboardFiles.length, 0)
  assert.equal(calls.clipboard.length, 0)
  assert.equal(calls.dropFiles.length, 0)
  assert.equal(calls.drag.length, 0)
  model.dispose()
})

test('clipboard busy and error state is distinct from transfer success and terminal sessions discard their manifests', async () => {
  const { model, connect, emit } = fixture()
  await connect()
  const tab = model.state.tabs[0]
  emit({ id: 'session-1', type: 'clipboard-status', state: 'busy' })
  assert.equal(tab.clipboardState, 'busy')
  assert.equal(model.state.notice, '')
  emit({ id: 'session-1', type: 'clipboard-status', state: 'error', message: 'fixture transfer failed' })
  assert.equal(tab.clipboardState, 'error')
  assert.equal(model.state.notice, 'fixture transfer failed')
  emit({ id: 'session-1', type: 'clipboard-status', state: 'ready' })
  assert.equal(tab.clipboardState, 'ready')
  assert.equal(model.state.notice, 'fixture transfer failed')
  emit({ id: 'session-1', type: 'clipboard-files', generation: 1, files: [{ index: 0, name: 'fixture.txt', size: 42, directory: false }] })
  emit({ id: 'session-1', type: 'state', state: 'closed' })
  assert.equal(tab.clipboardFiles.length, 0)
  emit({ id: 'session-1', type: 'clipboard-files', generation: 2, files: [{ index: 0, name: 'late.txt', size: 1, directory: false }] })
  emit({ id: 'session-1', type: 'clipboard-status', state: 'busy' })
  assert.equal(tab.clipboardFiles.length, 0)
  assert.equal(tab.clipboardState, 'ready')
  model.dispose()
})


test('visible activation invalidates cached geometry only after native activation completes',async()=>{
 let release,invalidations=0
 const gate=new Promise(resolve=>{release=resolve})
 const f=fixture({onPresentationInvalidated:()=>{invalidations++}})
 f.api.activate=async id=>{f.calls.activate.push(id);if(id)await gate}
 await f.connect();await settled()
 assert.equal(invalidations,0)
 release();await settled()
 assert.equal(invalidations,1)
 f.model.dispose()
})

test('a late activation cannot invalidate presentation after the surface is disposed',async()=>{
 let release,invalidations=0
 const gate=new Promise(resolve=>{release=resolve})
 const f=fixture({onPresentationInvalidated:()=>{invalidations++}})
 f.api.activate=async id=>{if(id)await gate}
 await f.connect();await settled();f.model.dispose();release();await settled()
 assert.equal(invalidations,0)
})
