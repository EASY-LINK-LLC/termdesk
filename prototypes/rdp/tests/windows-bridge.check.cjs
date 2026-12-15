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
  const handlers = new Map(), events = [], children = [], timers = new Set(), menuRouting = [], throttling = []
  let window, scale = 1, quits = 0, minimized = false, focused = true, content = [1000, 700]
  class FakeWindow extends EventEmitter {
    constructor() {
      super(); window = this
      this.webContents = new EventEmitter()
      Object.assign(this.webContents, {
        mainFrame: { url: pathToFileURL(join(root, '.generated/renderer/index.html')).href },
        isDestroyed: () => false,
        send: (_name, value) => events.push(copy(value)),
        setWindowOpenHandler: handler => { this.openHandler = handler }
      })
      this.webContents.setIgnoreMenuShortcuts = value => menuRouting.push(value)
      this.webContents.getBackgroundThrottling = () => throttling.at(-1) ?? true
      this.webContents.setBackgroundThrottling = value => throttling.push(value)
      this.throttling = throttling
    }
    isDestroyed() { return false }
    isFullScreen() { return this.fullscreen === true }
    setFullScreen(value) { this.fullscreen = value; this.emit(value ? 'enter-full-screen' : 'leave-full-screen') }
    isMinimized() { return minimized }
    isFocused() { return focused }
    focus() { focused = true }
    getBounds() { return { x: 0, y: 0, width: 1000, height: 700 } }
    getContentBounds() { return this.getBounds() }
    isVisible() { return !minimized }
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
  return { call, connect, native, events, window, app, screen, timers, runtime:sandbox.runtime, menuRouting, quitCount: () => quits, setScale: value => { scale = value }, setMinimized: value => { minimized = value }, setFocused: value => { focused = value }, setContent: value => { content = value } }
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

test('a Windows tab switch sends a single hide at the last real size, even with late hidden layouts', async () => {
  const mock = await bridge(), {id, child} = await mock.connect()
  mock.native(child, {type:'state',state:'connected'})
  const rect = {x:10,y:48,width:800,height:600}
  const hidden = {id,rect:{x:0,y:0,width:1,height:1},visible:false,focused:false}
  const start = child.writes.length
  await mock.call('bounds',hidden)
  await mock.call('bounds',hidden)
  await mock.call('activate',null)
  mock.setScale(1.5)
  mock.window.emit('move')
  await mock.call('activate',id)
  const layouts = () => child.writes.slice(start).filter(p=>p.type==='bounds')
  assert.deepEqual(layouts(),[{type:'bounds',rect,visible:false,focused:false}])
  await mock.call('bounds',{id,rect,visible:true,focused:false})
  assert.deepEqual(layouts().map(p=>p.visible),[false,true])
  assert.deepEqual(layouts()[1].rect,{x:15,y:72,width:1200,height:900})
  assert.equal(layouts()[1].displayWidth,800)
  await mock.call('close',id)
})

test('late presentation cannot show an unselected RDP session or bypass lock and obstruction', async () => {
  const mock = await bridge(), first = await mock.connect(), second = await mock.connect()
  const show = id => mock.call('bounds',{id,rect:{x:10,y:48,width:800,height:600},visible:true,focused:true})
  const visible = child => child.writes.filter(packet=>packet.type==='bounds').at(-1).visible
  assert.equal(visible(first.child),false)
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

test('an old Windows tab cannot seed the next viewport or block input after a resize', async () => {
  const mock = await bridge(), a = await mock.connect()
  mock.native(a.child,{type:'state',state:'connected'})
  await mock.call('activate',null)
  const b = await mock.connect()
  mock.native(b.child,{type:'state',state:'connected'})
  await mock.call('activate',b.id)
  mock.setContent([1250,850])
  const view = {id:a.id,visible:true,focused:true,floating:true,rect:{x:10,y:48,width:800,height:600}}
  const start = a.child.writes.length
  await mock.call('bounds',{...view,modal:true,overlays:[{x:100,y:100,width:350,height:220}]})
  assert.equal(a.child.writes.slice(start).some(p=>p.type==='input-blocked'),false)
  await mock.call('activate',a.id)
  await mock.call('bounds',{...view,windowFrame:{width:1000,height:700,fullscreen:false}})
  assert.equal(a.child.writes.filter(p=>p.type==='bounds').at(-1).visible,false)
  const rect = {x:10,y:48,width:1050,height:750}
  await mock.call('bounds',{...view,rect,windowFrame:{width:1250,height:850,fullscreen:false}})
  const shown = a.child.writes.slice(start).filter(p=>p.type==='bounds'&&p.visible)
  assert.deepEqual(shown.map(p=>p.rect),[rect])
  assert.equal(shown[0].displayWidth,1050)
  await mock.call('close',a.id)
  await mock.call('close',b.id)
})

test('a late hide after disconnect is harmless, while an unknown show is rejected', async () => {
  const mock = await bridge(), {id,child} = await mock.connect()
  mock.native(child,{type:'state',state:'closed'})
  const before = child.writes.length
  const request = {id,visible:false,focused:false,rect:{x:0,y:0,width:1,height:1}}
  await mock.call('bounds',request)
  assert.throws(()=>mock.call('bounds',{...request,visible:true}), /unknown-session/)
  assert.equal(child.writes.length,before)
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

test('main-owned obstruction blocks input without hiding a connected Windows desktop',async()=>{
 const mock=await bridge(),connection=await mock.connect()
 mock.native(connection.child,{type:'state',state:'connected'})
 mock.runtime.setObstructed(true)
 await mock.call('bounds',{id:connection.id,rect:{x:10,y:48,width:800,height:600},visible:true,focused:true})
 assert.equal(connection.child.writes.filter(x=>x.type==='bounds').at(-1).visible,true)
 assert.equal(connection.child.writes.filter(x=>x.type==='input-blocked').at(-1).blocked,true)
 const before=connection.child.writes.filter(x=>x.type==='key').length
 await mock.call('input',{id:connection.id,kind:'key',scanCode:30,down:true,extended:false})
 assert.equal(connection.child.writes.filter(x=>x.type==='key').length,before)
 mock.runtime.setObstructed(false)
 assert.equal(connection.child.writes.filter(x=>x.type==='input-blocked').at(-1).blocked,false)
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
 mock.setContent([1100,720])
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

test('owned desktop retains input and activity while focused, and stays visible when another app takes focus', async () => {
  const mock=await bridge(), {id,child}=await mock.connect()
  mock.native(child,{type:'state',state:'connected'})
  const start=child.writes.length
  mock.setFocused(false);mock.window.emit('blur')
  mock.native(child,{type:'desktop-focus',focused:true})
  mock.native(child,{type:'input-captured'})
  mock.native(child,{type:'activity'})
  assert.equal(mock.menuRouting.at(-1),true)
  assert.equal(mock.events.filter(e=>e.type==='activity').length,1)
  await mock.call('release-input',id)
  await mock.call('command',{id,action:'ctrl-alt-del'})
  mock.native(child,{type:'desktop-focus',focused:false})
  mock.native(child,{type:'activity'})
  await mock.call('command',{id,action:'ctrl-alt-del'})
  assert.equal(mock.menuRouting.at(-1),false)
  assert.equal(mock.events.filter(e=>e.type==='activity').length,1)
  assert.equal(child.writes.slice(start).filter(p=>p.type==='key').length,1)
  assert.equal(child.writes.slice(start).some(p=>p.type==='bounds'||p.type==='suspend'),false)
  assert.equal(mock.events.some(e=>e.type==='desktop-focus'),false)
  await mock.call('close',id)
})

test('owner motion uses a coordinate-free signal, hidden windows stay hidden until restored',async()=>{
  const mock=await bridge(), {id,child}=await mock.connect()
  mock.native(child,{type:'state',state:'connected'})
  const start=child.writes.length
  mock.window.getContentBounds=()=>({x:-1250,y:35,width:1000,height:700})
  mock.window.emit('move');mock.window.emit('moved')
  assert.deepEqual(child.writes.slice(start),[{type:'position'}])
  mock.window.emit('hide')
  mock.window.getContentBounds=()=>({x:0,y:35,width:1000,height:700})
  mock.window.emit('move');mock.screen.emit('display-metrics-changed')
  mock.native(child,{type:'desktop-focus',focused:true})
  mock.native(child,{type:'input-captured'})
  assert.equal(mock.menuRouting.at(-1),false)
  assert.deepEqual(child.writes.slice(start).filter(p=>p.type==='bounds').map(p=>p.visible),[false])
  mock.window.emit('show')
  assert.deepEqual(child.writes.slice(start).filter(p=>p.type==='bounds').map(p=>p.visible),[false,true])
  await mock.call('close',id)
})

test('Windows keeps presenting on blur and restores the previous throttle policy only when hidden', async () => {
  const mock = await bridge(), {id, child} = await mock.connect()
  const policy = mock.window.throttling
  assert.deepEqual(policy,[])
  mock.native(child,{type:'state',state:'connected'})
  assert.deepEqual(policy,[false])
  const start = child.writes.length
  mock.setFocused(false)
  mock.window.emit('blur')
  mock.native(child,{type:'input-capture-lost'})
  mock.runtime.setObstructed(true)
  mock.runtime.setObstructed(false)
  assert.deepEqual(policy,[false])
  assert.equal(child.writes.slice(start).some(x=>x.type==='bounds'||x.type==='suspend'),false)
  mock.setMinimized(true);mock.window.emit('minimize')
  mock.setMinimized(false);mock.window.emit('restore')
  assert.deepEqual(policy,[false,true,false])
  mock.runtime.setSuspended(true);mock.runtime.setSuspended(false)
  assert.deepEqual(policy,[false,true,false,true,false])
  await mock.call('activate',null)
  assert.equal(policy.at(-1),true)
  await mock.call('activate',id)
  assert.equal(policy.at(-1),true)
  await mock.call('bounds',{id,visible:true,focused:false,rect:{x:10,y:48,width:800,height:600}})
  assert.equal(policy.at(-1),false)
  mock.native(child,{type:'state',state:'closed'})
  assert.equal(policy.at(-1),true)
})

test('a workspace already drawing in the background retains its policy on disconnect', async () => {
  const mock=await bridge()
  mock.window.webContents.getBackgroundThrottling=()=>false
  const {id,child}=await mock.connect()
  mock.native(child,{type:'state',state:'connected'})
  await mock.call('close',id)
  assert.deepEqual(mock.window.throttling,[])
})

test('switching between two Windows workspaces only synchronizes input, never the desktop', async () => {
  const windows = await Promise.all([bridge(), bridge()])
  const views = await Promise.all(windows.map(async mock => {
    const {id, child} = await mock.connect()
    mock.native(child, {type:'state',state:'connected'})
    const view = {id, rect:{x:10,y:48,width:800,height:600},visible:true,focused:false,floating:true,overlays:[]}
    await mock.call('bounds',view)
    return {mock, child, view, start:child.writes.length}
  }))
  for (let i=0; i<100; i++) {
    for (const [index, {mock,view}] of views.entries()) {
      const focused = index === i % 2
      mock.setFocused(focused)
      mock.window.emit(focused ? 'focus' : 'blur')
      mock.runtime.setSuspended(false)
      mock.screen.emit('display-metrics-changed')
      mock.window.emit('move')
      await mock.call('bounds',{...view,focused})
    }
  }
  for (const {mock,child,view,start} of views) {
    assert.deepEqual(child.writes.slice(start).map(p=>p.type),Array(100).fill('sync-focus'))
    assert.deepEqual(mock.window.throttling,[false])
    assert.equal(child.writes.filter(p=>p.type==='connect').length,1)
    assert.equal(child.writes.filter(p=>p.type==='bounds').at(-1).visible,true)
    await mock.call('close',view.id)
  }
})

test('local actions, transient zero sizes and modal dialogs preserve fullscreen and the active desktop', async () => {
  const mock = await bridge(), {id,child} = await mock.connect()
  mock.native(child,{type:'state',state:'connected'})
  const view = {id,rect:{x:10,y:48,width:800,height:600},visible:true,focused:false,floating:true,overlays:[]}
  await mock.call('bounds', view)
  await mock.call('command',{id,action:'fullscreen'})
  const start = child.writes.length, events = mock.events.length
  mock.runtime.setObstructed(true)
  mock.runtime.setObstructed(false)
  mock.setContent([0,0])
  await mock.call('bounds',view)
  mock.setContent([1000,700])
  await mock.call('bounds',{...view,rect:{...view.rect,width:0}})
  await mock.call('bounds',view)
  await mock.call('command',{id,action:'ctrl-alt-del'})
  assert.equal(mock.window.isFullScreen(),true)
  assert.equal(mock.events.slice(events).some(e=>e.type==='fullscreen'),false)
  assert.deepEqual(child.writes.slice(start).map(p=>p.type),['input-blocked','input-blocked','key'])
  mock.setMinimized(true); mock.window.emit('minimize')
  mock.setMinimized(false); mock.window.emit('restore')
  const surfaces = child.writes.slice(start).filter(p=>p.type==='bounds')
  assert.deepEqual(surfaces.map(p=>p.visible),[false,true])
  assert.ok(surfaces.every(p=>!p.repaint))
  await mock.call('close',id)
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
    assert.equal(layout().startupCovered, true)
    assert.equal(layout().overlays, undefined)
  }
  mock.native(child, { type: 'state', state: 'connecting', code: 'authenticating' })
  assert.equal(mock.events.at(-1).code, 'authenticating')
  mock.native(child, { type: 'state', state: 'connected' })
  // Uncover on login even if the renderer hasn't presented its toolbar yet.
  assert.equal(layout().startupCovered, undefined)
  const count = child.writes.length
  await mock.call('bounds', { id, visible: true, focused: false, rect, overlays: [] })
  assert.equal(child.writes.length, count)
  assert.equal(layout().startupCovered, undefined)
})

test('toolbar and diagnostics only shape their owned window, with no desktop bounds or repaint packets', async () => {
  const mock = await bridge(), { id, child } = await mock.connect()
  const parent = mock.window
  const params = { url:'about:blank', frameName:'termdesk-rdp-controls', features:'' }
  assert.equal(parent.openHandler(params).action, 'deny')
  mock.native(child, {type:'state', state:'connected'})
  assert.equal(parent.openHandler({...params, url:'https://example.invalid'}).action, 'deny')
  assert.equal(parent.openHandler({...params, features:'width=999'}).action, 'deny')
  assert.equal(parent.openHandler({...params, frameName:'other'}).action, 'deny')
  const opened = parent.openHandler(params)
  assert.equal(opened.action, 'allow')
  assert.equal(opened.overrideBrowserWindowOptions.parent, parent)
  assert.equal(opened.overrideBrowserWindowOptions.focusable, false)
  let visible = false, destroyed = false, focusable = false, shape, bounds = {}, shapeChanges = 0
  const popup = Object.assign(new EventEmitter(), {
    webContents:Object.assign(new EventEmitter(), {setWindowOpenHandler(handler) { this.open = handler }}),
    isDestroyed:()=>destroyed, isVisible:()=>visible, getBounds:()=>bounds,
    setFocusable(value) { focusable=value }, isFocused:()=>focusable, show() { visible=true },
    setBounds(value) { bounds=copy(value) }, setMenu() {},
    setShape(value) { assert.ok(value.length); shape=copy(value); shapeChanges++ },
    showInactive() { visible=true }, hide() { visible=false },
    destroy() { destroyed=true; this.emit('closed') }
  })
  parent.webContents.emit('did-create-window', popup)
  assert.equal(popup.webContents.open(params).action, 'deny')
  assert.equal(parent.openHandler(params).action, 'deny')
  const rect = { x:10, y:48, width:800, height:600 }
  const layout = overlays => mock.call('bounds', {id,visible:true,focused:false,floating:true,rect,overlays})
  const bar = {x:120,y:8,width:670,height:44}, diagnostics = {x:540,y:60,width:250,height:300}
  mock.setScale(1.5)
  parent.emit('move')
  await layout([bar])
  assert.equal(child.writes.filter(v=>v.type==='bounds').at(-1).overlays, undefined)
  assert.equal(visible,true)
  assert.deepEqual(bounds,parent.getContentBounds())
  const count = child.writes.length, routes = mock.menuRouting.length
  for(let i=0;i<100;i++) {
    await layout([])
    assert.equal(visible,false)
    await layout([bar])
    assert.equal(visible,true)
    assert.deepEqual(shape,[bar])
  }
  assert.equal(shapeChanges,1)
  await layout([bar, diagnostics])
  assert.equal(shapeChanges,2)
  assert.deepEqual(shape,[bar,diagnostics])
  assert.equal(mock.menuRouting.length,routes)
  const dialog = {x:255,y:236,width:490,height:228}
  const modalLayout = {id,visible:true,focused:false,floating:true,modal:true,rect,overlays:[bar,diagnostics,dialog]}
  await mock.call('bounds',modalLayout)
  await mock.call('bounds',modalLayout)
  assert.equal(focusable,true)
  assert.deepEqual(shape,[bar,diagnostics,dialog])
  assert.equal(shape.some(box=>box.width===1000 && box.height===700),false)
  mock.native(child,{type:'input-captured'})
  assert.equal(mock.menuRouting.at(-1),false)
  await mock.call('command',{id,action:'ctrl-alt-del'})
  await layout([bar])
  assert.equal(focusable,false)
  const shapesBeforeMove = shapeChanges
  parent.getContentBounds=()=>({x:-400,y:250,width:1000,height:700})
  parent.emit('move')
  assert.deepEqual(bounds,parent.getContentBounds())
  assert.equal(shapeChanges,shapesBeforeMove)
  assert.deepEqual(child.writes.slice(count),[
    {type:'input-blocked',blocked:true},{type:'input-blocked',blocked:false},{type:'position'}
  ])
  mock.runtime.setObstructed(true)
  assert.equal(visible,false)
  assert.equal(child.writes.filter(v=>v.type==='bounds').at(-1).visible,true)
  mock.runtime.setObstructed(false)
  assert.equal(visible,true)
  mock.setMinimized(true);parent.emit('minimize')
  assert.equal(visible,false)
  mock.setMinimized(false);parent.emit('restore')
  assert.equal(visible,true)
  mock.setScale(2)
  mock.screen.emit('display-metrics-changed')
  assert.equal(shapeChanges,shapesBeforeMove+1)
  assert.deepEqual(shape,[bar])
  mock.runtime.setSuspended(true)
  assert.equal(visible,false)
  assert.equal(parent.openHandler(params).action,'deny')
  mock.runtime.setSuspended(false)
  await mock.call('activate', null)
  await layout([bar])
  assert.equal(visible,false)
  await mock.call('close',id)
  child.kill()
  await mock.runtime.dispose()
  assert.equal(destroyed,true)
})

test('a missing popup never clips a connected desktop and only a logical resize changes server pixels', async () => {
  const mock = await bridge(), {id,child} = await mock.connect()
  mock.native(child,{type:'state',state:'connected'})
  const rect = {x:10,y:48,width:800,height:600}
  const view = {id,visible:true,focused:false,rect}
  const start = child.writes.length
  await mock.call('bounds',{...view,overlays:[{x:0,y:0,width:800,height:600}]})
  await mock.call('bounds',{...view,overlays:[{x:7,y:7,width:550,height:44}]})
  await mock.call('bounds',{...view,overlays:[]})
  assert.equal(child.writes.length,start)
  mock.setScale(1.25); mock.window.emit('move')
  mock.screen.emit('display-metrics-changed')
  await mock.call('bounds',{...view,rect:{...rect,x:20}})
  mock.setContent([1100,740])
  await mock.call('bounds',{...view,rect:{...rect,width:900,height:640}})
  const layouts = child.writes.slice(start)
  assert.deepEqual(layouts.map(p=>[p.rect.width,p.rect.height]),[[1000,750],[1125,800]])
  assert.deepEqual(layouts.map(p=>[p.displayWidth,p.displayHeight]),[[800,600],[1125,800]])
  await mock.call('close',id)
})

test('only a real window resize can replace live desktop geometry, even across late layout events', async () => {
  const mock = await bridge(), {id,child} = await mock.connect()
  mock.native(child,{type:'state',state:'connected'})
  const rect = {x:10,y:48,width:800,height:600}
  const frame = {width:1000,height:700,fullscreen:false}
  const layout = (r,f=frame) => mock.call('bounds',{id,visible:true,focused:false,floating:true,overlays:[],rect:r,windowFrame:f})
  await layout(rect)
  const start = child.writes.length
  for (const dx of [8,1,77,0]) await layout({...rect,x:rect.x+dx,width:rect.width-dx,height:rect.height-dx})
  await layout({x:0,y:0,width:1,height:1})
  await layout({...rect,height:500},{...frame,height:600})
  await layout(rect)
  assert.equal(child.writes.length,start)
  mock.setContent([1100,780])
  await layout(rect) // old measurement queued just before the resize
  const next = {...frame,width:1100,height:780}
  const target = {...rect,width:900,height:680}
  await layout(target,next)
  await layout(rect)
  await layout({...target,height:679},next)
  assert.deepEqual(child.writes.slice(start).map(p=>p.rect),[target])
  assert.equal(child.writes.at(-1).displayHeight,680)
  await mock.call('close',id)
})

test('fullscreen layout at unchanged window size resizes the local surface only', async () => {
  const mock = await bridge(), {id,child} = await mock.connect()
  mock.native(child,{type:'state',state:'connected'})
  const frame = {width:1000,height:700,fullscreen:true}
  const view = {id,visible:true,focused:false,rect:{x:0,y:0,width:1000,height:700},windowFrame:frame}
  await mock.call('command',{id,action:'fullscreen'})
  await mock.call('bounds',view)
  const packet = child.writes.filter(p=>p.type==='bounds').at(-1)
  assert.deepEqual(packet.rect,view.rect)
  assert.deepEqual([packet.displayWidth,packet.displayHeight],[800,600])
  await mock.call('close',id)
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
