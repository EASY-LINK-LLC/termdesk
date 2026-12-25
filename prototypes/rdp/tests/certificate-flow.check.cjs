'use strict'
// Execute the real Mac main-process certificate flow with fake Electron/helpers.
// Only the trust store uses the filesystem, under this test's temporary root.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const fs = require('node:fs')
const fsp = require('node:fs/promises')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { pathToFileURL } = require('node:url')
const vm = require('node:vm')

const root = join(__dirname, '..')
const request = { host: '192.0.2.1', port: 3389, username: 'fixture', domain: '', password: '', width: 800, height: 600, network: 'auto' }
const fingerprint = Array(32).fill('aa').join(':'), changedFingerprint = Array(32).fill('bb').join(':')
const copy = value => JSON.parse(JSON.stringify(value))
const settle = async () => { for (let index = 0; index < 3; index++) await new Promise(resolve => setImmediate(resolve)) }
async function until(predicate, description) {
  const expires = Date.now() + 3000
  while (Date.now() < expires) { const value = predicate(); if (value) return value; await new Promise(resolve => setTimeout(resolve, 5)) }
  throw new Error('Timed out waiting for ' + description)
}
async function temporary(t) {
  const base = await fsp.realpath(await fsp.mkdtemp(join(tmpdir(), 'termdesk-rdp-certificate-flow-')))
  t.after(() => fsp.rm(base, { recursive: true, force: true }))
  return base
}
function realStore(filename) { return require('../certificate-trust.cjs').createCertificateTrustStore(filename) }
function trustPath(base) { return join(base, 'app-data', 'TermDesk RDP Prototype', 'known-rdp-certificates-v1.json') }
async function rawTrust(filename) { try { return await fsp.readFile(filename, 'utf8') } catch (error) { if (error.code === 'ENOENT') return null; throw error } }

