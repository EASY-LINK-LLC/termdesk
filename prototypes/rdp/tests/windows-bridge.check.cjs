'use strict'
// Exercise the real bridge with in-memory Electron/helper doubles; never launch a process.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const { pathToFileURL } = require('node:url')
const vm = require('node:vm')

const root = join(__dirname, '..')
const request = { host: '192.0.2.1', port: 3389, username: 'test-user', domain: '', password: 'temporary-test-secret', width: 800, height: 600, network: 'auto' }
const copy = value => JSON.parse(JSON.stringify(value))

async function bridge() {
  const handlers = new Map(), events = [], children = [], timers = new Set(), menuRouting = []
  let window, scale = 1, quits = 0, minimized = false, focused = true, content = [1000, 700]
  class FakeWindow extends EventEmitter {
    constructor() {
      super(); window = this
      this.webContents = new EventEmitter()
      Object.assign(this.webContents, {
        mainFrame: { url: pathToFileURL(join(root, '.generated/renderer/index.html')).href },
        isDestroyed: () => false,
        send: (_name, value) => events.push(copy(value)),
        setWindowOpenHandler: () => {}
      })
      this.webContents.setIgnoreMenuShortcuts = value => menuRouting.push(value)
    }
    isDestroyed() { return false }
    isFullScreen() { return this.fullscreen === true }
    setFullScreen(value) { this.fullscreen = value; this.emit(value ? 'enter-full-screen' : 'leave-full-screen') }
    isMinimized() { return minimized }
    isFocused() { return focused }
    getBounds() { return { x: 0, y: 0, width: 1000, height: 700 } }
    getContentSize() { return content }
    getNativeWindowHandle() { const value = Buffer.alloc(8); value.writeBigUInt64LE(123n); return value }
    setMenu() {}
    loadFile() { return Promise.resolve() }
  }
  const spawn = (_file, args, options) => {
    const child = new EventEmitter()
    child.exitCode = null; child.signalCode = null
    child.writes = []; child.kills = 0; child.args = args; child.options = options
    child.stdin = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter()
    Object.assign(child.stdin, {
      destroyed: false, writableLength: 0,
      write(data, callback) { child.writes.push(JSON.parse(data.toString())); callback?.(); return true },
      destroy() { this.destroyed = true }, end() { this.destroyed = true }
    })
    child.kill = () => { child.kills++; child.exitCode = 0; child.emit('exit', 0); child.emit('close', 0); return true }
    children.push(child); return child
  }
  const app = new EventEmitter(), screen = new EventEmitter()
  Object.assign(app, { setName() {}, setPath() {}, getPath() { return '/tmp/termdesk-rdp-bridge-test-app-data' }, whenReady: () => Promise.resolve(), exit() {}, quit() { quits++ } })
  screen.getDisplayMatching = () => ({ scaleFactor: scale })
  const electron = { app, BrowserWindow: FakeWindow, ipcMain: { handle: (name, handler) => handlers.set(name, handler), on: (name, handler) => handlers.set(name, handler) }, dialog: {}, powerMonitor: new EventEmitter(), screen, clipboard: { readText: () => '', writeText: () => {} } }
  const sandbox = {
    require: name => name === 'electron' ? electron : name === 'node:child_process' ? { spawn } : name === 'node:fs' ? { existsSync: () => true, mkdtempSync: () => '/tmp/termdesk-rdp-prototype-mock' } : name.startsWith('./') ? require(join(root, name)) : require(name),
    __dirname: root, process: { platform: 'win32', env: {}, versions: { electron: 'mock' } }, console, Buffer, AbortController,
    setTimeout(callback) { const timer = { callback, unref() {} }; timers.add(timer); return timer },
    clearTimeout(timer) { timers.delete(timer) }
  }
  const fixtureRequire=sandbox.require
  sandbox.require=name=>{
    if(name!=='./runtime.cjs')return fixtureRequire(name)
    const runtimeModule={exports:{}}
    vm.runInNewContext(require('node:fs').readFileSync(join(root,'runtime.cjs'),'utf8'),{...sandbox,module:runtimeModule},{filename:'rdp-shared-runtime-fixture.cjs'})
    const original=runtimeModule.exports.createRdpRuntime
    runtimeModule.exports.createRdpRuntime=options=>{const runtime=original(options);sandbox.runtime=runtime;return runtime}
    return runtimeModule.exports
  }
  vm.runInNewContext(readFileSync(join(root, 'main.cjs'), 'utf8'), sandbox, { filename: 'rdp-prototype-main-mock.cjs' })
  await new Promise(resolve => setImmediate(resolve))
  const event = { sender: window.webContents, senderFrame: window.webContents.mainFrame }
  const call = (name, value) => handlers.get(`rdp-prototype:${name}`)(event, value)
  async function connect() {
    const { id } = await call('connect', { ...request })
    const child = children.at(-1)
    await call('bounds', { id, rect: { x: 10, y: 48, width: 800, height: 600 }, visible: true, focused: true })
    return { id, child }
  }
  function native(child, value) { child.stdout.emit('data', Buffer.from(JSON.stringify(value) + '\n')) }
  return { call, connect, native, events, window, app, timers, runtime:sandbox.runtime, menuRouting, quitCount: () => quits, setScale: value => { scale = value }, setMinimized: value => { minimized = value }, setFocused: value => { focused = value }, setContent: value => { content = value } }
}

