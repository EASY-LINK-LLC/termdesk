'use strict'
// Run build-renderer.mjs, then launch this fixture with Electron. It never
// connects to a server. Only Windows implements the OS window shape.
const { app, BrowserWindow, ipcMain } = require('electron')
const assert = require('node:assert/strict')
const { mkdtempSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { setTimeout: wait } = require('node:timers/promises')
const { createControlsWindow } = require('../controls-window.cjs')
app.setPath('userData', mkdtempSync(join(tmpdir(), 'termdesk-controls-test-')))
const until = async check => {
  for (let attempt = 0; attempt < 100; attempt++) { if (await check()) return; await wait(40) }
  throw new Error('Timeout: ' + check)
}

app.whenReady().then(async () => {
  const parent = new BrowserWindow({ width: 1152, height: 740,
    webPreferences: { preload: join(__dirname, '../preload.cjs'), sandbox: true, contextIsolation: true } })
  let child, last, created = 0, connected = false
  let blocked = true
  const controls = createControlsWindow(parent, () => connected && !blocked)
  parent.webContents.on('did-create-window', window => {
    child = window
    created++
    if (process.platform === 'darwin') child.setShape = () => {}
  })
  const run = code => parent.webContents.executeJavaScript(code)
  const inside = code => child.webContents.executeJavaScript(code)
  for (const method of ['release-input', 'activate', 'close']) ipcMain.handle('rdp-prototype:' + method, () => {})
  ipcMain.handle('rdp-prototype:info', () => ({ platform: 'win32', rendering: 'native', available: true, floatingControls: true }))
  let sessions = 0
  ipcMain.handle('rdp-prototype:connect', () => ({ id: ++sessions === 1 ? 'test' : 'second' }))
  ipcMain.handle('rdp-prototype:bounds', (_, value) => {
    last = value
    if (value.floating) controls.update({ id: value.id, rect: value.rect, controls: value.overlays })
    else controls.hide(value.id)
  })
  await parent.loadFile(join(__dirname, '../.generated/renderer/index.html'))
  await until(() => run('!!document.querySelector("#rdp-connect:not(:disabled)")'))
  await run('const field=document.querySelector("#rdp-host");field.value="fixture.invalid";field.dispatchEvent(new Event("input"));document.querySelector("#rdp-connect").click()')
  await until(() => last?.visible)
  const viewport = last.rect
  connected = true
  parent.webContents.send('rdp-prototype:event', { id: 'test', type: 'state', state: 'connected' })
  await until(() => last.floating && last.overlays?.length === 0)
  assert.equal(last.visible, true)
  assert.deepEqual(last.rect, viewport)
  blocked = false
  await until(() => child?.isVisible() && last.floating && last.overlays?.length === 1)
  await until(() => inside('getComputedStyle(document.querySelector("nav")).display === "flex"'))
  assert.equal(await run('document.querySelectorAll(".rdp-session-toolbar").length'), 0)
  assert.equal(await inside('getComputedStyle(document.body).backgroundColor'), 'rgba(0, 0, 0, 0)')
  for (let i = 0; i < 5; i++) {
    await run('document.querySelector("#rdp-toolbar-toggle").click()')
    await until(() => !child.isVisible() && last.overlays.length === 0)
    assert.deepEqual(last.rect, viewport)
    await run('document.querySelector("#rdp-toolbar-toggle").click()')
    await until(() => child.isVisible() && last.overlays.length === 1)
    assert.deepEqual(last.rect, viewport)
  }
  await inside('Array.from(document.querySelectorAll("button")).find(b=>b.textContent.includes("诊断")).click()')
  await until(() => last.overlays.length === 2)
  assert.equal(created, 1)
  assert.ok(last.overlays.every(box => box.width > 0 && box.height > 0 && box.height < viewport.height))
  await run('document.querySelector("#rdp-toolbar-toggle").click()')
  await until(() => !child.isVisible() && last.overlays.length === 0)
  assert.deepEqual(last.rect, viewport)
  await run('document.querySelector("#rdp-toolbar-toggle").click()')
  await until(() => child.isVisible() && last.overlays.length === 1)
  assert.equal(await inside('document.querySelector(".rdp-diagnostics") === null'), true)
  await inside('Array.from(document.querySelectorAll("button")).find(b=>b.textContent.includes("诊断")).click()')
  await until(() => last.overlays.length === 2)
  await run('document.querySelector("#rdp-add-tab").click()')
  await until(() => !child.isVisible() && run('!!document.querySelector("#rdp-host")'))
  await run('const second=document.querySelector("#rdp-host");second.value="second.invalid";second.dispatchEvent(new Event("input"));document.querySelector("#rdp-connect").click()')
  await until(() => last.id === 'second' && last.visible)
  parent.webContents.send('rdp-prototype:event', { id:'second', type:'state', state:'connected' })
  await until(() => child.isVisible() && last.id === 'second' && last.floating && last.overlays.length === 1)
  for (let i=0; i<10; i++) {
    const id = i%2 ? 'second' : 'test'
    await run(`document.querySelector('[data-session-id="${id}"] .rdp-tab-select').click()`)
    await until(() => last.id === id && last.visible && last.floating && last.overlays.length === (i%2 ? 1 : 2))
    assert.deepEqual(last.rect, viewport)
    assert.equal(await inside('document.querySelectorAll(".rdp-session-toolbar").length'),1)
    assert.equal(await inside('document.querySelector(".rdp-toolbar-address").textContent'),(i%2 ? 'second' : 'fixture')+'.invalid:3389')
  }
  assert.equal(sessions,2)
  assert.equal(created,1)
  controls.dispose()
  assert.equal(child.isDestroyed(), true)
  console.log('PASS owned toolbar: stable viewport, show/hide, diagnostics, 10 switches between two sessions, one child and disposal')
  app.exit(0)
}).catch(error => { console.error(error); app.exit(1) })
