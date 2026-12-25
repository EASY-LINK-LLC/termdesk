import assert from 'node:assert/strict'
// Fixture-only DOM checks. Never launch Electron or read the system clipboard.
import { createServer } from 'vite'
import vue from '@vitejs/plugin-vue'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { join, resolve } from 'node:path'

const keyPairs = codes => codes.flatMap(code => [[code,true],[code,false]])
const project = fileURLToPath(new URL('../../../', import.meta.url))
const root = join(project, 'prototypes/rdp/renderer')
const playwrightLocation = process.env.TERMDESK_PLAYWRIGHT_MODULE || join(project, 'node_modules/playwright/index.mjs')
const { chromium } = await import(playwrightLocation.startsWith('file:') ? playwrightLocation : pathToFileURL(resolve(playwrightLocation)).href)
const executablePath = process.env.TERMDESK_CHROMIUM_EXECUTABLE || undefined
const server = await createServer({ configFile: false, root, base: './', plugins: [vue()], optimizeDeps: { include: ['reka-ui'] }, resolve: { alias: { '@renderer': join(project, 'src/renderer'), '@shared': join(project, 'src/shared') } }, server: { host: '127.0.0.1', port: 0 } })
let browser
try {
  await server.listen()
  browser = await chromium.launch({ headless: true, executablePath })
  for (const [platform, rendering] of [['darwin', 'frames'], ['win32', 'native']]) for (const width of [800, 1440]) {
    const page = await browser.newPage({ viewport: { width, height: 900 } })
    const errors = []; page.on('pageerror', error => errors.push(error.message))
    await page.addInitScript(({ platform, rendering }) => {
      const test = window.__rdpCheck = { inputs: [], requests: [], listeners: [], clipboardCalls: [], dropCalls: [], dragCalls: [], releases: [], bounds: [], order: [] }
      const emit = value => test.listeners.forEach(listener => listener(value)); test.emit = emit
      window.rdpPrototype = {
        info: async () => ({ platform, backend: 'fixture', rendering, available: true }),
        connect: async value => { test.requests.push(value); return { id: 'fixture-session' } },
        activate: async () => {}, bounds: async value => { test.bounds.push(value) }, close: async () => {},
        command: async ({id,action}) => {
          if(action==='fullscreen'){test.fullscreen=!test.fullscreen;emit({id,type:'fullscreen',enabled:test.fullscreen})}
          if(action.startsWith('smartcard-')) emit({id,type:'smartcard',status:action==='smartcard-on'?'starting':'stopping'})
        },
        suspend: async () => {}, onEvent: listener => { test.listeners.push(listener); return () => {} }, present: async () => {},
        input: async value => { test.inputs.push(value); test.order.push(`input:${value.scanCode}:${value.down}`) }, releaseInput: async id => { test.releases.push(id) },
        clipboard: async value => { test.clipboardCalls.push(value); test.order.push(`clipboard:${value.action}`); if (value.action === 'copy-intent') { await new Promise((resolve, reject) => { test.completeCopyIntent = fail => fail ? reject(new Error('fixture-copy-intent-failed')) : resolve() }); return }; emit({ id: value.id, type: 'clipboard-status', state: 'busy' }); await new Promise(resolve => { test.completeClipboard = () => { emit({ id: value.id, type: 'clipboard-status', state: 'ready' }); resolve() } }) },
        dropFiles: async (id, files) => { test.dropCalls.push({ id, files: files.map(file => ({ name: file.name, size: file.size })) }) },
        startFileDrag: id => { test.dragCalls.push(id) }
      }
    }, { platform, rendering })
    await page.goto(server.resolvedUrls.local[0])
    await page.locator('#rdp-host').fill('fixture.invalid')
    await page.locator('#rdp-connect').click()
    await page.locator('.rdp-state-panel').getByText('正在连接', { exact: true }).waitFor()
    await page.waitForFunction(() => window.__rdpCheck.bounds.at(-1)?.visible)
    const connectingBounds = await page.evaluate(() => window.__rdpCheck.bounds.at(-1))
    const { width: w, height: h } = connectingBounds.rect
    assert.ok(w > 300 && h > 200)
    if (rendering === 'native') {
      assert.deepEqual(connectingBounds.overlays, [{ x: 0, y: 0, width: w, height: h }])
      assert.equal(await page.locator('.rdp-state-panel').evaluate(panel =>
        getComputedStyle(panel).backgroundColor === getComputedStyle(document.body).backgroundColor &&
        getComputedStyle(panel).backgroundColor !== 'rgb(255, 255, 255)'), true)
      await page.evaluate(() => window.__rdpCheck.emit({ id: 'fixture-session', type: 'state', state: 'connecting', code: 'authenticating' }))
      if (width === 800) {
        await page.getByRole('button', { name: '显示 Windows 登录界面' }).click()
        await page.waitForFunction(() => window.__rdpCheck.bounds.at(-1)?.overlays?.length === 0)
      }
    } else assert.equal(connectingBounds.overlays, undefined)
    await page.evaluate(() => window.__rdpCheck.emit({ id: 'fixture-session', type: 'state', state: 'connected' }))
    await page.locator('.rdp-tab[data-state="connected"]').waitFor()
    if (rendering === 'native') await page.waitForFunction(() => {
      const latest = window.__rdpCheck.bounds.at(-1)
      return latest?.visible && latest.overlays?.length === 1 && latest.overlays[0].height < latest.rect.height
    })
    const viewport = page.locator('.rdp-native-viewport')
    const card = page.locator('.rdp-smartcard')
    if (platform === 'win32') assert.equal(await card.count(), 0)
    if (rendering === 'frames') {
      assert.equal(await card.innerText(), '共享智能卡')
      await card.click()
      assert.equal(await card.innerText(), '取消共享')
      await page.evaluate(() => window.__rdpCheck.emit({ id: 'fixture-session', type: 'smartcard', status: 'on' }))
      assert.equal(await card.innerText(), '关闭共享')
      assert.equal(await card.getAttribute('aria-pressed'), 'true')
      await card.click()
      assert.equal(await card.isDisabled(), true)
      await page.evaluate(() => window.__rdpCheck.emit({ id: 'fixture-session', type: 'smartcard', status: 'off' }))
      assert.equal(await card.innerText(), '共享智能卡')
      await viewport.click({ position: { x: 50, y: 50 } })
      await page.waitForFunction(() => document.activeElement?.classList.contains('rdp-input-host'))
      // A sheet can release and restore focus before the next layout frame.
      // The main process clears session.focused on releaseInput even if
      // the measured rectangle is unchanged.
      const refocused = await page.locator('.rdp-input-host').evaluate(async host => {
        const previous = window.__rdpCheck.bounds.length
        host.blur()
        host.focus()
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
        return window.__rdpCheck.bounds.slice(previous).at(-1)?.focused
      })
      assert.equal(refocused, true, 'refocus after releasing input must reach the main process')
      await page.evaluate(()=>{
        window.dispatchEvent(new Event('blur'))
        window.dispatchEvent(new Event('focus'))
      })
      await page.waitForFunction(()=>document.querySelector('.rdp-native-viewport')?.classList.contains('is-focused'),null,{timeout:2000})
      await page.keyboard.type('ab')
      await page.keyboard.press('Enter')
      await page.waitForFunction(() => window.__rdpCheck.inputs.length >= 6, null, {timeout:2000})
      assert.deepEqual(await page.evaluate(() => window.__rdpCheck.inputs.map(k=>[k.scanCode,k.down])), keyPairs([0x1e,0x30,0x1c]))
      await page.evaluate(() => { window.__rdpCheck.inputs.length = 0 })
      await page.locator('.rdp-input-host').evaluate(host => {
        for (let count = 0; count < 2; count++) {
          host.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }))
          host.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, cancelable: true, inputType: 'insertCompositionText', data: '中', isComposing: true }))
          host.value = '中'; host.dispatchEvent(new InputEvent('input', { bubbles: true, data: '中', isComposing: true }))
          host.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '中文' }))
          host.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, cancelable: true, inputType: 'insertText', data: '中文' }))
          host.dispatchEvent(new InputEvent('input', { bubbles: true, data: '中文' }))
        }
      })
      await page.waitForFunction(() => window.__rdpCheck.inputs.length === 2)
      assert.deepEqual(await page.evaluate(() => window.__rdpCheck.inputs.map(input => [input.kind, input.text])), [['text', '中文'], ['text', '中文']])
      await page.locator('.rdp-input-host').evaluate(host => {
        window.__rdpCheck.inputs.length = 0
        host.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
        host.value = 'zh'
        host.dispatchEvent(new InputEvent('input', { bubbles: true, data: 'zh', isComposing: true }))
      })
      await page.keyboard.press('a')
      await page.keyboard.press('7')
      await page.locator('.rdp-input-host').evaluate(host => {
        host.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '中' }))
      })
      assert.equal(await page.locator('.rdp-input-host').inputValue(), '')
      assert.deepEqual(await page.evaluate(() => window.__rdpCheck.inputs.map(k=>[k.scanCode,k.down])), keyPairs([0x1e,8]))
      await page.evaluate(() => { window.__rdpCheck.inputs.length = 0 })
      await page.keyboard.press('Escape')
      await page.waitForFunction(() => window.__rdpCheck.inputs.length === 2)
      assert.deepEqual(await page.evaluate(() => window.__rdpCheck.inputs.map(input => [input.scanCode, input.down])), [[1, true], [1, false]])
      assert.equal(await page.locator('.rdp-input-host').evaluate(host => document.activeElement === host), true)
      await page.evaluate(() => { window.__rdpCheck.inputs.length = 0 })
      await page.keyboard.press('Meta+c')
      await page.waitForFunction(() => window.__rdpCheck.clipboardCalls.at(-1)?.action === 'copy-intent')
      assert.deepEqual(await page.evaluate(() => window.__rdpCheck.inputs.map(input => [input.scanCode, input.down])), [[0x1d, true]])
      await page.evaluate(() => window.__rdpCheck.completeCopyIntent(false))
      await page.waitForFunction(() => window.__rdpCheck.inputs.length === 4)
      assert.deepEqual(await page.evaluate(() => window.__rdpCheck.inputs.map(input => [input.scanCode, input.down])), [[0x1d, true], [0x2e, true], [0x2e, false], [0x1d, false]])
      assert.equal(await page.evaluate(() => window.__rdpCheck.clipboardCalls.at(-1).action), 'copy-intent')
      assert.equal(await page.evaluate(() => window.__rdpCheck.order.indexOf('clipboard:copy-intent') < window.__rdpCheck.order.indexOf('input:46:true')), true)
      await page.evaluate(() => { window.__rdpCheck.inputs.length = 0; window.__rdpCheck.completeCopyIntent = null })
      await page.keyboard.press('Meta+x')
      await page.waitForFunction(() => typeof window.__rdpCheck.completeCopyIntent === 'function')
      assert.deepEqual(await page.evaluate(() => window.__rdpCheck.inputs.map(input => [input.scanCode, input.down])), [[0x1d, true]])
      await page.evaluate(() => window.__rdpCheck.completeCopyIntent(true))
      await page.waitForFunction(() => window.__rdpCheck.inputs.length === 4)
      assert.deepEqual(await page.evaluate(() => window.__rdpCheck.inputs.map(input => [input.scanCode, input.down])), [[0x1d, true], [0x2d, true], [0x2d, false], [0x1d, false]])
      await page.evaluate(() => { window.__rdpCheck.inputs.length = 0 })
      await page.keyboard.press('Meta+v')
      await page.waitForFunction(() => window.__rdpCheck.clipboardCalls.at(-1)?.action === 'to-remote')
      assert.equal(await page.locator('.rdp-input-host').evaluate(host => document.activeElement === host), true)
      await page.keyboard.type('queued')
      assert.deepEqual(await page.evaluate(() => window.__rdpCheck.inputs.map(input => [input.kind, input.scanCode, input.down])), [['key', 0x1d, true]])
      await page.evaluate(() => window.__rdpCheck.completeClipboard())
      await page.waitForFunction(() => window.__rdpCheck.inputs.length >= 14, null, {timeout:2000})
      assert.deepEqual(await page.evaluate(() => window.__rdpCheck.inputs.slice(0, 2).map(input => [input.scanCode, input.down])), [[0x1d, true], [0x1d, false]])
      assert.deepEqual(await page.evaluate(() => window.__rdpCheck.inputs.slice(2).map(k=>[k.scanCode,k.down])), keyPairs([16,22,18,22,18,32]))
      await page.keyboard.down('Control'); await page.keyboard.down('Alt'); await page.keyboard.down('Shift')
      await page.waitForFunction(() => document.activeElement?.id === 'rdp-toolbar-toggle')
      await page.keyboard.up('Shift'); await page.keyboard.up('Alt'); await page.keyboard.up('Control')
      const sent = await page.evaluate(() => window.__rdpCheck.inputs.length)
      await page.keyboard.type('local-only')
      assert.equal(await page.evaluate(() => window.__rdpCheck.inputs.length), sent)
    }
    const clipboardBase = await page.evaluate(() => window.__rdpCheck.clipboardCalls.length)
    assert.equal(await page.locator('#rdp-toolbar-toggle').getAttribute('aria-expanded'), 'true')
    if (rendering === 'native') {
      const start = await page.evaluate(() => window.__rdpCheck.bounds.length)
      // Simulate a covered window while layout callbacks are still running.
      for (const hidden of [true, false]) {
        await page.evaluate(async hidden => {
          if (hidden) Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
          else delete document.visibilityState
          document.dispatchEvent(new Event('visibilitychange'))
          window.dispatchEvent(new Event(hidden ? 'blur' : 'focus'))
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
        }, hidden)
      }
      for (const count of [0, 1, 0, 1]) {
        await page.locator('#rdp-toolbar-toggle').click()
        await page.waitForFunction(n => window.__rdpCheck.bounds.at(-1)?.overlays?.length === n, count)
      }
      const layouts = await page.evaluate(start => window.__rdpCheck.bounds.slice(start), start)
      assert.ok(layouts.length >= 4)
      for (const layout of layouts) {
        assert.equal(layout.visible, true, 'covering the Windows desktop must preserve its HWND')
        assert.deepEqual(layout.rect, connectingBounds.rect)
        assert.ok(layout.overlays.every(box => box.height < h))
      }
    }
    assert.equal(await page.getByRole('button', { name: '粘贴到远端', exact: true }).count(), 0)
    assert.equal(await page.getByRole('button', { name: '复制到本机', exact: true }).count(), 0)
    assert.equal(await page.locator('.rdp-file-dropzone').count(), 0)
    {
      await page.getByRole('button', {name:'全屏',exact:true}).click()
      await page.getByRole('button', {name:'退出全屏',exact:true}).waitFor()
      assert.equal(await page.locator('.rdp-titlebar').isVisible(),false)
      const fullBounds=await viewport.boundingBox()
      assert.deepEqual(fullBounds,{x:0,y:0,width,height:900})
      await page.getByRole('button',{name:'取消固定工具栏'}).click()
      const toolbar = page.getByRole('navigation', {name:'远程桌面工具栏'})
      for (const x of [2, width - 3]) {
        await page.mouse.move(x, 200)
        await toolbar.waitFor({state:'hidden'})
        if (rendering === 'native') await page.waitForFunction(expectedWidth =>
          window.__rdpCheck.bounds.at(-1)?.overlays?.some(rect => rect.x === 0 && rect.y === 0 && rect.width === expectedWidth && rect.height === 12), width)
        await page.mouse.move(x, 9)
        await toolbar.waitFor()
        await page.mouse.move(width / 2, 9, {steps:10})
        assert.equal(await toolbar.evaluate(el => el.matches(':hover')), true)
      }
      await page.getByRole('button',{name:'固定工具栏'}).click()
      assert.deepEqual(await viewport.boundingBox(),fullBounds)
      await page.getByRole('button',{name:'退出全屏',exact:true}).click()
      await page.locator('.rdp-titlebar').waitFor()
    }
    const transfer = await page.evaluateHandle(() => { const data = new DataTransfer(); data.items.add(new File(['fixture-only'], 'fixture-drop.txt', { type: 'text/plain' })); return data })
    if (platform === 'win32') {
      for (const target of [viewport, page.locator('.rdp-session-toolbar')]) {
        await target.dispatchEvent('dragover', { dataTransfer: transfer })
        assert.equal(await transfer.evaluate(data => data.dropEffect), 'none')
        await target.dispatchEvent('drop', { dataTransfer: transfer })
      }
      assert.equal(await page.evaluate(() => window.__rdpCheck.dropCalls.length), 0)
    } else {
      await viewport.dispatchEvent('drop', { dataTransfer: transfer })
      await page.waitForFunction(() => window.__rdpCheck.dropCalls.length === 1)
      assert.deepEqual(await page.evaluate(() => window.__rdpCheck.dropCalls[0]), { id: 'fixture-session', files: [{ name: 'fixture-drop.txt', size: 12 }] })
    }
    await page.evaluate(() => window.__rdpCheck.emit({ id: 'fixture-session', type: 'clipboard-files', generation: 1, files: [{ index: 0, name: 'remote-fixture.txt', size: 42, directory: false, localPath: 'C:\\fixture-only\\private' }] }))
    const drag = page.locator('.rdp-file-drag')
    await drag.waitFor()
    const clipboardToolbar = page.locator('.rdp-session-toolbar')
    for (const message of ['', '正在准备文件，完成后可在本机粘贴。']) {
      await page.evaluate(message => window.__rdpCheck.emit({id:'fixture-session',type:'clipboard-status',state:'busy',message}), message)
      await drag.waitFor({state:'hidden'})
      assert.doesNotMatch(await clipboardToolbar.innerText(), /正在准备|远程剪贴板|remote-fixture\.txt/)
      await page.evaluate(() => window.__rdpCheck.emit({id:'fixture-session',type:'clipboard-status',state:'ready',message:'本机文件剪贴板已就绪，可以粘贴。'}))
      await drag.waitFor()
      assert.doesNotMatch(await clipboardToolbar.innerText(), /已就绪|remote-fixture\.txt/)
    }
    assert.equal(await page.evaluate(() => document.body.innerHTML.includes('C:\\fixture-only\\private')), false)
    assert.equal(await page.evaluate(() => window.__rdpCheck.clipboardCalls.length), clipboardBase)
    assert.equal(await page.evaluate(() => window.__rdpCheck.dragCalls.length), 0)
    await page.locator('.rdp-file-drag').dispatchEvent('dragstart')
    assert.deepEqual(await page.evaluate(() => window.__rdpCheck.dragCalls), ['fixture-session'])
    assert.equal(await page.getByRole('button', {name:'复制到本机',exact:true}).count(),0)
    await page.evaluate(() => window.__rdpCheck.emit({ id: 'fixture-session', type: 'clipboard-files', generation: 2, files: [] }))
    await drag.waitFor({ state: 'hidden' })
    assert.equal(await page.locator('.operation-tip.success').count(), 0)
    assert.deepEqual(errors, [])
    await page.close()
    process.stdout.write(`Passed ${platform}/${rendering} ${width}px fixture DOM input/clipboard checks.\n`)
  }
  // Exercise the production wrapper with a fake preload. Only the visible,
  // matching tab may ask the main process to present an authorization sheet.
  const page = await browser.newPage()
  await page.route('**/authorization.html', route => route.fulfill({
    contentType: 'text/html', body: '<div id="terminal-title-actions"></div><div id="app"></div>'
  }))
  await page.goto(server.resolvedUrls.local[0] + 'authorization.html')
  await page.evaluate(async project => {
    const fixture = window.fixture = { calls: [], ready: false, inputs: [], connections: [], saved: true }
    window.termdesk = {
      window: { platform: 'darwin' },
      vault: { forHost: async () => fixture.saved ? {kind: 'password'} : null },
      security:{onYubiKeyPrompt:handler=>{fixture.prompt=handler;return ()=>{}}},
      fido: { manage: async (...args) => { fixture.calls.push(args) },
        submitPin:async id=>{await fixture.prompt({id,stage:'touch'})},
        approveLogin:async id=>{
        fixture.calls.push(['login',id])
        if(fixture.withPin){
          await fixture.prompt({id,stage:'insert',role:'fido'})
          await fixture.prompt({id,stage:'fido-devices',serials:[1],login:'devops@[fixture.invalid]:22',action:'read'})
          await new Promise(resolve=>{fixture.complete=()=>{fixture.prompt({id,stage:'closed'});resolve()}})
          return
        }
        const prompt=document.createElement('dialog')
        if(!fixture.keepFocus)document.activeElement.blur()
        document.body.appendChild(prompt)
        prompt.showModal()
        await new Promise(resolve=>{fixture.complete=()=>{prompt.close();prompt.remove();resolve()}})
      } },
      rdp: {
        info: async () => ({ platform: 'darwin', rendering: 'frames', available: true }),
        onEvent: listener => { fixture.emit = listener; return () => {} },
        connect: async request => {
          const id=fixture.connections.length ? 'retry-'+fixture.connections.length : 'active'
          fixture.connections.push({id,host:request.host.id,saved:request.useSaved===true,manual:'password' in request})
          if(request.remember)fixture.saved=true
          return {id}
        }, activate: async () => {}, bounds: async () => {},
        input: async event=>fixture.inputs.push(event), releaseInput: async () => {}, close: async () => {}
      }
    }
    const { createApp, securityState, View, KeyPrompt } = await import('/@fs/' + project + 'prototypes/rdp/testing/authorization-fixture.mjs')
    securityState.locked = false
    createApp(KeyPrompt,{blocked:false}).mount(document.body.appendChild(document.createElement('div')))
    createApp(View, {
      host: {id:'saved', protocol:'rdp', name:'Test', address:'fixture.invalid', username:'test', port:3389},
      active:true, visible:true, setupTarget:null,
      onSession(id) { if(id==='active') fixture.ready = true }
    }).mount('#app')
  }, project)
  await page.waitForFunction(() => window.fixture.ready, null, { timeout: 5000 })
  await page.evaluate(() => window.fixture.emit({type:'state',id:'active',state:'connected'}))
  await page.getByRole('button', { name: '登录设置' }).waitFor({timeout:5000})
  assert.equal(await page.getByRole('button', { name: '发送公钥' }).count(), 0)
  assert.equal(await page.getByRole('button', { name: '共享智能卡' }).count(), 1)
  assert.deepEqual(await page.evaluate(() => window.fixture.calls), [])
  await page.evaluate(() => {
    for (const id of ['other','active','active']) window.fixture.emit({type:'public-key-request',id})
  })
  assert.deepEqual(await page.evaluate(() => window.fixture.calls), [['read','active']])
  await page.locator('.rdp-input-host').focus()
  await page.evaluate(()=>{
    for(const id of ['other','active','active'])window.fixture.emit({type:'login-request',id})
  })
  assert.deepEqual(await page.evaluate(() => window.fixture.calls), [['read','active'],['login','active']])
  await page.evaluate(()=>window.fixture.complete())
  await page.waitForFunction(()=>document.activeElement?.matches('.rdp-input-host'),null,{timeout:2000})
  await page.keyboard.type('td7')
  assert.deepEqual(await page.evaluate(()=>window.fixture.inputs.map(k=>[k.scanCode,k.down])),keyPairs([20,32,8]))
  // Opening additional SSH tabs on Windows requests another Mac prompt
  // without changing the outer desktop or its viewport dimensions.
  for (let i=0;i<2;i++){
    await page.evaluate(()=>{
      const fixture=window.fixture
      fixture.withPin=true
      fixture.inputs.length=0
      fixture.focusCount=0
      const host=document.querySelector('.rdp-input-host')
      host.onfocus=()=>fixture.focusCount++
      fixture.emit({type:'login-request',id:'active'})
    })
    await page.locator('.key-prompt input[type=password]').fill('fixture-only',{timeout:3000})
    await page.keyboard.press('Enter')
    await page.getByText('等待 YubiKey 确认',{exact:true}).waitFor({timeout:3000})
    assert.equal(await page.evaluate(()=>document.activeElement?.matches('dialog.key-prompt')),true)
    assert.equal(await page.evaluate(()=>window.fixture.inputs.length),0)
    await page.evaluate(()=>{
      const fixture=window.fixture
      fixture.complete()
      fixture.restoredByDialog=fixture.focusCount
    })
    await page.waitForFunction(()=>window.fixture.focusCount>window.fixture.restoredByDialog && document.activeElement?.matches('.rdp-input-host'),null,{timeout:2000})
    await page.keyboard.type('td7')
    assert.deepEqual(await page.evaluate(()=>window.fixture.inputs.map(k=>[k.scanCode,k.down])),keyPairs([20,32,8]))
  }
  await page.evaluate(()=>{
    window.fixture.withPin=false
    window.fixture.keepFocus=true
    window.fixture.emit({type:'login-request',id:'active'})
    window.fixture.complete()
    const other=document.body.appendChild(document.createElement('input'))
    other.focus()
  })
  await page.keyboard.type('local')
  assert.equal(await page.evaluate(()=>document.activeElement.value),'local')
  assert.equal(await page.evaluate(()=>window.fixture.inputs.length),6)
  await page.evaluate(async ()=>{
    const target='operator@[fixture.invalid]:22'
    await window.fixture.prompt({id:'elevate',stage:'insert',role:'fido',elevationTarget:target})
    await window.fixture.prompt({id:'elevate',stage:'fido-devices',action:'read',serials:[1],login:target})
  })
  assert.equal(await page.locator('.key-prompt h2').innerText(),'授权本次提权')
  assert.match(await page.locator('.key-prompt').innerText(),/提权验证 · operator@/)
  await page.locator('.key-prompt input[type=password]').fill('test-only')
  await page.evaluate(()=>window.fixture.prompt({id:'elevate',stage:'closed'}))
  assert.equal(await page.evaluate(()=>window.fixture.inputs.length),6)
  assert.equal(await page.locator('.key-prompt').count(),0)
  const retry=page.getByRole('button',{name:'重新连接',exact:true})
  const password=page.locator('.rdp-password input')
  const disconnect=async(state='closed')=>{
    await page.evaluate(state=>{
      const {emit,connections}=window.fixture
      emit({type:'state',id:connections.at(-1).id,state})
    },state)
    await retry.waitFor({timeout:3000})
  }
  const checkReconnect=async count=>{
    await retry.click()
    await page.waitForFunction(n=>window.fixture.connections.length===n,count,{timeout:3000})
    assert.equal(await page.locator('.rdp-connection-form').count(),0)
    assert.deepEqual(await page.evaluate(()=>window.fixture.connections.at(-1)),{
      id:'retry-'+(count-1),host:'saved',saved:true,manual:false
    })
  }
  await disconnect()
  await checkReconnect(2)
  await disconnect('error')
  await page.evaluate(()=>{window.fixture.saved=false})
  await retry.click()
  await password.waitFor({timeout:3000})
  assert.equal(await password.inputValue(),'')
  assert.equal(await page.evaluate(()=>window.fixture.connections.length),2)
  await password.fill('fixture-only')
  await page.getByRole('checkbox',{name:'保存密码',exact:true}).check()
  await page.getByRole('button',{name:'连接',exact:true}).click()
  await page.waitForFunction(()=>window.fixture.connections.length===3,null,{timeout:3000})
  await disconnect()
  await checkReconnect(4)
  process.stdout.write('Passed RDP reconnect with saved, removed and newly saved passwords.\n')
  await page.close()
  process.stdout.write('Passed automatic public-key authorization routing.\n')
  const vault = await browser.newPage()
  vault.setDefaultTimeout(6000)
  await vault.route('**/received.html', route => route.fulfill({
    contentType: 'text/html', body: '<div id="app"></div>'
  }))
  await vault.goto(server.resolvedUrls.local[0] + 'received.html')
  await vault.evaluate(async project => {
    const key = { name:'master',username:'devops',credentialIdHash:'c'.repeat(64),application:'ssh:fixture', fingerprint:'SHA256:fixture', publicKey:'fixture-only' }
    window.termdesk = {
      window:{ platform:'win32' },
      vault:{ available:async()=>true, list:async()=>window.fixture.saved?[{id:'fido:'+window.fixture.saved.id,hosts:[{id:'h',address:'192.0.2.12'}]}]:[], update:async()=>{} },
      fido:{
        list:async()=>window.fixture.saved?[window.fixture.saved]:[],
        manage:async()=>{
          window.fixture.saved??={...key,id:'a'.repeat(64),remote:'mac'}
          return {savedIds:[window.fixture.saved.id],previews:[]}
        },
        removeLocal:async()=>{window.fixture.saved=null;return true}
      }
    }
    await import('/@fs/'+project+'src/renderer/src/styles.css')
    const { createApp, h, ref, securityState, VaultManager } = await import('/@fs/' + project + 'prototypes/rdp/testing/authorization-fixture.mjs')
    securityState.locked=false
    const received = ref([])
    window.fixture={securityState,received}
    createApp({render:()=>h(VaultManager,{
      hosts:[{id:'h',name:'测试主机',address:'192.0.2.12',port:22,protocol:'ssh'}], receivedKeys:received.value, 'onUpdate:receivedKeys':keys=>{received.value=keys}
    })}).mount('#app')
  },project)
  const read = vault.locator('.keychain-direct-action').filter({hasText:'读取钥匙'})
  const card = vault.locator('.keychain-tile').filter({hasText:'master'})
  const detail = vault.getByRole('dialog', {name:'密钥详情'})
  const method=label=>detail.getByRole('button',{name:label,exact:true})
  await read.click()
  await card.waitFor()
  assert.equal(await card.count(),1)
  assert.equal(await vault.getByRole('dialog').count(),0)
  assert.equal(await card.locator('.keychain-identity p').textContent(),'FIDO2 · devops')
  assert.equal(await card.locator('.keychain-card-actions button').count(),3)
  await card.click({button:'right'})
  assert.deepEqual(await vault.getByRole('menuitem').allTextContents(),['查看详情','查看关联主机','复制公钥','从 TermDesk 移除'])
  await vault.getByRole('menuitem',{name:'查看关联主机'}).click()
  await vault.getByText('测试主机').waitFor()
  await vault.keyboard.press('Escape')
  await card.click({button:'right'})
  await vault.getByRole('menuitem',{name:'查看详情'}).click()
  await detail.waitFor()
  assert.doesNotMatch(await detail.innerText(),/登录方式|客户端授权|共享智能卡/)
  assert.deepEqual(await detail.locator('dt').allTextContents(),['名称','用户名','类型','RP ID','凭据 ID 摘要','公钥'])
  assert.deepEqual(await detail.locator('dd').allTextContents(),['master','devops','FIDO2','ssh:fixture','c'.repeat(64),'fixture-only'])
  assert.doesNotMatch(await detail.innerText(),/Mac|临时公钥|保存为登录凭据|输入 PIN/)
  assert.equal(await detail.locator('input').count(),0)
  assert.equal(await method('复制公钥').count(),1)
  await vault.keyboard.press('Escape')
  await detail.waitFor({state:'hidden'})
  // A shared reader and the client preview use identical card and detail UI.
  await vault.evaluate(()=>{
    const {remote,credentialIdHash,...local}=window.fixture.saved
    window.fixture.saved={...local,id:credentialIdHash}
  })
  await read.click()
  await card.dblclick()
  await detail.waitFor()
  assert.doesNotMatch(await detail.innerText(),/登录方式|客户端授权|共享智能卡/)
  assert.deepEqual(await detail.locator('dd').allTextContents(),['master','devops','FIDO2','ssh:fixture','c'.repeat(64),'fixture-only'])
  await vault.keyboard.press('Escape')
  await detail.waitFor({state:'hidden'})
  await card.getByText('FIDO2 · devops',{exact:true}).waitFor()
  await card.hover()
  await card.getByRole('button',{name:'删除 master'}).click()
  await card.waitFor({state:'hidden'})
  await vault.evaluate(()=>{window.termdesk.fido.manage=async()=>({savedIds:[],previews:[{application:'ssh:old',fingerprint:'SHA256:old',publicKey:'old'}]})})
  await read.click()
  await vault.locator('.keychain-tile').dblclick()
  await detail.waitFor()
  assert.equal(await detail.getByRole('group',{name:'登录方式'}).count(),0)
  assert.match(await detail.innerText(),/未读取到有效用户名/)
  await vault.evaluate(()=>{window.fixture.securityState.locked=true})
  await detail.waitFor({state:'hidden'})
  await vault.locator('.keychain-tile').waitFor({state:'hidden'})
  assert.equal(await vault.evaluate(()=>window.fixture.received.value.length),0)
  await vault.close()
  process.stdout.write('Passed remote credential autosave UI, unified details, reread and lock checks.\n')
} finally { await browser?.close(); await server.close() }