test('Windows bridge preserves controlled initialization, authentication and numeric failure codes', async () => {
  const mock = await bridge()
  for (const code of ['unavailable-com-interface', 'unavailable-dpi-context', 'authentication-failed', 'certificate-required', 'rdp-disconnected-2825', 'activex-fatal-7']) {
    const { id, child } = await mock.connect()
    mock.native(child, { type: 'state', state: 'error', code, message: 'untrusted-password=never-display' })
    const error = mock.events.find(event => event.id === id && event.state === 'error')
    assert.equal(error.code, code)
    assert.ok(error.message)
    assert.doesNotMatch(error.message, /untrusted|password|never-display/)
    assert.ok(child.writes.some(packet => packet.type === 'disconnect'))
  }
})

test('repeated SSH/RDP switches preserve the session and never route hidden native input', async () => {
  const mock = await bridge(), {id, child} = await mock.connect()
  mock.native(child,{type:'state',state:'connected'})
  const latest = () => child.writes.filter(packet=>packet.type==='bounds').at(-1)
  for(let cycle=0;cycle<30;cycle++) {
    mock.native(child,{type:'input-captured'})
    await mock.call('bounds',{id,rect:{x:0,y:0,width:1,height:1},visible:false,focused:false})
    mock.native(child,{type:'input-captured'}) // Late event from the old native focus.
    mock.window.emit('focus');mock.window.emit('blur')
    assert.equal(latest().visible,false)
    assert.equal(mock.menuRouting.at(-1),false)
    await mock.call('activate',id)
    assert.equal(latest().visible,false) // Activation alone cannot reveal hidden geometry.
    await mock.call('bounds',{id,rect:{x:10,y:48,width:800,height:600},visible:true,focused:false})
    assert.equal(latest().visible,true)
    assert.deepEqual(latest().rect,{x:10,y:48,width:800,height:600})
    assert.equal(mock.menuRouting.at(-1),false) // Visibility does not capture keys.
  }
  assert.equal(child.writes.filter(packet=>packet.type==='connect').length,1)
  assert.equal(child.writes.some(packet=>packet.type==='disconnect'),false)
  await mock.call('close',id)
})

test('late presentation cannot show an unselected RDP session or bypass lock and obstruction', async () => {
  const mock = await bridge(), first = await mock.connect(), second = await mock.connect()
  const show = id => mock.call('bounds',{id,rect:{x:10,y:48,width:800,height:600},visible:true,focused:true})
  const visible = child => child.writes.filter(packet=>packet.type==='bounds').at(-1).visible
  await show(first.id)
  assert.equal(visible(first.child),false)
  assert.equal(visible(second.child),true)
  await mock.call('activate',first.id)
  assert.equal(visible(first.child),false)
  assert.equal(visible(second.child),false)
  await show(first.id)
  assert.equal(visible(first.child),true)
  await show(second.id)
  assert.equal(visible(second.child),false)
  mock.runtime.setObstructed(true)
  await mock.call('activate',first.id);await show(first.id)
  assert.equal(visible(first.child),false)
  await mock.call('suspend',{locked:true})
  mock.runtime.setObstructed(false)
  assert.equal(visible(first.child),false)
  await mock.call('suspend',{locked:false})
  assert.equal(visible(first.child),true)
  assert.equal(visible(second.child),false)
  await mock.call('close',second.id)
  assert.equal(visible(first.child),true)
  await mock.call('close',first.id)
})