async function bridge(t, base, settings = {}) {
  const handlers = new Map(), events = [], children = [], timers = new Set(), dialogs = [], approvalCalls = [], checkCalls = [], startupErrors = [], paths = new Map([['appData', join(base, 'app-data')]])
  let window, runtime, focused = true, startupExit = null, gate = settings.checkGate
  class FakeWindow extends EventEmitter {
    constructor() {
      super(); window = this
      this.webContents = new EventEmitter()
      Object.assign(this.webContents, { mainFrame: { url: pathToFileURL(join(root, '.generated/renderer/index.html')).href }, isDestroyed: () => false, send: (_channel, value) => events.push(copy(value)), setWindowOpenHandler() {}, setIgnoreMenuShortcuts() {} })
    }
    isFullScreen() { return false }
    isDestroyed() { return false }
    isMinimized() { return false }
    isFocused() { return focused }
    getBounds() { return { x: 0, y: 0, width: 1000, height: 700 } }
    getContentSize() { return [1000, 700] }
    getNativeWindowHandle() { const bytes = Buffer.alloc(8); bytes.writeBigUInt64LE(123n); return bytes }
    setMenu() {}
    loadFile() { return Promise.resolve() }
  }
  function spawn() {
    const child = new EventEmitter()
    child.exitCode = null; child.signalCode = null; child.writes = []
    child.stdin = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter()
    Object.assign(child.stdin, { destroyed: false, writableLength: 0, write(data, callback) { child.writes.push(JSON.parse(data.toString())); callback?.(); return true }, destroy() { this.destroyed = true }, end() { this.destroyed = true } })
    child.kill = () => { if (child.exitCode !== null) return true; child.exitCode = 0; child.emit('exit', 0); child.emit('close', 0); return true }
    children.push(child); return child
  }
  const app = new EventEmitter(), screen = new EventEmitter()
  Object.assign(app, { setName() {}, getPath(name) { assert.ok(paths.has(name), 'unexpected app path request: ' + name); return paths.get(name) }, setPath(name, value) { paths.set(name, value) }, whenReady: () => Promise.resolve(), exit(code) { startupExit = code }, quit() {} })
  screen.getDisplayMatching = () => ({ scaleFactor: settings.scaleFactor ?? 1 })
  const electron = {
    app, BrowserWindow: FakeWindow, ipcMain: { handle: (name, handler) => handlers.set(name, handler), on: (name, handler) => handlers.set(name, handler) }, powerMonitor: new EventEmitter(), screen,
    clipboard: { readText() { throw new Error('real clipboard must not be read') }, writeText() { throw new Error('real clipboard must not be written') } },
    dialog: { showMessageBox(_window, options) { return new Promise(resolve => { dialogs.push({ options, resolve }) }) } }
  }
  const controllerStub = { activate() {}, cancelPending() {}, disposeSession() {}, observe: async () => {}, dispose: async () => {} }
  const sandbox = {
    require(name) {
      if (name === 'electron') return electron
      if (name === 'node:child_process') return { spawn }
      if (name === 'node:fs') return { ...fs, existsSync: filename => filename === join(root, 'native/macos/out/termdesk-freerdp') || fs.existsSync(filename), mkdtempSync: () => fs.mkdtempSync(join(base, 'termdesk-rdp-prototype-')) }
      if (name.endsWith('.node')) throw new Error('native addons disabled in certificate flow fixture')
      if (name === './clipboard.cjs') return { createClipboardController: () => controllerStub }
      if (name === './file-drag.cjs') return { createFileDragController: () => ({ start() {}, cancelSession() {}, dispose() {} }) }
      if (name === './certificate-trust.cjs') return { createCertificateTrustStore(filename) {
        assert.equal(filename, trustPath(base))
        const store = realStore(filename)
        return { async check(...args) { checkCalls.push(args); const value = await store.check(...args); if (gate) { const paused = gate; gate = null; await paused }; return value }, async approve(...args) { approvalCalls.push(args); return store.approve(...args) } }
      } }
      return name.startsWith('./') ? require(join(root, name)) : require(name)
    },
    __dirname: root, process: { platform: 'darwin', env: {}, versions: { electron: 'fixture' } }, console: { error: message => startupErrors.push(String(message)) }, Buffer, AbortController,
    setTimeout(callback) { const timer = { callback, unref() {} }; timers.add(timer); return timer }, clearTimeout(timer) { timers.delete(timer) }
  }
  const fixtureRequire=sandbox.require
  sandbox.require=name=>{
    if(name!=='./runtime.cjs')return fixtureRequire(name)
    const runtimeModule={exports:{}}
    vm.runInNewContext(require('node:fs').readFileSync(join(root,'runtime.cjs'),'utf8'),{...sandbox,module:runtimeModule},{filename:'rdp-shared-runtime-fixture.cjs'})
    return { createRdpRuntime: options => (runtime = runtimeModule.exports.createRdpRuntime(options)) }
  }
  vm.runInNewContext(fs.readFileSync(join(root, 'main.cjs'), 'utf8'), sandbox, { filename: 'rdp-certificate-flow-fixture.cjs' })
  await settle()
  assert.deepEqual(startupErrors, [])
  assert.equal(startupExit, null)
  assert.ok(window)
  const event = { sender: window.webContents, senderFrame: window.webContents.mainFrame }
  const call = (name, value) => handlers.get(`rdp-prototype:${name}`)(event, value)
  async function connect(overrides = {}) { const { id } = await call('connect', { ...request, ...overrides }); const child = children.at(-1); await call('bounds', { id, rect: { x: 10, y: 48, width: 800, height: 600 }, visible: true, focused: true }); return { id, child } }
  function native(child, value) { const header = Buffer.from(JSON.stringify({ ...value, bytes: 0 })), prefix = Buffer.alloc(4); prefix.writeUInt32BE(header.length); child.stdout.emit('data', Buffer.concat([prefix, header])) }
  function certificate(connection, value = fingerprint, changed = false) { native(connection.child, { type: 'certificate', fingerprint: value, changed }) }
  function decision(connection) { return connection.child.writes.find(packet => packet.type === 'certificate-decision') }
  t.after(async () => { focused = false; for (const dialog of dialogs) dialog.resolve({ response: 0 }); for (const child of children) child.kill(); timers.clear(); await settle() })
  return { call, connect, native, runtime, certificate, decision, dialogs, events, timers, approvalCalls, checkCalls, paths, window, focus(value) { focused = value; window.emit(value ? 'focus' : 'blur') } }
}

