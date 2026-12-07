#!/usr/bin/env node
// Real Electron/Main/FreeRDP/NLA/Canvas loopback test. The peer paints synthetic
// protocol fixtures; neither the screenshot nor timings represent Windows/WAN.
import assert from 'node:assert/strict'
import { X509Certificate, randomBytes } from 'node:crypto'
import { spawn, execFile } from 'node:child_process'
import { createRequire } from 'node:module'
import { access, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const root = fileURLToPath(new URL('../../../', import.meta.url))
const prototype = join(root, 'prototypes/rdp')
const mac = join(prototype, 'native/macos')
const helperPath = join(mac, 'out/termdesk-freerdp')
const peerPath = join(mac, '.cache/fixture-server')
const screenshotDirectory = join(prototype, '.generated/screenshots')
const secret = randomBytes(32).toString('base64url')
let application, peer, userData, fixtureDirectory, peerReadline
const helperPids = new Set()
let cleaning = false
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
function alive(pid) { try { process.kill(pid, 0); return true } catch { return false } }
async function until(predicate, timeout = 10000, description = 'condition') {
  const expires = Date.now() + timeout
  while (Date.now() < expires) { const value = await predicate(); if (value) return value; await delay(25) }
  throw new Error(`Timed out waiting for ${description}`)
}
async function terminate(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  child.kill('SIGTERM')
  const done = await Promise.race([new Promise(resolve => child.once('exit', () => resolve(true))), delay(2500).then(() => false)])
  if (!done && child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await Promise.race([new Promise(resolve => child.once('exit', resolve)), delay(1000)]) }
}
async function cleanup() {
  if (cleaning) return
  cleaning = true
  if (application) {
    const child = application.process()
    await Promise.race([application.close().catch(() => {}), delay(5000).then(() => terminate(child))])
    await terminate(child)
  }
  for (const pid of helperPids) if (alive(pid)) { try { process.kill(pid, 'SIGKILL') } catch {} }
  peerReadline?.close()
  await terminate(peer)
  if (userData) await rm(userData, { recursive: true, force: true })
  if (fixtureDirectory) await rm(fixtureDirectory, { recursive: true, force: true })
}
async function childHelperPids(parentPid) {
  try {
    const { stdout } = await execFileAsync('/usr/bin/pgrep', ['-P', String(parentPid), '-f', helperPath], { timeout: 2000, maxBuffer: 4096 })
    return stdout.trim().split(/\s+/).filter(Boolean).map(Number).filter(Number.isSafeInteger)
  } catch (error) { if (error.code === 1) return []; throw error }
}
async function canvasPixel(page, x, y) {
  return page.locator('.rdp-frame-canvas:visible').evaluate((canvas, point) => Array.from(canvas.getContext('2d').getImageData(point.x, point.y, 1, 1).data), { x, y })
}

async function check() {
  assert.equal(process.platform, 'darwin', 'This smoke check targets the macOS FreeRDP backend.')
  await Promise.all([access(peerPath), access(helperPath), access(join(prototype, '.generated/renderer/index.html'))])
  const playwrightLocation = process.env.TERMDESK_PLAYWRIGHT_MODULE || join(root, 'node_modules/playwright/index.mjs')
  const { _electron } = await import(playwrightLocation.startsWith('file:') ? playwrightLocation : pathToFileURL(resolve(playwrightLocation)).href)
  const require = createRequire(join(root, 'package.json'))
  const electron = require('electron')
  userData = await mkdtemp(join(tmpdir(), 'termdesk-rdp-prototype-'))
  fixtureDirectory = await mkdtemp(join(tmpdir(), 'termdesk-rdp-fixture-'))
  await chmod(fixtureDirectory, 0o700)
  const key = join(fixtureDirectory, 'key.pem'), cert = join(fixtureDirectory, 'cert.pem')
  const openssl = join(process.env.TERMDESK_RDP_OPENSSL_DIR || '/opt/homebrew/opt/openssl@3', 'bin/openssl')
  await execFileAsync(openssl, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'], { timeout: 15000, maxBuffer: 8192 })
  await chmod(key, 0o600)
  const fingerprint = new X509Certificate(await readFile(cert)).fingerprint256.replace(/:/g, '').toLowerCase()
  const config = join(fixtureDirectory, 'fixture.json')
  await writeFile(config, JSON.stringify({ directory: fixtureDirectory, key, cert, password: secret, timeoutSeconds: 75 }), { mode: 0o600 })
  peer = spawn(peerPath, [config], { stdio: ['pipe', 'pipe', 'pipe'] })
  peer.on('error', () => {})
  peer.stderr.on('data', () => {}) // Third-party auth diagnostics must not enter test output.
  const events = []
  let peerProtocolError = false
  peerReadline = createInterface({ input: peer.stdout })
  peerReadline.on('line', line => {
    if (line.length > 16384 || events.length >= 2048) { peerProtocolError = true; peer.kill(); return }
    try { const event = JSON.parse(line); if (event && typeof event.type === 'string') events.push(event); else peerProtocolError = true }
    catch { peerProtocolError = true }
  })
  const listening = await until(() => events.find(event => event.type === 'listening'), 8000, 'loopback peer')
  assert(Number.isSafeInteger(listening.port) && listening.port > 0 && listening.port <= 65535)
  const env = { ...process.env, TERMDESK_RDP_PROTOTYPE_DATA: userData }
  delete env.ELECTRON_RUN_AS_NODE; delete env.ELECTRON_RENDERER_URL
  application = await _electron.launch({ executablePath: electron, args: [join(prototype, 'main.cjs')], env, timeout: 30000 })
  const page = await application.firstWindow()
  const pageErrors = []
  page.on('pageerror', error => pageErrors.push(error.message))
  await page.waitForSelector('#rdp-connect')
  const info = await page.evaluate(() => window.rdpPrototype.info())
  assert.equal(info.available, true); assert.equal(info.backend, 'FreeRDP'); assert.equal(info.rendering, 'frames')
  assert.equal(await application.evaluate(({ app }) => app.getPath('userData')), userData)
  // This override exists only in this disposable test process. It approves the
  // freshly generated loopback certificate's exact SHA-256 and rejects any other
  // request; production certificate validation remains untouched.
  await application.evaluate(({ dialog }, expected) => {
    globalThis.__rdpFixtureCertificates = { approved: 0, rejected: 0 }
    dialog.showMessageBox = async (_window, options) => {
      const detail = String(options?.detail || ''), match = detail.match(/SHA256:\s*([a-f0-9:]+)/i)
      const actual = match ? match[1].replace(/:/g, '').toLowerCase() : ''
      const approved = ['验证 RDP 服务器证书', 'RDP 服务器证书发生变化'].includes(options?.message) && detail.includes(expected.endpoint) && actual === expected.fingerprint
      globalThis.__rdpFixtureCertificates[approved ? 'approved' : 'rejected']++
      return { response: approved ? 1 : 0, checkboxChecked: false }
    }
  }, { fingerprint, endpoint: `127.0.0.1:${listening.port}` })
  await page.locator('#rdp-host').fill('127.0.0.1')
  await page.locator('#rdp-port').fill(String(listening.port))
  await page.locator('#rdp-username').fill('fixture')
  await page.locator('#rdp-domain').fill('fixture')
  await page.locator('#rdp-password').fill(secret)
  await page.locator('#rdp-connect').click()
  await page.waitForSelector('.rdp-tab[data-state="connected"]', { timeout: 25000 })
  await until(async () => (await canvasPixel(page, 4, 5)).join(',') === '33,66,99,255', 10000, 'authenticated RDP bitmap in Canvas')
  const display = await page.locator('.rdp-frame-canvas:visible').evaluate(canvas => {
    const rect = canvas.getBoundingClientRect()
    return { width: canvas.width, height: canvas.height, viewportWidth: Math.floor(rect.width),
      viewportHeight: Math.floor(rect.height), density: window.devicePixelRatio }
  })
  const density = Math.min(display.density, 3840 / display.viewportWidth, 2160 / display.viewportHeight)
  assert.equal(display.width, Math.floor(display.viewportWidth * density) & ~1)
  assert.equal(display.height, Math.floor(display.viewportHeight * density))
  assert(events.some(event => event.type === 'authenticated'))
  const decisions = await application.evaluate(() => globalThis.__rdpFixtureCertificates)
  assert.equal(decisions.approved, 1); assert.equal(decisions.rejected, 0)
  const helpers = await until(async () => { const values = await childHelperPids(application.process().pid); return values.length ? values : null }, 5000, 'owned native helper PID')
  helpers.forEach(pid => helperPids.add(pid))
  assert.equal(helpers.length, 1)
  assert.equal(await page.locator('.rdp-session-toolbar').count(), 0)
  const hidden = await page.locator('.rdp-native-viewport:visible').boundingBox()
  await page.locator('#rdp-toolbar-toggle').click()
  await page.waitForSelector('.rdp-session-toolbar')
  const expanded = await page.locator('.rdp-native-viewport:visible').boundingBox()
  assert.deepEqual(expanded, hidden)
  await page.locator('#rdp-toolbar-toggle').click()
  assert.equal(await page.locator('.rdp-session-toolbar').count(), 0)
  assert.deepEqual(await page.locator('.rdp-native-viewport:visible').boundingBox(), hidden)

  peer.stdin.write('{"type":"update","seq":7}\n')
  const update = await until(() => events.find(event => event.type === 'update-sent' && event.seq === 7), 5000, 'peer update')
  assert.equal(update.ok, true)
  await until(async () => (await canvasPixel(page, update.rect.x, update.rect.y)).join(',') === '7,0,173,255', 10000, 'dirty RDP update in Canvas')
  await mkdir(screenshotDirectory, { recursive: true })
  const screenshot = join(screenshotDirectory, 'synthetic-rdp-fixture.png')
  await page.screenshot({ path: screenshot, animations: 'disabled' })

  // Map a known remote coordinate through the same contain-fit geometry used by
  // the UI, then exercise genuine browser input rather than calling IPC directly.
  // An OS foreground window is a production input precondition. Activate only
  // that window; the first click still has to focus and authorize the viewport.
  await application.evaluate(({ BrowserWindow }) => { const window = BrowserWindow.getAllWindows()[0]; window.show(); window.focus() })
  await until(async () => await page.evaluate(() => document.hasFocus()) && await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isFocused()), 5000, 'prototype foreground window')
  const point = await page.locator('.rdp-frame-canvas:visible').evaluate(canvas => {
    const rect = canvas.getBoundingClientRect(), scale = Math.min(rect.width / canvas.width, rect.height / canvas.height)
    return { x: rect.x + (rect.width - canvas.width * scale) / 2 + 12.5 * scale, y: rect.y + (rect.height - canvas.height * scale) / 2 + 13.5 * scale }
  })
  await page.mouse.move(point.x, point.y)
  await page.mouse.down()
  try {
    const pressed = await until(() => events.find(event => event.type === 'pointer' && (event.flags & 0x9000) === 0x9000), 5000, 'pointer down at protocol peer')
    assert.equal(pressed.x, 12); assert.equal(pressed.y, 13)
  } catch (error) {
    const focus = await page.evaluate(() => ({ focused: document.hasFocus(), element: document.activeElement?.className, viewportFocused: Boolean(document.querySelector('.rdp-native-viewport.is-focused')), canvas: [...document.querySelectorAll('canvas')].map(canvas => ({ width: canvas.width, height: canvas.height })) }))
    const nativeFocus = await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isFocused())
    throw new Error(`${error.message}; input diagnostics: ${JSON.stringify({ focus, nativeFocus, pointers: events.filter(event => event.type === 'pointer').slice(-12) })}`)
  }
  await page.mouse.up()
  await page.keyboard.down('KeyA'); await page.keyboard.up('KeyA')
  await until(() => events.find(event => event.type === 'unicode' && event.unit === 97 && (event.flags & 0x8000) === 0), 5000, 'typed a at protocol peer')
  await page.keyboard.press('ArrowLeft')
  await until(() => events.find(event => event.type === 'key' && event.code === 0x4b && (event.flags & 0x8000) === 0), 5000, 'left arrow down at protocol peer')
  await until(() => events.find(event => event.type === 'key' && event.code === 0x4b && (event.flags & 0x8000) !== 0), 5000, 'left arrow release at protocol peer')
  await until(() => events.find(event => event.type === 'pointer' && event.flags === 0x1000), 5000, 'pointer release at protocol peer')

  await page.locator('#rdp-new-connection').click()
  await page.waitForSelector('#rdp-connection-form')
  assert.equal(await page.locator('.rdp-native-viewport:visible').count(), 0)
  assert.equal(await page.locator('#rdp-password').inputValue(), '')
  await page.locator('.rdp-tab-select').click()
  await page.waitForSelector('.rdp-native-viewport:visible')
  await until(async () => (await canvasPixel(page, update.rect.x, update.rect.y)).join(',') === '7,0,173,255', 5000, 'tab retained desktop')
  await page.locator('#rdp-pause').click()
  await page.waitForSelector('#rdp-pause-overlay')
  assert.equal(await page.locator('.rdp-native-viewport:visible').count(), 0)
  await page.locator('#rdp-resume').click()
  await page.locator('#rdp-pause-overlay').waitFor({ state: 'detached' })
  await until(async () => (await canvasPixel(page, update.rect.x, update.rect.y)).join(',') === '7,0,173,255', 5000, 'resume full-frame baseline')
  await page.locator('.rdp-tab-close').click()
  await page.waitForSelector('#rdp-connection-form')
  await until(() => helpers.every(pid => !alive(pid)), 6000, 'helper cleanup after tab close')
  assert.deepEqual(pageErrors, []); assert.equal(peerProtocolError, false)
  return { actualElectron: true, nativeBackend: 'FreeRDP 3.33.1', peer: 'loopback synthetic RDP/NLA fixture', knownCertificateOnly: true, isolatedData: true, bitmapRoundtrip: true, dirtyUpdate: true, browserKeyboardAndPointer: true, toolbarDefaultHidden: true, toolbarSpace: 0, formHidesDesktop: true, pauseResume: true, helperCleanup: true, pageErrors, screenshot, performanceClaim: 'No Windows or cross-ocean performance measurement.' }
}

let timer
try {
  const result = await Promise.race([check(), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Electron smoke total timeout')), 90000) })])
  console.log(JSON.stringify(result))
} catch (error) {
  // Locator diagnostics can include fill() arguments, so redact before printing.
  console.error(String(error?.stack || error).split(secret).join('[redacted]'))
  process.exitCode = 1
} finally {
  clearTimeout(timer)
  await cleanup()
}