test('Windows bridge never forwards arbitrary native error contents or credentials', async () => {
  const mock = await bridge()
  for (const code of ['password=temporary-test-secret', 'rdp-disconnected-1\nsecret', 'rdp-disconnected-2147483648', { password: request.password }]) {
    const { id, child } = await mock.connect()
    assert.equal(child.args.length, 0)
    assert.equal(child.writes[0].password, request.password)
    mock.native(child, { type: 'state', state: 'error', code, message: request.password, credentials: { password: request.password } })
    const error = mock.events.find(event => event.id === id && event.state === 'error')
    assert.equal(error.code, 'native-error')
    assert.equal(error.message, '原生 RDP 连接失败。')
  }
  assert.doesNotMatch(JSON.stringify(mock.events), /temporary-test-secret|credentials/)
})

test('moving the Windows parent recomputes physical child bounds at the new display scale', async () => {
  const mock = await bridge(), { child } = await mock.connect()
  assert.deepEqual(child.writes.at(-1).rect, { x: 10, y: 48, width: 800, height: 600 })
  const before = child.writes.length
  mock.window.emit('move')
  assert.equal(child.writes.length, before)
  mock.setScale(1.5); mock.window.emit('move')
  assert.deepEqual(child.writes.at(-1).rect, { x: 15, y: 72, width: 1200, height: 900 })
  mock.setScale(2); mock.window.emit('moved')
  assert.deepEqual(child.writes.at(-1).rect, { x: 20, y: 96, width: 1600, height: 1200 })
})

test('Windows metrics preserve raw values and request status without declaring negotiated capabilities', async () => {
  const mock = await bridge(), { id, child } = await mock.connect()
  const metrics = { engine: 'mstscax', udp: null, qualityLevel: 2, rttRaw: 400, bandwidthRaw: 1000000, urcpRequested: true, hardwareDecodeRequested: false }
  mock.native(child, { type: 'metrics', ...metrics, password: request.password })
  const observed = mock.events.find(event => event.id === id && event.type === 'metrics')
  assert.deepEqual(observed.metrics, metrics)
  assert.equal(observed.metrics.udpNegotiated, undefined)
  assert.equal(observed.metrics.rttMs, undefined)
  assert.equal(observed.metrics.bandwidthKbps, undefined)
  assert.equal(observed.metrics.decoder, undefined)
})

test('suspension and close keep native windows hidden and ignore late helper output', async () => {
  const mock = await bridge(), { id, child } = await mock.connect()
  await mock.call('suspend', { locked: true })
  assert.equal(child.writes.at(-1).visible, false)
  assert.ok(child.writes.some(packet => packet.type === 'release-input'))
  mock.setScale(1.5); mock.window.emit('move')
  assert.equal(child.writes.at(-1).visible, false)
  assert.equal(child.writes.at(-1).focused, false)
  await mock.call('close', id)
  assert.equal(child.writes.at(-1).type, 'disconnect')
  assert.equal(child.stdin.destroyed, true)
  const before = copy(mock.events)
  mock.native(child, { type: 'state', state: 'error', code: 'rdp-disconnected-2825', message: request.password })
  mock.window.emit('moved')
  assert.deepEqual(mock.events, before)
  assert.doesNotMatch(JSON.stringify(mock.events), /temporary-test-secret/)
})

test('application accelerators follow actual remote capture and release without leaking native events into frames', async () => {
  const mock = await bridge(), { id, child } = await mock.connect()
  mock.native(child, { type: 'state', state: 'connected' })
  assert.equal(mock.menuRouting.at(-1), false)
  mock.native(child, { type: 'input-captured' })
  assert.equal(mock.menuRouting.at(-1), true)
  assert.equal(mock.events.some(event => event.type === 'input-captured'), false)
  mock.native(child, { type: 'input-released' })
  assert.equal(mock.menuRouting.at(-1), false)
  assert.equal(mock.events.at(-1).type, 'input-released')
  await assert.rejects(mock.call('clipboard', { id, action: 'shell' }), /invalid-clipboard-action/)
  mock.native(child, { type: 'input-captured' })
  await mock.call('close', id)
  assert.equal(mock.menuRouting.at(-1), false)
  assert.ok(child.writes.some(packet => packet.type === 'clipboard-enable' && packet.enabled === false))
})

test('quitting waits for native helpers to stop before clipboard cleanup and final application exit', async () => {
  const mock = await bridge(), { child } = await mock.connect()
  let prevented = false
  mock.app.emit('before-quit', { preventDefault() { prevented = true } })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(prevented, true)
  assert.equal(child.stdin.destroyed, true)
  assert.equal(mock.quitCount(), 0)
  child.exitCode = 0; child.emit('exit', 0); child.emit('close', 0)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(mock.quitCount(), 1)
})