test('public key requests notify once, require consent and bind to the live foreground session', async t => {
  const mock = await bridge(t, await temporary(t))
  const { id, child } = await mock.connect()
  mock.native(child, { type:'state', state:'connected' })
  const request = token => mock.native(child, { type:'public-key-request', packet:'get:'+token })
  const offer = () => mock.runtime.invoke('public-key-offer',id)
  const responses = () => child.writes.filter(p=>p.type==='public-key-response')
  request('bad')
  assert.throws(offer)
  request('a'.repeat(32))
  assert.equal(mock.dialogs.length,0)
  assert.equal(responses().length,0)
  assert.deepEqual(mock.events.at(-1), {id,type:'public-key-request'})
  request('a'.repeat(32))
  assert.equal(mock.events.filter(e=>e.type==='public-key-request').length,1)
  const first = offer()
  assert.throws(()=>first.submit(['test']))
  const late = first.authorize(first.signal)
  request('b'.repeat(32))
  assert.equal(first.signal.aborted,true)
  mock.dialogs[0].resolve({response:1})
  assert.equal(await late,false)
  assert.throws(()=>first.submit(['test']))
  const second = offer()
  const consent = second.authorize(second.signal)
  assert.equal(mock.dialogs[1].options.defaultId,0)
  assert.match(mock.dialogs[1].options.message,/192[.]0[.]2[.]1:3389/)
  mock.dialogs[1].resolve({response:1})
  assert.equal(await consent,true)
  mock.focus(false)
  assert.throws(()=>second.submit(['test']))
  mock.focus(true)
  assert.equal(second.includeIdentity,false)
  second.submit(JSON.stringify(['public']))
  assert.equal(responses()[0].packet,'b'.repeat(32)+':["public"]')
  assert.throws(()=>second.submit(['again']))
  mock.native(child,{type:'public-key-request',packet:'get2:'+'c'.repeat(32)})
  const third = offer()
  assert.equal(third.includeIdentity,true)
  mock.runtime.setSuspended(true)
  mock.runtime.setSuspended(false)
  assert.throws(()=>third.submit(['test']))
  request('d'.repeat(32))
  const fourth = offer()
  await mock.connect()
  assert.throws(()=>fourth.submit(['test']))
  assert.equal(responses().length,1)
})

test('cancel on Mac notifies only the requesting Windows session and never starts sharing', async t => {
  const mock = await bridge(t, await temporary(t))
  const {id,child} = await mock.connect()
  mock.native(child,{type:'state',state:'connected'})
  const token = 'a'.repeat(32)
  mock.native(child,{type:'public-key-request',packet:'get:'+token})
  const offer = mock.runtime.invoke('public-key-offer',id)
  const consent = offer.authorize(offer.signal)
  mock.dialogs[0].resolve({response:0})
  assert.equal(await consent,false)
  offer.cancel()
  assert.throws(()=>offer.submit(['test']))
  assert.equal(child.writes.at(-1).packet,token+':cancel')
  assert.equal(child.writes.some(p=>p.type==='smartcard-share'),false)
  mock.focus(false)
  mock.native(child,{type:'public-key-request',packet:'get:'+'b'.repeat(32)})
  assert.equal(mock.events.filter(e=>e.type==='public-key-request').length,1)
})

test('sharing requires local consent, waits for Windows and revokes on lock without reconnecting', async t => {
  const mock = await bridge(t, await temporary(t))
  const {id,child} = await mock.connect()
  mock.native(child,{type:'ready',smartcardHotplug:true})
  mock.native(child,{type:'state',state:'connected'})
  const action = on=>mock.call('command',{id,action:on?'smartcard-on':'smartcard-off'})
  const replies = ()=>mock.events.filter(e=>e.type==='smartcard').map(e=>e.status)
  const writes = ()=>child.writes.filter(p=>p.type==='smartcard-share').map(p=>p.enabled)
  const result = (attach,success=true)=>mock.native(child,{type:'smartcard-result',attach,success})
  const denied = action(true)
  assert.deepEqual(writes(),[])
  mock.dialogs[0].resolve({response:0})
  await denied
  assert.deepEqual(writes(),[])
  const accepted = action(true)
  mock.dialogs[1].resolve({response:1})
  await accepted
  assert.deepEqual(writes(),[true])
  assert.deepEqual(replies(),['starting'])
  result(true)
  await action(false)
  result(false)
  assert.deepEqual(replies(),['starting','on','stopping','off'])
  const pending = action(true)
  mock.dialogs[2].resolve({response:1})
  await pending
  mock.runtime.setSuspended(true)
  result(true)
  assert.equal(replies().at(-1),'stopping')
  result(false)
  mock.runtime.setSuspended(false)
  assert.deepEqual(writes(),[true,false,true,false])
  assert.equal(replies().at(-1),'off')
  assert.equal(child.writes.filter(p=>p.type==='connect').length,1)
  assert.equal(child.writes.some(p=>p.type==='disconnect'),false)
})

