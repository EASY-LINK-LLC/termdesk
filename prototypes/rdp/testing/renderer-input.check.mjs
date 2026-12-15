import assert from 'node:assert/strict'
// Fixture-only DOM checks. Never launch Electron or read the system clipboard.
import { createServer } from 'vite'
import vue from '@vitejs/plugin-vue'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { join, resolve } from 'node:path'

const project = fileURLToPath(new URL('../../../', import.meta.url))
const root = join(project, 'prototypes/rdp/renderer')
const playwrightLocation = process.env.TERMDESK_PLAYWRIGHT_MODULE || join(project, 'node_modules/playwright/index.mjs')
const { chromium } = await import(playwrightLocation.startsWith('file:') ? playwrightLocation : pathToFileURL(resolve(playwrightLocation)).href)
const executablePath = process.env.TERMDESK_CHROMIUM_EXECUTABLE || undefined
const server = await createServer({ configFile: false, root, base: './', plugins: [vue()], resolve: { alias: { '@renderer': join(project, 'src/renderer'), '@shared': join(project, 'src/shared') } }, server: { host: '127.0.0.1', port: 0 } })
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
        activate: async () => {}, bounds: async value => { test.bounds.push(value) }, close: async () => {}, command: async ({id,action}) => { if(action==='fullscreen'){test.fullscreen=!test.fullscreen;emit({id,type:'fullscreen',enabled:test.fullscreen})} }, suspend: async () => {}, onEvent: listener => { test.listeners.push(listener); return () => {} }, present: async () => {},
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
    if (rendering === 'frames') {
      await viewport.click({ position: { x: 50, y: 50 } })
      await page.waitForFunction(() => document.activeElement?.classList.contains('rdp-input-host'))
      await page.keyboard.type('ab')
      await page.waitForFunction(() => window.__rdpCheck.inputs.filter(input => input.kind === 'text').length === 2)
      assert.deepEqual(await page.evaluate(() => window.__rdpCheck.inputs.filter(input => input.kind === 'text').map(input => input.text)), ['a', 'b'])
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
      await page.waitForFunction(() => window.__rdpCheck.inputs.length === 8)
      assert.deepEqual(await page.evaluate(() => window.__rdpCheck.inputs.slice(0, 2).map(input => [input.scanCode, input.down])), [[0x1d, true], [0x1d, false]])
      assert.equal(await page.evaluate(() => window.__rdpCheck.inputs.filter(input => input.kind === 'text').map(input => input.text).join('')), 'queued')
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
} finally { await browser?.close(); await server.close() }