test('main-owned obstruction overrides renderer presentation and blocks native input until dismissed',async()=>{
 const mock=await bridge(),connection=await mock.connect()
 mock.native(connection.child,{type:'state',state:'connected'})
 mock.runtime.setObstructed(true)
 await mock.call('bounds',{id:connection.id,rect:{x:10,y:48,width:800,height:600},visible:true,focused:true})
 assert.equal(connection.child.writes.filter(x=>x.type==='bounds').at(-1).visible,false)
 const before=connection.child.writes.filter(x=>x.type==='key').length
 await mock.call('input',{id:connection.id,kind:'key',scanCode:30,down:true,extended:false})
 assert.equal(connection.child.writes.filter(x=>x.type==='key').length,before)
 mock.runtime.setObstructed(false)
 assert.equal(connection.child.writes.filter(x=>x.type==='bounds').at(-1).visible,true)
 await mock.call('close',connection.id)
})

test('Windows display diagnostics preserve native desktop and viewport pixel dimensions',async()=>{
 const mock=await bridge(),connection=await mock.connect()
 mock.setScale(1.5);mock.window.emit('move')
 assert.deepEqual(connection.child.writes.filter(packet=>packet.type==='bounds').at(-1).rect,{x:15,y:72,width:1200,height:900})
 mock.native(connection.child,{type:'metrics',desktopWidth:1200,desktopHeight:900,viewportWidth:1200,viewportHeight:900,requestedDesktopWidth:1600,requestedDesktopHeight:1200,displayUpdateAccepted:false,password:'must-not-forward'})
 const metrics=mock.events.filter(event=>event.type==='metrics').at(-1).metrics
 assert.deepEqual(metrics,{desktopWidth:1200,desktopHeight:900,viewportWidth:1200,viewportHeight:900,requestedDesktopWidth:1600,requestedDesktopHeight:1200,displayUpdateAccepted:false})
 await mock.call('close',connection.id)
})


test('lock/unlock keeps the latest high-DPI bounds but never restores stale input capture',async()=>{
 const mock=await bridge(),{id,child}=await mock.connect()
 mock.native(child,{type:'state',state:'connected'});mock.native(child,{type:'input-captured'})
 assert.equal(mock.menuRouting.at(-1),true)
 await mock.call('suspend',{locked:true})
 await mock.call('bounds',{id,rect:{x:10,y:48,width:900,height:620},visible:true,focused:true})
 mock.native(child,{type:'input-captured'}) // a delayed notification before locking
 mock.setScale(1.5);mock.window.emit('move')
 assert.equal(child.writes.filter(packet=>packet.type==='bounds').at(-1).visible,false)
 await mock.call('suspend',{locked:false})
 assert.deepEqual(child.writes.filter(packet=>packet.type==='bounds').at(-1).rect,{x:15,y:72,width:1350,height:930})
 assert.equal(child.writes.filter(packet=>packet.type==='bounds').at(-1).visible,true)
 assert.equal(mock.menuRouting.at(-1),false)
 mock.native(child,{type:'input-captured'});assert.equal(mock.menuRouting.at(-1),true)
 mock.native(child,{type:'input-capture-lost'});assert.equal(mock.menuRouting.at(-1),false)
 assert.equal(mock.events.filter(event=>event.type==='input-released').length,0)
 await mock.call('close',id)
})

test('tab activation waits for fresh geometry and late background events cannot reclaim input',async()=>{
 const mock=await bridge(),a=await mock.connect(),b=await mock.connect()
 await mock.call('activate',a.id)
 assert.equal(a.child.writes.filter(packet=>packet.type==='bounds').at(-1).visible,false)
 await mock.call('bounds',{id:a.id,rect:{x:10,y:48,width:800,height:600},visible:true,focused:true})
 mock.native(a.child,{type:'state',state:'connected'});mock.native(a.child,{type:'input-captured'})
 assert.equal(mock.menuRouting.at(-1),true)
 await mock.call('activate',b.id)
 assert.equal(a.child.writes.filter(packet=>packet.type==='bounds').at(-1).visible,false);assert.equal(b.child.writes.filter(packet=>packet.type==='bounds').at(-1).visible,false)
 await mock.call('bounds',{id:a.id,rect:{x:10,y:48,width:800,height:600},visible:true,focused:true})
 mock.native(a.child,{type:'input-captured'})
 assert.equal(a.child.writes.filter(packet=>packet.type==='bounds').at(-1).visible,false);assert.equal(mock.menuRouting.at(-1),false)
 mock.setContent([1920,1080]);mock.setScale(1.25)
 await mock.call('bounds',{id:b.id,rect:{x:10,y:48,width:1900,height:1020},visible:true,focused:true})
 assert.deepEqual(b.child.writes.filter(packet=>packet.type==='bounds').at(-1).rect,{x:13,y:60,width:2375,height:1275})
 assert.equal(b.child.writes.filter(packet=>packet.type==='bounds').at(-1).visible,true)
 await mock.call('close',a.id);await mock.call('close',b.id)
})