test('a late consent cannot attach to a hidden session and an unconfirmed removal stops the helper', async t => {
  const mock = await bridge(t, await temporary(t))
  const {id,child} = await mock.connect()
  mock.native(child,{type:'ready',smartcardHotplug:true})
  mock.native(child,{type:'state',state:'connected'})
  const action = ()=>mock.call('command',{id,action:'smartcard-on'})
  const late = action()
  mock.runtime.setSuspended(true)
  mock.runtime.setSuspended(false)
  mock.dialogs[0].resolve({response:1})
  await late
  assert.equal(child.writes.some(p=>p.type==='smartcard-share'),false)
  const start = action()
  mock.dialogs[1].resolve({response:1})
  await start
  ;[...mock.timers].at(-1).callback()
  assert.equal(child.writes.at(-1).enabled,false)
  ;[...mock.timers].at(-1).callback()
  assert.equal(child.exitCode,0)
  assert.ok(mock.events.some(e=>e.code==='smartcard-stop-failed'))
})

test('Mac connect and visible bounds follow the display density when moving a window', async t => {
  const settings = { scaleFactor: 2 }
  const mock = await bridge(t, await temporary(t), settings)
  const { child } = await mock.connect()
  assert.equal(child.writes.find(packet => packet.type === 'connect').scaleFactor, 2)
  const bounds = () => child.writes.filter(packet => packet.type === 'bounds' && packet.visible).at(-1).rect
  assert.deepEqual(bounds(), { x: 10, y: 48, width: 800, height: 600, scaleFactor: 2 })
  settings.scaleFactor = 1
  mock.window.emit('move')
  assert.equal(bounds().scaleFactor, 1)
})

test('first approval persists outside temporary userData and matching reconnects and fresh main instances skip the dialog', async t => {
  const base = await temporary(t), mock = await bridge(t, base), first = await mock.connect()
  mock.certificate(first)
  const dialog = await until(() => mock.dialogs[0], 'initial certificate dialog')
  assert.equal(dialog.options.buttons[1], '信任并连接')
  assert.equal(await rawTrust(trustPath(base)), null)
  dialog.resolve({ response: 1 })
  await until(() => mock.decision(first)?.accept === true, 'approved helper decision')
  assert.equal(await realStore(trustPath(base)).check(request.host, request.port, fingerprint), 'trusted')
  assert.ok(await rawTrust(trustPath(base)))
  assert.ok(!trustPath(base).startsWith(mock.paths.get('userData')))
  await mock.call('close', first.id)
  const second = await mock.connect({ username: 'different-fixture-user' })
  mock.certificate(second)
  await until(() => mock.decision(second)?.accept === true, 'trusted reconnect decision')
  assert.equal(mock.dialogs.length, 1)
  const reopened = await bridge(t, base), third = await reopened.connect()
  assert.notEqual(reopened.paths.get('userData'), mock.paths.get('userData'))
  reopened.certificate(third)
  await until(() => reopened.decision(third)?.accept === true, 'trusted fresh-instance decision')
  assert.equal(reopened.dialogs.length, 0)
})

test('a changed fingerprint requires confirmation and cancellation keeps the previous pin', async t => {
  const base = await temporary(t), store = realStore(trustPath(base))
  await store.approve(request.host, request.port, fingerprint)
  const before = await rawTrust(trustPath(base)), mock = await bridge(t, base), connection = await mock.connect()
  mock.certificate(connection, changedFingerprint, false)
  const dialog = await until(() => mock.dialogs[0], 'changed certificate dialog')
  assert.match(dialog.options.message, /证书发生变化/)
  assert.equal(dialog.options.buttons[1], '更新信任并连接')
  dialog.resolve({ response: 0 })
  await until(() => mock.decision(connection)?.accept === false, 'rejected changed certificate decision')
  assert.equal(await store.check(request.host, request.port, fingerprint), 'trusted')
  assert.equal(await store.check(request.host, request.port, changedFingerprint), 'changed')
  assert.equal(await rawTrust(trustPath(base)), before)
  assert.equal(mock.approvalCalls.length, 0)
})

