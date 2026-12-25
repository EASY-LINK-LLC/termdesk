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

test('repeated security notifications keep the live surface active', async () => {
  const {model, calls, connect, emit} = fixture()
  await connect()
  emit({id:model.state.tabs[0].id,type:'state',state:'connected'})
  await settled()
  const activations = calls.activate.length, layouts = calls.bounds.length
  emit({type:'lock',locked:false})
  await settled()
  assert.equal(calls.activate.length,activations)
  assert.equal(calls.bounds.length,layouts)
  emit({type:'lock',locked:true})
  await settled()
  assert.equal(calls.bounds.at(-1).visible,false)
  assert.equal(calls.activate.at(-1),null)
})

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

test('collapsing the toolbar clears only its own diagnostics and leaves them closed on reopen', async () => {
  const { model, connect, emit } = fixture()
  await connect()
  const first = model.active()
  emit({ id: first.id, type: 'state', state: 'connected' })
  model.toggleDiagnostics()
  await connect()
  const second = model.active()
  emit({ id: second.id, type: 'state', state: 'connected' })
  model.toggleDiagnostics()
  model.toggleToolbar()
  assert.equal(second.diagnosticsVisible, false)
  assert.equal(first.diagnosticsVisible, true)
  model.toggleToolbar()
  assert.equal(second.diagnosticsVisible, false)
  model.toggleToolbar()
  model.toggleDiagnostics()
  assert.equal(second.toolbarVisible, true)
  assert.equal(second.diagnosticsVisible, true)
  model.toggleToolbar()
  emit({ id: second.id, type: 'fullscreen', enabled: true })
  model.toggleDiagnostics()
  emit({ id: second.id, type: 'fullscreen', enabled: false })
  assert.equal(second.toolbarVisible, false)
  assert.equal(second.diagnosticsVisible, false)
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

test('closing or failing a backend clears local input without sending more native layouts',async()=>{
  for(const state of ['closed','error','certificate-required']){
    const cleared=[]
    const {model,calls,connect,emit}=fixture({onDeactivate:id=>cleared.push(id)})
    await connect()
    await settled()
    const id=model.active().id
    emit({id,type:'state',state})
    await settled()
    model.selectTab(model.active().key)
    model.closeTab(model.active().key)
    assert.ok(cleared.includes(id))
    assert.equal(calls.bounds.length,0)
    model.dispose()
  }
})

test('Windows connection progress does not repeatedly activate an already selected tab',async()=>{
  const {model,calls,connect,emit}=fixture()
  await connect()
  await settled()
  const id=model.active().id
  calls.activate.length=0
  for(const state of ['connecting','connecting','connected']){
    emit({id,type:'state',state})
    await settled()
  }
  assert.deepEqual(calls.activate,[])
  model.dispose()
})

test('an obsolete desktop layout cannot reshow the previous tab or report an error after disconnect',async()=>{
  const notices=[]
  const {model,api,connect,emit}=fixture({onNotice:message=>notices.push(message)})
  await connect()
  const a=model.active()
  await connect()
  const b=model.active()
  await settled()
  const sent=[]
  let finish
  api.bounds=request=>{
    if(request.visible){sent.push(request.id);return Promise.resolve()}
    if(!finish)return new Promise(resolve=>{finish=resolve})
    return Promise.resolve()
  }
  const view={rect:{x:10,y:48,width:800,height:600},visible:true,focused:true}
  const pending=model.presentation([{...view,id:a.id,visible:false},{...view,id:b.id}])
  model.selectTab(a.key)
  finish()
  await pending
  assert.deepEqual(sent,[])
  finish=undefined
  const back=model.presentation([{...view,id:b.id,visible:false},{...view,id:a.id}])
  model.selectTab(b.key)
  model.selectTab(a.key)
  finish()
  await back
  assert.deepEqual(sent,[])
  api.bounds=async()=>{emit({id:a.id,type:'state',state:'closed'});throw new Error('unknown-session')}
  await model.presentation([{...view,id:a.id}])
  assert.deepEqual(notices,[])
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

test('Windows reports a submitted file paste once as information on the active desktop', async () => {
  const notices = []
  const {model, connect, emit} = fixture({onNotice:(message, tone)=>notices.push([message, tone])})
  await connect()
  emit({id:'session-1', type:'state', state:'connected'})
  const submitted = {id:'session-1', type:'clipboard-status', state:'ready', message:'已提交文件粘贴指令。'}
  emit(submitted)
  await connect()
  emit(submitted)
  assert.deepEqual(notices, [[submitted.message, 'info']])
  model.dispose()
})