test('minimize and window blur release routing; Windows verifies native child focus itself',async()=>{
 const mock=await bridge(),{id,child}=await mock.connect()
 mock.native(child,{type:'state',state:'connected'});mock.native(child,{type:'input-captured'})
 mock.setFocused(false);mock.window.emit('blur')
 assert(child.writes.some(packet=>packet.type==='sync-focus'))
 assert.equal(mock.menuRouting.at(-1),false)
 mock.native(child,{type:'input-capture-lost'});assert.equal(mock.menuRouting.at(-1),false)
 mock.setFocused(true);mock.native(child,{type:'input-captured'});assert.equal(mock.menuRouting.at(-1),true)
 mock.setMinimized(true);mock.window.emit('minimize')
 mock.native(child,{type:'input-captured'})
 assert.equal(mock.menuRouting.at(-1),false)
 mock.setMinimized(false);mock.window.emit('restore')
 assert.equal(child.writes.filter(packet=>packet.type==='bounds').at(-1).visible,true)
 assert.equal(mock.menuRouting.at(-1),false)
 await mock.call('close',id)
})

test('toolbar focus leaves repaint to the Windows host and restore refreshes only the selected desktop', async () => {
  const mock = await bridge(), a = await mock.connect(), b = await mock.connect()
  const view = { id: b.id, rect: { x: 10, y: 48, width: 800, height: 600 }, visible: true, focused: false,
    overlays: [{ x: 8, y: 8, width: 550, height: 44 }] }
  await mock.call('bounds', view)
  const latest = child => child.writes.filter(packet => packet.type === 'bounds').at(-1)
  mock.setFocused(false); mock.window.emit('blur')
  assert.equal(latest(b.child).visible, true)
  assert.equal(latest(b.child).repaint, undefined)
  mock.setFocused(true); mock.window.emit('focus')
  for (const event of ['focus', 'restore']) {
    if (event === 'restore') {
      mock.setMinimized(true); mock.window.emit('minimize')
      assert.equal(latest(b.child).visible, false)
      mock.setMinimized(false); mock.window.emit('restore')
    }
    assert.equal(latest(a.child).visible, false)
    assert.equal(latest(a.child).repaint, undefined)
    assert.equal(latest(b.child).repaint, event === 'restore' ? true : undefined)
    assert.deepEqual(latest(b.child).rect, view.rect)
    assert.deepEqual(latest(b.child).overlays, view.overlays)
  }
  await mock.call('close', a.id); await mock.call('close', b.id)
})

test('the connecting overlay covers the full physical viewport without blocking ActiveX startup', async () => {
  const mock = await bridge(), { id, child } = await mock.connect()
  const rect = { x: 11, y: 49, width: 801, height: 603 }
  const layout = () => child.writes.filter(packet => packet.type === 'bounds').at(-1)
  await mock.call('bounds', { id, visible: true, focused: false, rect, overlays: [{ ...rect, x: 0, y: 0 }] })
  for (const scale of [1, 1.25, 1.5, 2]) {
    mock.setScale(scale); mock.window.emit('move')
    assert.equal(layout().visible, true)
    assert.equal(layout().focused, true)
    assert.deepEqual(layout().overlays, [{ x: 0, y: 0, width: layout().rect.width, height: layout().rect.height }])
  }
  mock.native(child, { type: 'state', state: 'connecting', code: 'authenticating' })
  assert.equal(mock.events.at(-1).code, 'authenticating')
  mock.native(child, { type: 'state', state: 'connected' })
  await mock.call('bounds', { id, visible: true, focused: false, rect, overlays: [] })
  assert.equal(layout().overlays, undefined)
})