test('a fingerprint trusted at one endpoint does not authorize another host or port', async t => {
  const base = await temporary(t), store = realStore(trustPath(base))
  await store.approve(request.host, request.port, fingerprint)
  const mock = await bridge(t, base)
  for (const endpoint of [{ host: '192.0.2.2' }, { port: 3390 }]) {
    const beforeDialogs = mock.dialogs.length, connection = await mock.connect(endpoint)
    mock.certificate(connection)
    const dialog = await until(() => mock.dialogs[beforeDialogs], 'isolated endpoint dialog')
    dialog.resolve({ response: 0 })
    await until(() => mock.decision(connection)?.accept === false, 'isolated endpoint rejection')
    assert.equal(await store.check(endpoint.host || request.host, endpoint.port || request.port, fingerprint), 'new')
    await mock.call('close', connection.id)
  }
  assert.equal(mock.dialogs.length, 2)
})

test('a pending background connection rechecks newly saved trust when selected', async t => {
  const base = await temporary(t), mock = await bridge(t, base), background = await mock.connect(), foreground = await mock.connect()
  mock.certificate(background)
  mock.certificate(foreground)
  const dialog = await until(() => mock.dialogs[0], 'foreground certificate dialog')
  assert.equal(mock.dialogs.length, 1)
  dialog.resolve({ response: 1 })
  await until(() => mock.decision(foreground)?.accept === true, 'foreground approval')
  await mock.call('activate', background.id)
  await until(() => mock.decision(background)?.accept === true, 'background trusted decision')
  assert.equal(mock.dialogs.length, 1)
  assert.equal(mock.approvalCalls.length, 1)
})

for (const action of ['suspend', 'close', 'switch-tab']) test(`a dialog response after ${action} cannot accept or save trust`, async t => {
  const base = await temporary(t), mock = await bridge(t, base), connection = await mock.connect()
  let other
  if (action === 'switch-tab') { other = await mock.connect({ host: '192.0.2.2' }); await mock.call('activate', connection.id) }
  mock.certificate(connection)
  const dialog = await until(() => mock.dialogs[0], 'pending certificate dialog')
  if (action === 'suspend') await mock.call('suspend', { locked: true })
  else if (action === 'close') await mock.call('close', connection.id)
  else await mock.call('activate', other.id)
  assert.equal(dialog.options.signal.aborted, true)
  dialog.resolve({ response: 1 })
  if (action === 'suspend') {
    await settle()
    assert.equal(connection.child.exitCode, null)
    assert.equal(mock.decision(connection), undefined)
    await mock.call('suspend', {locked:false})
    const resumed=await until(()=>mock.dialogs[1], 'certificate prompt after unlock')
    resumed.resolve({response:0})
    await until(()=>mock.decision(connection)?.accept===false,'explicit rejection after unlock')
  }
  if (action === 'switch-tab') await until(() => mock.decision(connection)?.accept === false, 'cancelled helper decision')
  else await settle()
  assert.equal(connection.child.writes.some(packet => packet.type === 'certificate-decision' && packet.accept), false)
  assert.equal(mock.approvalCalls.length, 0)
  assert.equal(await rawTrust(trustPath(base)), null)
})

test('losing window focus while trust is being read defers the dialog until focus returns', async t => {
  let resumeCheck
  const gate = new Promise(resolve => { resumeCheck = resolve })
  const base = await temporary(t), mock = await bridge(t, base, { checkGate: gate }), connection = await mock.connect()
  mock.certificate(connection)
  await until(() => mock.checkCalls.length === 1, 'pending trust read')
  mock.focus(false)
  resumeCheck()
  await settle()
  assert.equal(mock.dialogs.length, 0)
  assert.equal(mock.decision(connection), undefined)
  mock.focus(true)
  const dialog = await until(() => mock.dialogs[0], 'focused certificate dialog')
  dialog.resolve({ response: 1 })
  await until(() => mock.decision(connection)?.accept === true, 'focused approval')
  assert.equal(mock.approvalCalls.length, 1)
})

