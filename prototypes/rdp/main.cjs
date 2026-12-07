'use strict'
const { app, BrowserWindow, ipcMain, powerMonitor } = require('electron')
const { mkdtempSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join, resolve, dirname, basename } = require('node:path')
const { pathToFileURL } = require('node:url')
const { createRdpRuntime } = require('./runtime.cjs')
const rendererFile = join(__dirname, '.generated/renderer/index.html')
let window, runtime, quitting = false
app.setName('TermDesk RDP Prototype')
const requestedData = process.env.TERMDESK_RDP_PROTOTYPE_DATA
// Never fall back to the production TermDesk directory, including direct Electron launches.
const prototypeData = requestedData && dirname(resolve(requestedData)) === resolve(tmpdir()) && basename(requestedData).startsWith('termdesk-rdp-prototype-') ? requestedData : mkdtempSync(join(tmpdir(), 'termdesk-rdp-prototype-'))
app.setPath('userData', prototypeData)
app.whenReady().then(async () => {
  window = new BrowserWindow({ width: 1440, height: 900, minWidth: 800, minHeight: 560, title: 'TermDesk · RDP 原型', backgroundColor: '#141729', titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'hidden', ...(process.platform === 'darwin' ? { trafficLightPosition: { x: 18, y: 17 } } : { titleBarOverlay: { color: '#141729', symbolColor: '#8d91a5', height: 48 } }), webPreferences: { preload: join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true } })
  window.setMenu(null)
  runtime = createRdpRuntime({ window, helperFile: join(__dirname, process.platform === 'win32' ? 'native/windows/out/termdesk-rdp-host.exe' : 'native/macos/out/termdesk-freerdp'), dataPath: prototypeData, trustFile: join(app.getPath('appData'), 'TermDesk RDP Prototype', 'known-rdp-certificates-v1.json'), pasteboardFile: join(__dirname, 'native/macos/out/pasteboard.node'), dragBridgeFile: join(__dirname, '../../native/finder-drag.node'), notify: event => { if (!window.isDestroyed()) window.webContents.send('rdp-prototype:event', event) } })
  const check = event => { if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame || event.senderFrame.url !== pathToFileURL(rendererFile).href) throw new Error('invalid-source') }
  for (const method of ['info','connect','activate','bounds','close','suspend','command','input','release-input','clipboard','drop-files','present']) ipcMain.handle(`rdp-prototype:${method}`, (event,value) => { check(event); return runtime.invoke(method,value) })
  ipcMain.on('rdp-prototype:file-drag', (event,id) => { try { check(event); runtime.startFileDrag(id) } catch {} })
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', event => event.preventDefault())
  window.webContents.on('render-process-gone', () => void runtime.dispose())
  powerMonitor.on('lock-screen', () => runtime.setSuspended(true)); powerMonitor.on('suspend', () => runtime.setSuspended(true))
  await window.loadFile(rendererFile)
}).catch(() => { console.error('RDP prototype startup failed.'); app.exit(1) })
app.on('window-all-closed', () => app.quit())
app.on('before-quit', event => { if (quitting) return; event.preventDefault(); quitting = true; void runtime?.dispose().finally(() => app.quit()) })
