'use strict'
const { dialog, screen, clipboard } = require('electron')
const { spawn } = require('node:child_process')
const { randomUUID } = require('node:crypto')
const { existsSync } = require('node:fs')
const { join } = require('node:path')
const { connectRequest, boundsRequest, inputRequest, EnvelopeDecoder, JsonLineDecoder, cleanMetrics, nativeReasonCode } = require('./protocol.cjs')
const { createFileChannel } = require('./files-channel.cjs')
const { createClipboardController } = require('./clipboard.cjs')
const { createFileDragController, saveClipboardFiles } = require('./file-drag.cjs')
const { createCertificateTrustStore } = require('./certificate-trust.cjs')
const { createControlsWindow } = require('./controls-window.cjs')


function createRdpRuntime({ window, helperFile, helperTemp, dataPath, trustFile, pasteboardFile, dragBridgeFile, notify, activity = () => {}, selectOnConnect = true, trustStore }) {
const supported = ['win32', 'darwin'].includes(process.platform)
let obstructed = false
const sessions = new Map()
const children = new Set()
let suspended = false, disposed = false, selectedSessionId = null, certificateOwner = null, ownerHidden = false
const controls = process.platform === 'win32' ? createControlsWindow(window, () =>
  !disposed && !suspended && !obstructed && [...sessions.values()].some(s => s.state === 'connected' && !s.closing)
) : null
let clipboardController, fileDrags, certificateTrust
// The native window can already be fullscreen before a session is selected.
let windowFullscreen = window.isFullScreen()
let fullscreenSession = null
function publishFullscreen(session) {
  const enabled = Boolean(windowFullscreen && (controls ? selectedSessionId === session.id && session.visible && !suspended : active(session)))
  if (Boolean(session.fullscreen) === enabled) return
  session.fullscreen = enabled
  emit({ id: session.id, type: 'fullscreen', enabled })
}
function setWindowFullscreen(enabled) {
  windowFullscreen = enabled
  if (!enabled) fullscreenSession = null
  for (const session of sessions.values()) publishFullscreen(session)
}
function restoreSessionWindow() {
  if (!fullscreenSession) return
  fullscreenSession = null
  if (!window.isDestroyed()) window.setFullScreen(false)
}
function inputFocused(session) {
  return !session.modal && active(session) && session.state === 'connected' && (process.platform === 'win32' ? session.inputCaptured === true : session.focused && window.isFocused())
}
function refreshInputRouting() {
  const session = sessions.get(selectedSessionId)
  const captured = Boolean(session && inputFocused(session))
  if (window && !window.isDestroyed() && !window.webContents.isDestroyed()) window.webContents.setIgnoreMenuShortcuts?.(captured)
  const explicit = session && session.dropAuthorized === true && active(session) && window.isFocused()
  clipboardController?.activate(captured || explicit ? session : null)
}
function clipboardNotice(session, code) {
  const message = {
    'clipboard-local-changed': '本机剪贴板已变化，已取消本次操作并保留新内容，请重试。',
    'clipboard-too-large': '文件清单或大小超过本次传输限制。',
    'clipboard-generation-changed': '远端复制内容已变化，请重新复制后重试。',
    'clipboard-not-ready': 'Windows 剪贴板同步未就绪，请检查远程桌面是否允许剪贴板重定向后重试。',
    'clipboard-unsupported': '当前系统或远端策略不支持这项剪贴板操作。',
    'clipboard-timeout': '剪贴板或文件传输超时，请检查连接后重试。'
  }[code] || '剪贴板或文件传输未完成，请检查连接后重试。'
  emit({ id: session.id, type: 'clipboard-status', state: 'error', message })
}
const messages = {
  'backend-unavailable': '尚未构建当前平台的原生 RDP 后端。',
  'certificate-required': '服务器证书需要验证，连接未继续。',
  'certificate-confirmation': '请在系统证书窗口中确认服务器身份。',
  'authenticating': '正在登录 Windows…',
  'certificate-trust-unavailable': '无法读取或保存 RDP 证书信任记录，连接已停止。',
  'authentication-failed': '认证失败，请检查账号、域及密码。',
  'connect-timeout': '连接超时。',
  'native-error': '原生 RDP 连接失败。',
  'native-exit': '原生 RDP 进程已退出。',
  'native-protocol-error': '原生后端返回了无效数据。',
  'presenter-timeout': '画面消费超时，已关闭远程桌面连接。',
  'unavailable-network-mode': '该后端不支持此逐会话网络模式。',
  'native-unavailable': '系统 RDP 控件或所需接口不可用。',
  'native-backpressure': '原生输入队列超限，已关闭连接以避免按键或控制消息丢失。',
  'invalid-parent-handle': '无法识别所属的 Windows 窗口。',
  'parent-owner-unavailable': '无法验证 Windows 窗口所属进程。',
  'parent-owner-mismatch': 'Windows 窗口与连接进程不匹配。',
  'unavailable-com-interface': '系统 RDP 控件缺少所需接口。',
  'unavailable-activex-window': '无法创建系统 RDP 控件窗口。',
  'unavailable-dpi-context': '无法匹配 Windows 窗口的缩放上下文。',
  'unavailable-windows-dpi-api': '当前 Windows 缺少所需的窗口缩放接口。',
  'unavailable-activex-or-com-failure': '系统 RDP 控件或 COM 初始化失败。',
  'invalid-command-or-com-failure': '原生 RDP 命令或控件调用失败。',
  'invalid-input-stream': '原生 RDP 控制数据无效，连接已停止。',
  'invalid-input-or-native-start-failure': '原生 RDP 初始化数据或启动失败。',
  'activex-connect-failure': '系统 RDP 控件无法开始连接。',
  'input-release-failed': '无法释放远程按键，连接已停止。',
  'argv-not-supported': '原生 RDP 后端不接受命令行连接参数。',
  'native-ui-failure': 'Windows RDP 控件界面发生错误。'
}
function info() { return { platform: process.platform, floatingControls: Boolean(controls), backend: process.platform === 'win32' ? 'Microsoft RDP' : 'FreeRDP', rendering: process.platform === 'win32' ? 'native' : 'frames', available: supported && existsSync(helperFile), reason: supported && existsSync(helperFile) ? undefined : messages['backend-unavailable'], versions: { electron: process.versions.electron } } }
function emit(event) { if (window && !window.isDestroyed() && !window.webContents.isDestroyed()) notify(event) }
function find(id) { if (typeof id !== 'string' || !sessions.has(id)) throw new Error('unknown-session'); return sessions.get(id) }
function displayed(session) { return selectedSessionId === session.id && !suspended && !ownerHidden && (!obstructed || (controls && session.state === 'connected')) && session.visible && window && !window.isDestroyed() && !window.isMinimized() }
function active(session) { return !obstructed && displayed(session) }
function workspaceFocused(session) {
  return window.isFocused() || Boolean(controls && session.desktopFocused && active(session))
}
// The selected Windows desktop can still be in view while another application
// has focus. Only undo a throttling change made by this runtime.
let drawingSession = null
function keepDrawing(session, visible) {
  if (!controls || window.isDestroyed() || window.webContents.isDestroyed()) return
  const contents = window.webContents
  if (visible && session.state === 'connected') {
    if (drawingSession === null && contents.getBackgroundThrottling()) {
      contents.setBackgroundThrottling(false)
      drawingSession = session.id
    }
  } else if (drawingSession === session.id) {
    drawingSession = null
    contents.setBackgroundThrottling(true)
  }
}
function nativeRect(session) {
  if (window.isDestroyed()) return session.rect
  const factor = screen.getDisplayMatching(window.getBounds()).scaleFactor
  if (process.platform === 'darwin') return { ...session.rect, scaleFactor: factor }
  return Object.fromEntries(Object.entries(session.rect).map(([key, value]) => [key, ['width', 'height'].includes(key) ? Math.max(1, Math.round(value * factor)) : Math.round(value * factor)]))
}
// Focus and popup layout are independent of the native desktop. Only send
// a Windows surface update when the effective host geometry/visibility changes.
function sendBounds(session, visible, focused) {
  // Hidden renderer views use a 1x1 placeholder. Freeze the last physical
  // rectangle until a selected tab has a real viewport again, even across DPI changes.
  const rect = controls && !visible && session.nativeRect ? session.nativeRect : nativeRect(session)
  const packet = { type: 'bounds', rect, visible, focused }
  if (controls) {
    if (visible) {
      // Local fitting (DPI or title bar changes) is independent of the server.
      // Only the parent window's content size authorizes a new display request.
      const { width, height } = session.surface
      if (!session.viewport || session.viewport.width !== width || session.viewport.height !== height || session.state !== 'connected') {
        session.viewport = { width, height, pixels: { width: rect.width, height: rect.height } }
      }
      packet.displayWidth = session.viewport.pixels.width
      packet.displayHeight = session.viewport.pixels.height
      if (session.state === 'connecting' && session.startupCovered) packet.startupCovered = true
    }
    const layout = JSON.stringify(packet)
    if (session.nativeLayout === layout) return
    if (send(session, packet)) {
      session.nativeLayout = layout
      session.nativeRect = rect
    }
  } else send(session, packet)
}
function send(session, message) {
  if (session.closing) return false
  if (session.child.stdin.destroyed) { abort(session, 'native-exit'); return false }
  const data = Buffer.from(JSON.stringify(message) + '\n')
  if (data.length > 65536) { data.fill(0); throw new Error('command-too-large') }
  if (session.child.stdin.writableLength + data.length > 128 * 1024) { data.fill(0); abort(session, 'native-backpressure'); return false }
  try { session.child.stdin.write(data, error => { data.fill(0); if (error) abort(session, 'native-exit') }) }
  catch { data.fill(0); abort(session, 'native-exit'); return false }
  return true
}
function abort(session, code) {
  if (session.closing) return
  keepDrawing(session, false)
  controls?.hide(session.id)
  state(session, 'error', code)
  session.visible = false; session.focused = false; session.inputCaptured = false; session.dropAuthorized = false
  refreshInputRouting()
  session.files?.cancel(); session.fileSave?.abort(); clipboardController?.disposeSession(session); fileDrags?.cancelSession(session.id)
  session.closing = true
  session.certAbort?.abort()
  clearTimeout(session.connectTimer); clearTimeout(session.frameTimer)
  sessions.delete(session.id)
  if (selectedSessionId === session.id) selectedSessionId = null
  session.child.stdin.destroy()
  session.child.kill('SIGKILL')
}
function state(session, value, code) {
  if (session.closing) return
  const safeCode = typeof code === 'string' && Object.hasOwn(messages, code) ? code : nativeReasonCode(code) ?? (['error', 'certificate-required'].includes(value) ? 'native-error' : undefined)
  const message = messages[safeCode] ?? (safeCode?.startsWith('rdp-disconnected-') ? `RDP 连接已断开（系统代码 ${safeCode.slice('rdp-disconnected-'.length)}）。` : safeCode?.startsWith('activex-fatal-') ? `Windows RDP 控件发生错误（系统代码 ${safeCode.slice('activex-fatal-'.length)}）。` : undefined)
  if (session.id === fullscreenSession && value !== 'connected') restoreSessionWindow()
  session.state = value
  if (value !== 'connecting') clearTimeout(session.connectTimer)
  emit({ id: session.id, type: 'state', state: value, code: safeCode, message })
  refreshInputRouting()
}
function ack(session, seq) {
  if (session.pendingFrame !== seq) return
  clearTimeout(session.frameTimer); session.pendingFrame = null
  send(session, { type: 'frame-ack', seq })
}
function hide(session) {
  keepDrawing(session, false)
  session.desktopFocused = false
  controls?.hide(session.id)
  session.focused = false; session.inputCaptured = false
  send(session, { type: 'release-input' })
  sendBounds(session, false, false)
  if (session.pendingFrame) ack(session, session.pendingFrame)
  refreshInputRouting()
}
function stop(session, announce = true) {
  if (session.id === fullscreenSession) restoreSessionWindow()
  if (session.closing) return
  session.visible = false; session.focused = false; session.inputCaptured = false; session.dropAuthorized = false
  refreshInputRouting()
  session.files?.cancel(); session.fileSave?.abort(); clipboardController?.disposeSession(session); fileDrags?.cancelSession(session.id)
  hide(session)
  send(session, { type: 'disconnect' })
  session.closing = true
  session.certAbort?.abort()
  clearTimeout(session.connectTimer); clearTimeout(session.frameTimer)
  session.child.stdin.end()
  session.killTimer = setTimeout(() => session.child.kill('SIGKILL'), 2000)
  session.killTimer.unref()
  sessions.delete(session.id)
  if (selectedSessionId === session.id) selectedSessionId = null
  if (announce) emit({ id: session.id, type: 'state', state: 'closed' })
}
function fail(session, code) { state(session, 'error', code); stop(session, false) }
function syncInputBlock(session) {
  if (!controls) return
  const blocked = obstructed || Boolean(session.modal)
  if (Boolean(session.inputBlocked) === blocked) return
  if (blocked) session.inputCaptured = false
  if (send(session, { type: 'input-blocked', blocked })) session.inputBlocked = blocked
}
function applyBounds(session) {
  syncInputBlock(session)
  publishFullscreen(session)
  // The Windows desktop has its own native focus, independent of Chromium.
  // The host separately checks the actual foreground root; this grants input
  // permission without programmatically stealing focus from local toolbar buttons.
  const visible = displayed(session)
  keepDrawing(session, visible)
  const focused = visible && (process.platform === 'win32' || !obstructed && session.focused && window.isFocused())
  sendBounds(session, visible, focused)
  syncControls(session)
}
function syncControls(session) {
  if (!controls) return
  if (active(session) && session.state === 'connected') controls.update(session, screen.getDisplayMatching(window.getBounds()).scaleFactor)
  else controls.hide(session.id)
}
async function certificate(session, event) {
  const original = typeof event.fingerprint === 'string' ? event.fingerprint : ''
  const fingerprint = original.replace(/:/g, '').toLowerCase()
  if (!/^[a-f0-9:]+$/i.test(original) || !/^[a-f0-9]{64}$/.test(fingerprint) || session.closing) { send(session, { type: 'certificate-decision', fingerprint: original, accept: false }); return }
  session.certificateRequest = { fingerprint: original, changed: event.changed === true }
  await confirmPendingCertificate()
}
async function confirmPendingCertificate() {
  const session = sessions.get(selectedSessionId)
  if (!session?.certificateRequest || certificateOwner || suspended || obstructed || !window.isFocused() || session.closing) return
  const event = session.certificateRequest
  certificateOwner = session.id
  const controller = new AbortController()
  session.certAbort = controller
  let accepted = false, deferred = false
  const current = () => !suspended && !session.closing && selectedSessionId === session.id && session.certificateRequest === event && !controller.signal.aborted
  try {
    const trust = await certificateTrust.check(session.host, session.port, event.fingerprint)
    if (!current()) return
    if (trust === 'trusted') { accepted = true; return }
    if (!window.isFocused()) { deferred = true; return }
    // A previously approved fingerprint is the only path without a prompt.
    hide(session)
    const changed = trust === 'changed' || event.changed
    const result = await dialog.showMessageBox(window, { type: 'warning', message: changed ? 'RDP 服务器证书发生变化' : '验证 RDP 服务器证书', detail: `${session.endpoint}\nSHA256: ${event.fingerprint}\n${changed ? '与已信任的证书不一致，请核对服务器身份后再更新信任。' : '核对该指纹后可保存信任；以后此地址和端口使用相同证书时不再询问。'}`, buttons: ['取消', changed ? '更新信任并连接' : '信任并连接'], defaultId: 0, cancelId: 0, noLink: true, signal: controller.signal })
    if (result.response === 1 && current()) {
      await certificateTrust.approve(session.host, session.port, event.fingerprint)
      accepted = current()
    }
  } catch {
    if (!session.closing && !controller.signal.aborted) fail(session, 'certificate-trust-unavailable')
  } finally {
    session.certAbort = null
    certificateOwner = null
    const waitingForUnlock = controller.signal.reason === 'locked' && !session.closing && session.certificateRequest === event
    if (!waitingForUnlock && (!deferred || !current())) {
      if (session.certificateRequest === event) session.certificateRequest = null
      send(session, { type: 'certificate-decision', fingerprint: event.fingerprint, accept: accepted })
      applyBounds(session)
    }
    void confirmPendingCertificate().catch(() => {})
  }
}
function nativeEvent(session, event) {
  if (!event || typeof event !== 'object' || session.closing) return
  if (controls && event.type === 'desktop-focus') {
    session.desktopFocused = event.focused === true && active(session) && !session.inputBlocked
    if (!session.desktopFocused) session.inputCaptured = false
    refreshInputRouting()
    return
  }
  if (event.type === 'file-channel') { session.files?.observe(event.packet); return }
  if (event.type === 'input-released' || event.type === 'input-captured' || event.type === 'input-capture-lost') {
    session.inputCaptured = event.type === 'input-captured' && !session.inputBlocked && active(session)
    if (!session.inputCaptured) session.focused = false
    if (event.type === 'input-released') emit({ id: session.id, type: event.type })
    refreshInputRouting()
  } else if (event.type === 'local-files-dropped') {
    if (active(session) && !suspended) void dropFiles(session, event.paths).catch(() => clipboardNotice(session))
  } else if (event.type === 'clipboard-capabilities') {
    session.clipboardCapabilities = { text: event.text === true, files: event.files === true, manualSync: event.manualSync === true, nativeDrop: event.nativeDrop === true }
    emit({ id: session.id, type: 'metrics', metrics: { clipboardText: event.text === true, clipboardFiles: event.files === true, manualClipboardSync: event.manualSync === true, nativeFileDrop: event.nativeDrop === true } })
  } else if (typeof event.type === 'string' && event.type.startsWith('clipboard-')) {
    void Promise.resolve(clipboardController?.observe(session, event)).catch(() => clipboardNotice(session))
  } else if (event.type === 'frame') {
    if (session.pendingFrame !== null) return fail(session, 'native-protocol-error')
    session.pendingFrame = event.seq
    session.desktop = { width: event.width, height: event.height }
    if (!active(session)) { ack(session, event.seq); return }
    emit({ id: session.id, type: 'frame', frame: { seq: event.seq, rect: event.rect, width: event.width, height: event.height, stride: event.stride, format: event.format, data: event.data } })
    session.frameTimer = setTimeout(() => fail(session, 'presenter-timeout'), 8000)
  } else if (event.type === 'state') {
    const mapped = { disconnected: 'closed', failed: 'error' }[event.state] ?? event.state
    if (['connecting', 'connected', 'closed', 'error', 'certificate-required'].includes(mapped)) {
      state(session, mapped, mapped === 'certificate-required' ? 'certificate-required' : event.code)
      // Reveal the native desktop on login, without waiting for the first
      // toolbar layout or the host's periodic visibility check.
      if (controls && mapped === 'connected' && displayed(session)) applyBounds(session)
      if (['closed', 'error', 'certificate-required'].includes(mapped)) stop(session, false)
    }
  } else if (event.type === 'error') fail(session, event.code)
  else if (event.type === 'metrics') emit({ id: session.id, type: 'metrics', metrics: cleanMetrics(event.metrics ?? event) })
  else if (event.type === 'transport') emit({ id: session.id, type: 'metrics', metrics: cleanMetrics({ transport: event.actual ?? 'unknown', udpNegotiated: event.udpNegotiated ?? null }) })
  else if (event.type === 'ready') emit({ id: session.id, type: 'metrics', metrics: cleanMetrics({ backendVersion: event.version ?? 'unknown', rendererKind: event.rendererKind ?? event.rendering ?? 'unknown' }) })
  else if (event.type === 'certificate') void certificate(session, event).catch(() => {})
  else if (event.type === 'activity' && active(session) && (session.focused || session.inputCaptured) && workspaceFocused(session)) { activity(); emit({ id: session.id, type: 'activity' }) }
}
function setSuspended(value) {
  if (suspended === value) return
  if (value) restoreSessionWindow()
  suspended = value
  for (const session of sessions.values()) {
    send(session, { type: 'suspend', locked: value })
    if (value) { session.certAbort?.abort('locked'); hide(session) }
    applyBounds(session)
  }
  emit({ type: 'lock', locked: value })
  if (!value) void confirmPendingCertificate().catch(() => {})
  if (value) { fileDrags?.dispose(); for (const session of sessions.values()) { session.files?.cancel(); session.fileSave?.abort(); clipboardController?.cancelPending?.(session) } }
  refreshInputRouting()
}
async function dropFiles(session, paths) {
  if (!active(session) || suspended) throw new Error('inactive-session')
  // A native/DOM drop is an explicit per-session user gesture even while the
  // source file manager still owns OS keyboard focus.
  session.dropAuthorized = true
  window.focus?.()
  clipboardController.activate(session)
  try {
    await clipboardController.toRemote(session, paths)
    if (!active(session) || suspended || session.closing) throw new Error('inactive-session')
    if (!send(session, { type: 'key', action: 'paste' })) throw new Error('paste-failed')
    emit({ id: session.id, type: 'clipboard-status', state: 'ready', message: '文件已交给远端当前窗口粘贴。' })
  } finally { session.dropAuthorized = false; refreshInputRouting() }
}
const handlers = new Map(), listeners = []
function listen(target, event, handler) { target.on(event, handler); listeners.push(() => target.removeListener(event, handler)) }
function register(method, handler, allowSuspended = false) { handlers.set(method, { handler, allowSuspended }) }
certificateTrust = trustStore || createCertificateTrustStore(trustFile)
  let filesNative = null, dragBridge = null
  if (process.platform === 'darwin') {
    try { filesNative = require(pasteboardFile) } catch {}
    try { dragBridge = require(dragBridgeFile) } catch {}
  }
  clipboardController = createClipboardController({
    clipboard, filesNative, send, platform: process.platform, stagingRoot: join(dataPath, 'clipboard-files'),
    isAllowed: session => !session.closing && (inputFocused(session) || session.dropAuthorized === true && active(session) && window.isFocused()),
    emit(event) {
      const session = sessions.get(event.id)
      if (!session) return
      if (event.type === 'clipboard-files') { session.clipboardFiles = event.files; session.clipboardGeneration = event.generation; emit(event) }
      else if (event.type === 'clipboard-error') clipboardNotice(session, event.code)
      else if (event.type === 'clipboard-status') {
        if (Number.isSafeInteger(event.generation) && event.generation < session.clipboardGeneration) return
        if (event.state === 'error') clipboardNotice(session, event.code)
        else emit({ ...event, message: event.message || (event.kind === 'files' ? event.state === 'busy' ? '正在准备文件，完成后可在本机粘贴。' : event.state === 'ready' ? '本机文件剪贴板已就绪，可以粘贴。' : undefined : undefined) })
      }
    }
  })
  fileDrags = createFileDragController({ bridge: dragBridge, handle: () => window.getNativeWindowHandle(), materialize: session => clipboardController.materialize(session), notify: clipboardNotice })
  listen(window.webContents, 'before-input-event', () => refreshInputRouting())
  
  listen(window, 'blur', () => {
    for (const session of sessions.values()) {
      session.inputCaptured = false
      if (controls) {
        if (active(session)) send(session, { type: 'sync-focus' })
      } else {
        send(session, { type: 'release-input' })
        applyBounds(session)
      }
    }
    refreshInputRouting()
  })
  listen(window, 'focus', () => {
    for (const session of sessions.values()) {
      if (!controls) applyBounds(session)
      else if (active(session)) send(session, { type: 'sync-focus' })
    }
    refreshInputRouting()
    void confirmPendingCertificate().catch(() => {})
  })
  listen(window, 'enter-full-screen', () => setWindowFullscreen(true))
  listen(window, 'leave-full-screen', () => setWindowFullscreen(false))
  listen(window, 'minimize', () => { for (const session of sessions.values()) hide(session) })
  listen(window, 'restore', () => {
    if (controls && window.isVisible()) ownerHidden = false
    for (const session of sessions.values()) applyBounds(session)
  })
  if (controls) {
    let origin = window.getContentBounds()
    const position = () => {
      const current = window.getContentBounds()
      const moved = current.x !== origin.x || current.y !== origin.y
      origin = current
      const session = sessions.get(selectedSessionId)
      if (!session || !displayed(session)) return
      // Only a signal crosses IPC. Win32 reads its owner's physical origin
      // directly, so renderer coordinates cannot position a top-level window.
      if (moved) send(session, { type: 'position' })
      syncControls(session)
    }
    listen(window, 'move', position)
    listen(window, 'moved', position)
    listen(window, 'show', () => { ownerHidden = false; for (const session of sessions.values()) applyBounds(session) })
    listen(window, 'hide', () => { ownerHidden = true; for (const session of sessions.values()) hide(session) })
  }
  if (supported) {
    let previousScale = screen.getDisplayMatching(window.getBounds()).scaleFactor
    const updateNativeBounds = () => {
      const scale = screen.getDisplayMatching(window.getBounds()).scaleFactor
      if (scale === previousScale) return
      previousScale = scale
      for (const session of sessions.values()) applyBounds(session)
    }
    listen(window, 'move', updateNativeBounds)
    listen(window, 'moved', updateNativeBounds)
  }

  listen(screen, 'display-metrics-changed', () => { for (const session of sessions.values()) applyBounds(session) })

  register('info', info, true)
  register('connected', id => find(id).state === 'connected')
  register('connected-port', id => {
    const session = find(id)
    if (session.state !== 'connected' || session.closing || !active(session)) throw new Error('请先打开已连接的远程桌面')
    return session.port
  })
  function connect(value) {
    if (!info().available) throw new Error('backend-unavailable')
    if (sessions.size >= 4) throw new Error('session-limit')
    const request = connectRequest(value)
    const child = spawn(helperFile, [], { cwd: join(helperFile, '..'), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...(helperTemp ? { TEMP: helperTemp, TMP: helperTemp } : {}), WLOG_LEVEL: 'ERROR' } })
    children.add(child)
    const id = randomUUID(), rect = { x: 0, y: 48, width: 1, height: 1 }
    const session = { id, child, rect, host: request.host, port: request.port, endpoint: `${request.host}:${request.port}`, desktop: { width: request.width, height: request.height }, visible: false, focused: false, closing: false, pendingFrame: null, state: 'connecting', eventsThisSecond: 0, eventSecond: 0 }
    sessions.set(id, session)
    if (selectOnConnect) {
      const previous = sessions.get(selectedSessionId)
      if (previous) {
        previous.certAbort?.abort()
        previous.visible = false
        hide(previous)
        publishFullscreen(previous)
      }
      selectedSessionId = id
    }
    const decoder = process.platform === 'win32' ? new JsonLineDecoder(event => nativeEvent(session, event)) : new EnvelopeDecoder(event => nativeEvent(session, event))
    child.stdout.on('data', data => { try { decoder.write(data) } catch { fail(session, 'native-protocol-error') } })
    child.stderr.on('data', () => {}) // Native library diagnostics are never copied to UI/logs; may contain endpoint data.
    child.stdin.on('error', () => { if (!session.closing) fail(session, 'native-exit') })
    child.on('error', () => { children.delete(child); fail(session, 'backend-unavailable') })
    child.on('close', () => { children.delete(child); clearTimeout(session.killTimer); if (!session.closing) { try { decoder.finish() } catch { return fail(session, 'native-protocol-error') }; state(session, 'closed', 'native-exit'); stop(session, false) } })
    const handle = window.getNativeWindowHandle()
    const parentHandle = (handle.length === 8 ? handle.readBigUInt64LE(0) : BigInt(handle.readUInt32LE(0))).toString(16)
    const display = process.platform === 'darwin' ? { scaleFactor: screen.getDisplayMatching(window.getBounds()).scaleFactor } : {}
    send(session, { type: 'connect', ...request, ...display, parentHandle, rect, visible: false, focused: false })
    syncInputBlock(session)
    request.password = ''; if (value && typeof value === 'object') value.password = ''
    session.connectTimer = setTimeout(() => fail(session, 'connect-timeout'), 45000)
    return { id }
  }
  register('connect', value => connect(value))
  register('activate', id => {
    if (id !== null) find(id)
    if (fullscreenSession && id !== fullscreenSession) restoreSessionWindow()
    const previous = sessions.get(selectedSessionId)
    if (previous && previous.id !== id) { previous.certAbort?.abort(); hide(previous) }
    if (id !== null && selectedSessionId !== id) { const target = sessions.get(id); target.visible = false; target.focused = false; target.inputCaptured = false }
    selectedSessionId = id
    if (previous && previous.id !== id) publishFullscreen(previous)
    if (id !== null) applyBounds(sessions.get(id))
    refreshInputRouting()
    void confirmPendingCertificate().catch(() => {})
  }, true)
  register('bounds', value => {
    // A native disconnect may finish before the renderer's last hide arrives.
    if (value?.visible === false && typeof value.id === 'string' && !sessions.has(value.id)) return
    const session = find(value?.id), [width, height] = window.getContentSize()
    const bounds = boundsRequest(value, { width, height })
    // Never let a background measurement replace the next tab's geometry,
    // modal state or toolbar. Activation requests a fresh measurement.
    if (controls && value.visible === true && (!bounds.visible || selectedSessionId !== session.id)) return
    const floating = controls && value.floating === true ? bounds.overlays : undefined
    const modal = Boolean(floating && value.modal === true)
    if (controls && bounds.visible) {
      const previous = session.surface
      const fullscreen = session.state === 'connected' && windowFullscreen
      const measured = value.windowFrame
      // Electron rounds fractional DPI to DIPs. An older renderer measurement
      // must not become the authoritative layout for a newly resized window.
      const resized = measured && (Math.abs(measured.width - width) > 1 || Math.abs(measured.height - height) > 1)
      // Keep a parked tab offscreen until the first current-size measurement.
      if (resized && !session.visible && session.state === 'connected') return
      const stale = measured && (measured.fullscreen !== fullscreen || resized)
      const unchanged = previous && previous.width === width && previous.height === height && previous.fullscreen === fullscreen
      // The Windows child owns actual keyboard capture. Only a change to
      // modal state needs to revisit input routing for an unchanged desktop.
      if (session.state === 'connected' && unchanged && !stale && active(session) &&
          floating && session.controls && modal === session.modal) {
        session.focused = bounds.focused
        session.controls = floating
        syncControls(session)
        return
      }
      if (session.state === 'connected' && previous && (unchanged || stale)) {
        bounds.rect = previous.rect
      } else {
        session.surface = { width, height, fullscreen, rect: bounds.rect }
      }
    }
    const startupCovered = !floating && session.state === 'connecting' && bounds.overlays?.some(box =>
      box.x === 0 && box.y === 0 && box.width === bounds.rect.width && box.height === bounds.rect.height)
    if (!bounds.visible && fullscreenSession === session.id && !window.isMinimized()) restoreSessionWindow()
    if (session.visible && !bounds.visible) hide(session)
    Object.assign(session, { rect: bounds.rect, visible: bounds.visible, focused: bounds.focused,
      startupCovered, controls: floating, modal })
    applyBounds(session)
    refreshInputRouting()
  }, true)
  register('close', id => { if (sessions.has(id)) stop(sessions.get(id)) }, true)
  register('suspend', value => { if (typeof value?.locked !== 'boolean') throw new Error('invalid-suspend'); setSuspended(value.locked) }, true)
  register('command', value => {
    const session = find(value?.id)
    if (session.inputBlocked || !active(session) || !workspaceFocused(session)) return
    if (value.action === 'fullscreen') {
      const enter = !window.isFullScreen()
      if (enter) fullscreenSession = session.id
      window.setFullScreen(enter)
    }
    else if (value.action === 'ctrl-alt-del') {
      // This explicit local action is allowed even while its toolbar owns focus.
      if (!controls) sendBounds(session, true, true)
      send(session, { type: 'key', action: 'ctrl-alt-del' })
      if (!controls) applyBounds(session)
    }
    else throw new Error('invalid-command')
  })
  register('input', value => {
    const session = find(value?.id)
    if (session.inputBlocked || !active(session) || !session.focused || !window.isFocused()) return
    const second = Math.floor(Date.now() / 1000)
    if (session.eventSecond !== second) { session.eventSecond = second; session.eventsThisSecond = 0 }
    if (++session.eventsThisSecond > 500) { send(session, { type: 'release-input' }); throw new Error('input-rate-limit') }
    send(session, inputRequest(value, session.desktop))
  })
  register('release-input', id => { if (sessions.has(id)) { const session = sessions.get(id); session.inputCaptured = false; session.focused = false; send(session, { type: 'release-input' }); refreshInputRouting() } }, true)
  register('clipboard', async value => {
    const session = find(value?.id)
    if (!['copy-intent', 'to-remote', 'to-local'].includes(value.action)) throw new Error('invalid-clipboard-action')
    if (!active(session) || session.state !== 'connected') throw new Error('inactive-session')
    session.dropAuthorized = true
    clipboardController.activate(session)
    try {
      if (value.action === 'copy-intent') await clipboardController.copyIntent(session)
      else if (value.action === 'to-remote') {
        await clipboardController.toRemote(session)
        if (!active(session) || suspended || !send(session, { type: 'key', action: 'paste' })) throw new Error('paste-failed')
      }
      else if (value.action === 'to-local') await clipboardController.toLocal(session)
      else throw new Error('invalid-clipboard-action')
    } finally { session.dropAuthorized = false; refreshInputRouting() }
  })
  function filesFor(id) {
    const session = find(id)
    const allowed = () => !disposed && !suspended && !session.closing && session.state === 'connected'
    if (!allowed()) throw new Error('请先连接 RDP 会话')
    session.files ??= createFileChannel(message => send(session,message), allowed, () => {
      const input = session.child.stdin
      if (input.writableLength < 48 * 1024) return
      // Wait behind queued writes before adding another packet. Keep room in the
      // shared helper pipe for keyboard, session control and frame acknowledgements.
      return new Promise((resolve, reject) => input.write('', error => error ? reject(error) : resolve()))
    })
    return session.files
  }
  register('file-list', value => filesFor(value.id).list(value.path,value.onPreview,value.probe))
  register('file-mutate', value => filesFor(value.id).mutate(value))
  register('file-copy', value => filesFor(value.id).copy(value))
  register('save-clipboard-files', async value => {
    const session = find(value?.id)
    if (!active(session) || !window.isFocused() || session.state !== 'connected') throw new Error('请先连接并打开此 RDP 文件栏')
    if (session.fileSave) throw new Error('正在接收文件')
    const controller = new AbortController()
    session.fileSave = controller
    session.dropAuthorized = true
    clipboardController.activate(session)
    try {
      const paths = await clipboardController.materialize(session)
      await saveClipboardFiles(paths, value.directory, controller.signal)
    } catch (error) {
      if (error.code === 'clipboard-no-files') throw new Error('请先在远程 Windows 中选择文件并复制')
      throw error
    } finally {
      session.fileSave = null
      session.dropAuthorized = false
      refreshInputRouting()
    }
  })
  register('send-file-plugin', async value => {
    const session = find(value.id)
    if (session.state !== 'connected' || session.closing) throw new Error('远程桌面连接已关闭')
    const canSend = () => !disposed && !suspended && !obstructed && !window.isDestroyed() && window.isFocused() &&
      session.state === 'connected' && !session.closing && ![...sessions.values()].some(active)
    if (!canSend()) throw new Error('请在文件栏中发送插件')
    if (session.clipboardCapabilities?.files === false) throw new Error('此会话未启用文件剪贴板')
    if (session.sendingPlugin) throw new Error('正在发送插件')
    session.sendingPlugin = true
    try {
      await clipboardController.offerPlugin(session, value.path)
      if (!canSend() || !send(session, { type: 'key', action: 'paste-plugin' })) throw new Error('插件粘贴已取消')
    } finally { session.sendingPlugin = false }
  })
  register('drop-files', value => dropFiles(find(value?.id), value.paths))
  function startFileDrag(id) {
    try {
      const session = find(id)
      if (!active(session) || session.state !== 'connected' || suspended) throw new Error('inactive-session')
      if (process.platform === 'win32') send(session, { type: 'clipboard-drag' })
      else {
        session.dropAuthorized = true
        clipboardController.activate(session)
        try { fileDrags.start(session, session.clipboardFiles) } finally { session.dropAuthorized = false; refreshInputRouting() }
      }
    } catch { if (sessions.has(id)) clipboardNotice(sessions.get(id)) }
  }
  register('present', value => {
    if (!sessions.has(value?.id)) return
    const session = sessions.get(value.id)
    if (!Number.isSafeInteger(value.seq)) throw new Error('invalid-frame-ack')
    ack(session, value.seq)
    if (Number.isFinite(value.renderMs) && value.renderMs >= 0 && value.renderMs <= 10000) emit({ id: session.id, type: 'metrics', metrics: { renderMs: value.renderMs } })
  }, true)

  return {
    info, setSuspended,
    setObstructed(value) {
      if (obstructed === value) return
      obstructed = value
      for (const session of sessions.values()) {
        if (value) {
          session.certAbort?.abort()
          session.inputCaptured = false
          if (!controls || session.state !== 'connected') hide(session)
        }
        applyBounds(session)
      }
      refreshInputRouting()
      if (!value) void confirmPendingCertificate().catch(() => {})
    },
    invoke(method, value) { if(disposed) { if (['close','release-input','bounds','present','activate'].includes(method)) return; throw new Error('rdp-disposed') }; const entry = handlers.get(method); if (!entry) throw new Error('invalid-rdp-method'); if (suspended && !entry.allowSuspended) throw new Error('workspace-locked'); return entry.handler(value) },
    startFileDrag(id) { if (suspended || obstructed) return; startFileDrag(id) },
    async dispose() {
      if(disposed)return;disposed=true
      controls?.dispose()
      for (const remove of listeners) remove()
      fileDrags?.dispose()
      if (!window.isDestroyed() && !window.webContents.isDestroyed()) window.webContents.setIgnoreMenuShortcuts?.(false)
      for (const session of [...sessions.values()]) stop(session, false)
      const pending = [...children]
      await Promise.all(pending.map(child => new Promise(resolve => {
        if (child.exitCode !== null || child.signalCode !== null) return resolve()
        const timer = setTimeout(() => { child.kill('SIGKILL'); resolve() }, 2100)
        child.once('close', () => { clearTimeout(timer); resolve() }); child.once('error', () => { clearTimeout(timer); resolve() })
      })))
      await clipboardController?.dispose()
    }
  }
}
module.exports = { createRdpRuntime }