test('a corrupt persistent trust file fails closed without an approval dialog or overwriting evidence', async t => {
  const base = await temporary(t), filename = trustPath(base)
  await fsp.mkdir(join(base, 'app-data', 'TermDesk RDP Prototype'), { recursive: true })
  await fsp.writeFile(filename, '{broken-fixture-json', { mode: 0o600 })
  const mock = await bridge(t, base), connection = await mock.connect()
  mock.certificate(connection)
  await until(() => mock.events.some(event => event.id === connection.id && event.code === 'certificate-trust-unavailable'), 'controlled unavailable trust error')
  assert.equal(mock.dialogs.length, 0)
  assert.equal(mock.approvalCalls.length, 0)
  assert.equal(connection.child.writes.some(packet => packet.type === 'certificate-decision' && packet.accept), false)
  assert.equal(await rawTrust(filename), '{broken-fixture-json')
})

test('login channel binds one approval to the foreground session and rejects late touches', async t => {
  const mock=await bridge(t,await temporary(t))
  const {id,child}=await mock.connect()
  mock.native(child,{type:'state',state:'connected'})
  const nonce='a'.repeat(32)
  const request=(payload='YWJj')=>mock.native(child,{type:'login-request',packet:nonce+':'+payload})
  const claim=()=>mock.runtime.invoke('login-offer',id)
  const replies=()=>child.writes.filter(p=>p.type==='login-response')
  request('not a frame')
  assert.throws(claim)
  request()
  request()
  assert.deepEqual(mock.events.filter(e=>e.type==='login-request'),[{id,type:'login-request'}])
  const ticket=claim()
  assert.throws(claim)
  assert.equal(ticket.allowCard,undefined)
  assert.throws(()=>ticket.submit(Buffer.alloc(69,1)))
  assert.equal(replies().length,0)
  await mock.call('activate',null)
  assert.equal(ticket.signal.aborted,true)
  assert.throws(()=>ticket.submit(Buffer.alloc(69,5)))
  assert.equal(replies()[0].packet,nonce+':cancel')
})

for (const step of ['retry','lock','wrong']) test('remote login touch continuation '+step,async t=>{
  const mock=await bridge(t,await temporary(t))
  const {id,child}=await mock.connect()
  mock.native(child,{type:'state',state:'connected'})
  const send=(nonce,payload)=>mock.native(child,{type:'login-request',packet:nonce.repeat(32)+':'+payload})
  const claim=()=>mock.runtime.invoke('login-offer',id)
  send('a','YQ==')
  const ticket=claim(), sig=Buffer.alloc(69,1), retry={payload:'Yg==',request:{session:'fixture'}}
  const ref={publicKey:'local',handle:'private'}
  ticket.rememberLogin(ref)
  assert.throws(()=>ticket.submitTouch(Buffer.alloc(69),retry))
  ticket.submitTouch(sig,retry)
  assert.equal(child.writes.filter(p=>p.type==='login-response')[0].packet,'a'.repeat(32)+':touch:'+sig.toString('base64'))
  if(step==='lock'){
    mock.runtime.setSuspended(true)
    mock.runtime.setSuspended(false)
  }
  send('b',step==='wrong'?'Yw==':'Yg==')
  if(step!=='retry'){assert.throws(claim);return}
  const next=claim()
  assert.equal(next.retry.request.session,'fixture')
  assert.equal(next.loginReference('local'),ref)
  assert.equal(next.reference('local'),undefined)
  assert.throws(()=>next.submitTouch(sig,retry))
  assert.throws(()=>next.submit(sig))
  next.submit(Buffer.alloc(69,5))
  send('c','Yg==')
  assert.throws(claim)
})