test('floating controls clip local input regions at display DPI without changing desktop bounds', async () => {
  const mock = await bridge(), { id, child } = await mock.connect()
  mock.setScale(1.25)
  const view = { id, visible: true, focused: false, rect: { x: 10, y: 48, width: 800, height: 600 } }
  const layout = () => child.writes.filter(packet => packet.type === 'bounds').at(-1)
  await mock.call('bounds', { ...view, overlays: [{ x: 7, y: 7, width: 550, height: 44 }, { x: 510, y: 60, width: 310, height: 700 }] })
  assert.deepEqual(layout().overlays, [{ x: 8, y: 8, width: 688, height: 56 }, { x: 637, y: 75, width: 363, height: 675 }])
  assert.equal(layout().repaint, undefined)
  assert.deepEqual(layout().rect, { x: 13, y: 60, width: 1000, height: 750 })
  await mock.call('bounds', { ...view, overlays: [] })
  assert.equal(layout().overlays, undefined)
  assert.equal(layout().repaint, undefined)
  assert.equal(layout().visible, true)
  assert.equal(layout().rect.width, 1000)
})

test('Windows full screen belongs to the visible RDP session and restores on close', async () => {
  const mock = await bridge(), {id, child} = await mock.connect()
  mock.native(child,{type:'state',state:'connected'})
  await mock.call('bounds',{id,rect:{x:0,y:48,width:800,height:600},visible:true,focused:true})
  await mock.call('command',{id,action:'fullscreen'})
  assert.equal(mock.window.isFullScreen(),true)
  assert.deepEqual(mock.events.at(-1),{id,type:'fullscreen',enabled:true})
  mock.window.setFullScreen(false)
  assert.deepEqual(mock.events.at(-1),{id,type:'fullscreen',enabled:false})
  await mock.call('command',{id,action:'fullscreen'})
  await mock.call('close',id)
  assert.equal(mock.window.isFullScreen(),false)
})

test('a session opened in an already fullscreen window inherits the layout', async () => {
  const mock = await bridge()
  mock.window.setFullScreen(true)
  const {id, child} = await mock.connect()
  mock.native(child,{type:'state',state:'connected'})
  await mock.call('bounds',{id,rect:{x:0,y:0,width:800,height:600},visible:true,focused:true})
  assert.ok(mock.events.some(event=>event.id===id && event.type==='fullscreen' && event.enabled))
  await mock.call('close',id)
  assert.equal(mock.window.isFullScreen(),true)
})

test('RDP port settings use the live native endpoint and cannot target a hidden session', async () => {
  const mock=await bridge(), {id,child}=await mock.connect()
  assert.throws(()=>mock.runtime.invoke('connected-port',id))
  mock.native(child,{type:'state',state:'connected'})
  assert.equal(mock.runtime.invoke('connected-port',id),request.port)
  assert.throws(()=>mock.runtime.invoke('connect-gateway',{}),/invalid-rdp-method/)
  await mock.call('command',{id,action:'ctrl-alt-del'})
  assert.ok(child.writes.some(packet=>packet.type==='key'&&packet.action==='ctrl-alt-del'))
  await mock.call('bounds',{id,visible:false,focused:false,rect:{x:0,y:0,width:1,height:1}})
  assert.throws(()=>mock.runtime.invoke('connected-port',id))
  await mock.call('close',id)
})

test('returning from another Windows app rechecks native focus and delivers one paste after sync',async()=>{
  const mock=await bridge(),{id,child}=await mock.connect()
  mock.native(child,{type:'state',state:'connected'})
  mock.native(child,{type:'input-captured'})
  mock.setFocused(false);mock.window.emit('blur')
  mock.native(child,{type:'input-capture-lost'})
  const start=child.writes.length
  mock.setFocused(true);mock.window.emit('focus')
  assert(child.writes.slice(start).some(packet=>packet.type==='sync-focus'))
  assert.equal(mock.menuRouting.at(-1),false)
  mock.native(child,{type:'input-captured'})
  mock.native(child,{type:'clipboard-intent',direction:'to-remote'})
  await new Promise(resolve=>setTimeout(resolve,10))
  const sync=child.writes.slice(start).find(packet=>packet.type==='clipboard-sync')
  assert.equal(sync?.direction,'to-remote')
  const pastes=()=>child.writes.filter(packet=>packet.type==='key'&&packet.action==='paste')
  assert.equal(pastes().length,0)
  mock.native(child,{...sync,success:true})
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(pastes().length,1)
  await mock.call('close',id)
})