for(const action of ['approve','cancel','lock','timeout'])test('remote login ticket '+action,async t=>{
  const mock=await bridge(t,await temporary(t))
  const {id,child}=await mock.connect()
  mock.native(child,{type:'state',state:'connected'})
  const prefix='b'.repeat(32)+':'
  const send=data=>mock.native(child,{type:'login-request',packet:prefix+data})
  send('YQ==')
  const ticket=mock.runtime.invoke('login-offer',id)
  const sig=Buffer.alloc(69,5)
  if(action==='approve')ticket.submit(sig)
  else if(action==='cancel')send('cancel')
  else if(action==='timeout')[...mock.timers].at(-1).callback()
  else mock.runtime.setSuspended(true)
  assert.throws(()=>ticket.submit(sig))
  assert.equal(ticket.signal.aborted,action!=='approve')
  const replies=child.writes.filter(p=>p.type==='login-response')
  const response=action==='approve'?sig.toString('base64'):action==='timeout'?'timeout':'cancel'
  assert.deepEqual(replies.map(p=>p.packet),action==='cancel'?[]:[prefix+response])
})

test('reports confirmed sharing independently of device presence and blocks client prompts while on',async t=>{
  const mock=await bridge(t,await temporary(t))
  const {id,child}=await mock.connect()
  mock.native(child,{type:'ready',smartcardHotplug:true})
  mock.native(child,{type:'state',state:'connected'})
  const nonce='c'.repeat(32)
  const check=mode=>{
    mock.native(child,{type:'public-key-request',packet:'mode:'+nonce})
    assert.deepEqual(child.writes.at(-1),{type:'public-key-response',packet:nonce+':'+mode})
  }
  check('client')
  const enable=mock.call('command',{id,action:'smartcard-on'})
  mock.dialogs[0].resolve({response:1})
  await enable
  const probe=()=>mock.native(child,{type:'public-key-request',packet:'mode:'+nonce})
  probe()
  assert.equal(child.writes.at(-1).type,'smartcard-share')
  mock.native(child,{type:'smartcard-result',attach:true,success:true})
  assert.equal(child.writes.at(-1).packet,nonce+':card')
  check('card')
  mock.native(child,{type:'login-request',packet:nonce+':YQ=='})
  assert.equal(child.writes.at(-1).packet,nonce+':cancel')
  mock.native(child,{type:'public-key-request',packet:'get2:'+nonce})
  assert.equal(child.writes.at(-1).packet,nonce+':cancel')
  assert.ok(!mock.events.some(e=>['login-request','public-key-request'].includes(e.type)))
  await mock.call('command',{id,action:'smartcard-off'})
  probe()
  assert.equal(child.writes.at(-1).type,'smartcard-share')
  mock.native(child,{type:'smartcard-result',attach:false,success:true})
  assert.equal(child.writes.at(-1).packet,nonce+':client')
  check('client')
  const again=mock.call('command',{id,action:'smartcard-on'})
  mock.dialogs[1].resolve({response:1})
  await again
  probe()
  mock.native(child,{type:'smartcard-result',attach:true,success:false})
  assert.equal(child.writes.at(-1).packet,nonce+':busy')
})

for (const step of ['ready','cancel','lock']) test('matched SSH key waits for its own server acknowledgement: '+step,async t=>{
  const mock=await bridge(t,await temporary(t))
  const {id,child}=await mock.connect()
  mock.native(child,{type:'state',state:'connected'})
  const prefix='e'.repeat(32)+':'
  const send=packet=>mock.native(child,{type:'login-request',packet})
  send(prefix+'YQ==')
  const ticket=mock.runtime.invoke('login-offer',id)
  const pending=ticket.matched(1)
  const replies=()=>child.writes.filter(p=>p.type==='login-response').map(p=>p.packet)
  assert.deepEqual(replies(),[prefix+'match:1'])
  send('b'.repeat(32)+':ready')
  assert.throws(()=>ticket.submit(Buffer.alloc(69,5)))
  if(step==='ready'){
    send(prefix+'ready')
    await pending
    await assert.rejects(ticket.matched(0))
    ticket.submit(Buffer.alloc(69,5))
    assert.equal(replies()[1],prefix+Buffer.alloc(69,5).toString('base64'))
  }else{
    if(step==='lock')mock.runtime.setSuspended(true)
    else send(prefix+'cancel')
    await assert.rejects(pending)
    send(prefix+'ready')
    assert.throws(()=>ticket.submit(Buffer.alloc(69,5)))
    assert.deepEqual(replies().slice(1),step==='cancel'?[]:[prefix+'cancel'])
  }
})
