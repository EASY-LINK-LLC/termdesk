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
function nativeClipboardAllowed(session) {
  return controls && !session.localInputReleased && !session.inputBlocked && !session.modal &&
    (session.state === 'connecting' || session.state === 'connected') && active(session) && workspaceFocused(session)
}
function refreshInputRouting() {
  const session = sessions.get(selectedSessionId)
  const captured = Boolean(session && inputFocused(session))
  if (window && !window.isDestroyed() && !window.webContents.isDestroyed()) window.webContents.setIgnoreMenuShortcuts?.(captured)
  const explicit = session && explicitClipboardAllowed(session)
  const clipboardActive = session && (explicit || (controls ? nativeClipboardAllowed(session) : captured))
  clipboardController?.activate(clipboardActive ? session : null)
}
function explicitClipboardAllowed(session) {
  return session.dropAuthorized === true && active(session) && !session.inputBlocked && workspaceFocused(session)
}
function clipboardMessage(code) {
  return {
    'clipboard-inactive': '远程桌面未在前台，请回到当前会话后重试。',
    'clipboard-cancelled': '剪贴板操作已取消，请回到当前会话后重试。',
    'clipboard-busy': '上一次剪贴板操作还未结束，请稍后重试。',
    'clipboard-invalid-files': '无法读取所选文件，请检查文件名、路径、访问权限和符号链接。',
    'clipboard-invalid-data': '剪贴板格式不受支持，或文本超过 4096 个字符。',
    'clipboard-read-failed': '无法读取剪贴板内容，请重新复制。',
    'clipboard-files-unavailable': 'Windows 未能同步文件，请检查远程桌面是否允许文件和剪贴板重定向。',
    'clipboard-write-failed': '无法写入本机剪贴板，请关闭占用剪贴板的程序后重试。',
    'clipboard-interface-unavailable': 'Windows 远程桌面控件的剪贴板接口不可用，请重新连接。',
    'clipboard-sync-failed': 'Windows 远程桌面控件同步剪贴板失败，请重新连接并检查剪贴板重定向策略。',
    'clipboard-focus-required': '远程桌面未获得键盘焦点或仍有按键按下。请松开按键，在远端目标文件夹按 Ctrl+V。',
    'clipboard-paste-failed': 'Windows 控件未能发送 Ctrl+V，请在远端目标窗口手动粘贴。',
    'clipboard-local-changed': '本机剪贴板已变化，已取消本次操作并保留新内容，请重试。',
    'clipboard-too-large': '文件清单或大小超过本次传输限制。',
    'clipboard-generation-changed': '远端复制内容已变化，请重新复制后重试。',
    'clipboard-not-ready': 'Windows 剪贴板同步未就绪，请检查远程桌面是否允许剪贴板重定向后重试。',
    'clipboard-grant-timeout': '未能取得前台剪贴板授权，请点击远程桌面后重试。',
    'clipboard-unsupported': controls ? '无法安全切换 Windows 原生剪贴板，已禁用此会话的剪贴板重定向。' : '当前系统或远端策略不支持这项剪贴板操作。',
    'clipboard-timeout': '剪贴板或文件传输超时，请检查连接后重试。'
  }[code] || '剪贴板或文件传输未完成，请检查连接后重试。'
}
function clipboardNotice(session, code) {
  emit({ id: session.id, type: 'clipboard-status', state: 'error', message: clipboardMessage(code) })
}
const messages = {
  'smartcard-stop-failed': '无法确认智能卡已停止共享，已断开本次远程桌面连接。',
  'clipboard-isolation-failed': '无法确认已暂停 Windows 剪贴板同步，已断开此会话以保护本机剪贴板。',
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
  'unavailable-activex-versions': 'Windows 无法创建 RDP 控件 10、9 或 8，请检查系统远程桌面客户端组件。',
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
function nativeRect(session, factor) {
  if (window.isDestroyed()) return session.rect
  if (process.platform === 'darwin') return { ...session.rect, scaleFactor: factor }
  return Object.fromEntries(Object.entries(session.rect).map(([key, value]) => [key, ['width', 'height'].includes(key) ? Math.max(1, Math.round(value * factor)) : Math.round(value * factor)]))
}
// Focus and popup layout are independent of the native desktop. Only send
// a Windows surface update when the effective host geometry/visibility changes.
function sendBounds(session, visible, focused) {
  // Hidden renderer views use a 1x1 placeholder. Freeze the last physical
  // rectangle until a selected tab has a real viewport again, even across DPI changes.
  const factor = window.isDestroyed() ? 1 : screen.getDisplayMatching(window.getBounds()).scaleFactor
  const rect = controls && !visible && session.nativeRect ? session.nativeRect : nativeRect(session, factor)
  const packet = { type: 'bounds', rect, visible, focused }
  if (controls) {
    if (visible) {
      // The bounds handler has already filtered stale layouts and toolbar
      // changes. A DPI or fullscreen change can alter pixels without resizing
      // the logical window. Never keep the previous monitor's resolution.
      packet.displayWidth = rect.width
      packet.displayHeight = rect.height
      packet.displayScale = Math.max(100, Math.min(500, Math.round(factor * 100)))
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
  clearTimeout(session.cardTimer)
  clearTimeout(session.modeProbe?.timer)
  session.cardConsent?.abort()
  finishLogin(session)
  clearPublicRequest(session)
  keepDrawing(session, false)
  controls?.hide(session.id)
  state(session, 'error', code)
  session.visible = false; session.focused = false; session.inputCaptured = false; session.dropAuthorized = false
  refreshInputRouting()
  session.files?.cancel(); session.fileSave?.abort(); clipboardController?.disposeSession(session); fileDrags?.cancelSession(session.id)
  session.closing = true
  session.certAbort?.abort()
  clearTimeout(session.connectTimer); clearTimeout(session.frameTimer); clearTimeout(session.pauseTimer)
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
  if (value !== 'connected') { finishLogin(session); session.cardReferences = null; session.loginScope = null; session.pinRetry = null; session.loginReferences = null }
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
  finishLogin(session)
  clearPublicRequest(session)
  session.cardConsent?.abort()
  session.dropAuthorized = false
  session.finishDropFocus?.()
  session.cancelClipboardWait?.()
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
  clearTimeout(session.cardTimer)
  clearTimeout(session.modeProbe?.timer)
  session.visible = false; session.focused = false; session.inputCaptured = false; session.dropAuthorized = false
  refreshInputRouting()
  session.files?.cancel(); session.fileSave?.abort(); clipboardController?.disposeSession(session); fileDrags?.cancelSession(session.id)
  hide(session)
  send(session, { type: 'disconnect' })
  session.closing = true
  session.certAbort?.abort()
  clearTimeout(session.connectTimer); clearTimeout(session.frameTimer); clearTimeout(session.pauseTimer)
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
  // The helper starts Connect after the first focused layout settles.
  // Deliver the foreground grant first so CLIPRDR starts in automatic mode.
  if (controls && visible && session.state === 'connecting') refreshInputRouting()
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
function finishLogin(session, result = 'cancel') {
  const ticket = session.loginTicket
  if (!ticket) return
  session.loginTicket = null
  ticket.waiting?.reject(new Error('远程登录已取消'))
  clearTimeout(ticket.timer)
  clearTimeout(ticket.claimTimer)
  // The Windows reader has already left on withdrawal. Do not leave a
  // cancellation reply queued for the next login on this static channel.
  if (!session.closing && result !== 'withdrawn') send(session, { type:'login-response', packet:ticket.nonce + ':' + result })
  if (result === 'cancel' || result === 'withdrawn' || result === 'timeout') ticket.controller.abort()
}
function clearPublicRequest(session) {
  const ticket = session.publicRequest
  session.publicRequest = null
  if (ticket) { clearTimeout(ticket.timer); ticket.controller.abort() }
}
function cardStatus(session, status, message) {
  session.cardStatus = status
  const probe = session.modeProbe
  if (probe && status !== probe.status) {
    // Never turn an unsuccessful attach into a client authorization.
    const expected = probe.status === 'starting' ? 'on' : 'off'
    probe.finish(status === expected && !message ? cardMode(session) : 'busy')
  }
  emit({ id: session.id, type: 'smartcard', status, message })
}
function answerMode(session, nonce) {
  const reply = mode => send(session, {type:'public-key-response', packet:nonce+':'+mode})
  const status = session.cardStatus
  if (!['starting','stopping'].includes(status) || session.modeProbe) return reply(cardMode(session))
  // WTS waits four seconds. Let the in-flight RDPDR change settle first.
  const finish = mode => {
    clearTimeout(session.modeProbe.timer)
    session.modeProbe = null
    if (!session.closing) reply(mode)
  }
  session.modeProbe = {status, finish, timer:setTimeout(() => finish('busy'), 3000)}
}
function cardMode(session) {
  if (session.cardConsent || ['starting', 'stopping'].includes(session.cardStatus)) return 'busy'
  return session.cardStatus === 'on' ? 'card' : 'client'
}
function changeCard(session, attach) {
  // Never complete a pending client approval after switching device access.
  if (attach) {
    if (session.publicRequest) send(session, { type:'public-key-response', packet:session.publicRequest.nonce+':cancel' })
    clearPublicRequest(session)
    finishLogin(session)
    session.pinRetry = null
  }
  clearTimeout(session.cardTimer)
  cardStatus(session, attach ? 'starting' : 'stopping')
  if (!send(session, { type: 'smartcard-share', enabled: attach })) return
  session.cardTimer = setTimeout(() => {
    if (session.closing) return
    if (!attach) return abort(session, 'smartcard-stop-failed')
    session.cardTimedOut = true
    changeCard(session, false)
  }, 8000)
}
async function shareCard(session) {
  if (session.cardConsent || session.cardStatus && session.cardStatus !== 'off') return
  if (!session.cardSupported) return cardStatus(session, 'off', '当前 Mac 远程桌面组件不支持智能卡共享，请更新后重新连接。')
  const controller = new AbortController()
  session.cardConsent = controller
  try {
    const result = await dialog.showMessageBox(window, {
      type: 'question', message: '向 ' + session.endpoint + ' 共享智能卡？',
      detail: '本次连接中的 Windows 应用可访问 Mac 的智能卡读卡器，包括之后插入的卡。Windows 中的 TermDesk 将直接读卡，输入的 PIN 和读取的凭据信息可被远端获取。请只向受信任的主机共享。锁屏或断开连接后自动关闭。\n\n如果只想在 TermDesk 查看 SSH 公钥，直接在 Windows 点击「读取钥匙」即可。',
      buttons: ['取消', '共享智能卡'], defaultId: 0, cancelId: 0, signal: controller.signal
    })
    if (controller.signal.aborted || result.response !== 1 || !active(session) ||
        session.state !== 'connected' || session.closing || !window.isFocused()) return
    changeCard(session, true)
  } finally { session.cardConsent = null }
}
function nativeEvent(session, event) {
  if (!event || typeof event !== 'object' || session.closing) return
  if (controls && event.type === 'clipboard-paused') {
    if (session.pauseRequest && session.pauseRequest === event.request) {
      clearTimeout(session.pauseTimer)
      session.pauseRequest = null
    }
    return
  }
  if (controls && event.type === 'desktop-focus') {
    session.desktopFocused = event.focused === true && active(session) && !session.inputBlocked
    if (!session.desktopFocused) session.inputCaptured = false
    else session.finishDropFocus?.()
    refreshInputRouting()
    return
  }
  if (event.type === 'smartcard-result' && process.platform === 'darwin') {
    if (event.attach === true && ['starting', 'on'].includes(session.cardStatus)) {
      clearTimeout(session.cardTimer)
      if (event.success === true) cardStatus(session, 'on')
      else cardStatus(session, 'off', '智能卡共享未开启，请检查远端是否允许智能卡重定向和热插拔。')
    } else if (event.attach === false && session.cardStatus === 'stopping') {
      clearTimeout(session.cardTimer)
      if (event.success !== true) return abort(session, 'smartcard-stop-failed')
      cardStatus(session, 'off', session.cardTimedOut ? '远端未确认智能卡共享，已撤销。' : undefined)
      session.cardTimedOut = false
    }
    return
  }
  // Only notify the selected foreground view. The nonce stays here. No
  // hardware operation or reader redirection is granted by a remote packet.
  if (event.type === 'login-request') {
    const packet = event.packet
    if (process.platform !== 'darwin' || typeof packet !== 'string' || packet.length > 16417 ||
        !/^[0-9a-f]{32}:(?:cancel|ready|[A-Za-z0-9+/]+={0,2})$/.test(packet)) return
    const nonce = packet.slice(0, 32), payload = packet.slice(33)
    if (session.loginTicket?.nonce === nonce) {
      if (payload === 'cancel') finishLogin(session, 'withdrawn')
      else if (payload === 'ready' && session.loginTicket.waiting) {
        const {resolve}=session.loginTicket.waiting
        session.loginTicket.waiting=null
        resolve()
      }
      return
    }
    if (payload === 'cancel' || payload === 'ready') return
    // Only the exact continuation of the last touch can skip the prompt throttle.
    const retry = session.pinRetry?.payload === payload && Date.now() < session.pinRetry.expires ? session.pinRetry : undefined
    if (session.loginTicket || session.state !== 'connected' || !active(session) || !window.isFocused() ||
        cardMode(session) !== 'client' || (!retry && Date.now() < (session.nextLogin || 0))) {
      send(session, { type:'login-response', packet:nonce+':cancel' })
      return
    }
    session.nextLogin = Date.now() + 1500
    session.pinRetry = null
    const ticket = { nonce, payload, retry, controller:new AbortController(), expires:Date.now()+90000 }
    session.loginTicket = ticket
    // If the active view is busy or has gone away, reject promptly.
    ticket.claimTimer = setTimeout(() => {
      if (session.loginTicket === ticket && !ticket.claimed) finishLogin(session)
    }, 3000)
    ticket.timer = setTimeout(() => { if (session.loginTicket === ticket) finishLogin(session, 'timeout') }, 90000)
    emit({ id:session.id, type:'login-request' })
    return
  }
  if (event.type === 'public-key-request') {
    // State only. No prompt, card probe, or credential data on this request.
    if (process.platform === 'darwin' && session.state === 'connected' &&
        typeof event.packet === 'string' && /^mode:[0-9a-f]{32}$/.test(event.packet)) {
      answerMode(session, event.packet.slice(5))
      return
    }
    if (process.platform === 'darwin' && session.state === 'connected' && active(session) &&
        typeof event.packet === 'string' && /^get2?:[0-9a-f]{32}$/.test(event.packet)) {
      const nonce = event.packet.slice(-32)
      if (cardMode(session) !== 'client') {
        send(session, { type:'public-key-response', packet:nonce+':cancel' })
        return
      }
      if (session.publicRequest?.nonce === nonce) return
      clearPublicRequest(session)
      const ticket = { nonce, includeIdentity:event.packet.startsWith('get2:'), expires: Date.now() + 120000, controller: new AbortController() }
      session.publicRequest = ticket
      ticket.timer = setTimeout(() => { if (session.publicRequest === ticket) clearPublicRequest(session) }, 120000)
      if (window.isFocused() && !session.cardConsent && Date.now() >= (session.nextPrompt || 0)) {
        session.nextPrompt = Date.now() + 5000
        emit({ id: session.id, type: 'public-key-request' })
      }
    }
    return
  }
  if (event.type === 'file-channel') { session.files?.observe(event.packet); return }
  if (event.type === 'input-released' || event.type === 'input-captured' || event.type === 'input-capture-lost') {
    session.inputCaptured = event.type === 'input-captured' && !session.inputBlocked && active(session)
    // Activation can precede selection or be missed while restoring an owned
    // HWND. Trust only a fresh foreground check by the selected helper.
    if (session.inputCaptured && event.desktopFocused === true) session.desktopFocused = true
    if (event.type === 'input-released') session.localInputReleased = true
    if (session.inputCaptured) session.localInputReleased = false
    if (!session.inputCaptured) session.focused = false
    if (event.type === 'input-released') emit({ id: session.id, type: event.type })
    refreshInputRouting()
  } else if (controls && event.type === 'clipboard-progress') {
    const stages = {
      published: '本机格式已提交给控件',
      'file-auto': '文件清单已写入，等待自动同步',
      'remote-update': '控件已更新本机剪贴板',
      'paste-pending': '等待前台授权或格式同步',
      'native-paste': 'Ctrl+V 交由系统控件处理',
      'paste-sent': 'Ctrl+V 已提交给控件',
      'clipboard-interface-unavailable': '无手动接口，使用自动同步',
      'clipboard-controller-unavailable': '未取得剪贴板控制器，使用自动同步',
      'clipboard-query-failed': '手动同步查询失败，使用自动同步',
      'clipboard-manual-unavailable': '手动补发不可用，使用自动同步',
      'clipboard-sync-failed': '手动补发失败，使用自动同步',
      'clipboard-cancelled': '同步已取消'
    }
    if (typeof event.stage === 'string' && Object.hasOwn(stages, event.stage))
      emit({ id: session.id, type: 'metrics', metrics: { clipboardProgress: stages[event.stage] } })
  } else if (event.type === 'clipboard-capabilities') {
    session.clipboardCapabilities = { text: event.text === true, files: event.files === true, active: event.active === true, nativeSync: event.nativeSync === true }
    const pauses = { focus:'窗口失焦', hidden:'会话隐藏', blocked:'弹窗打开', locked:'工作区锁定', released:'已释放输入', waiting:'等待前台授权' }
    const clipboardPause = !event.active && typeof event.pausedBy === 'string' && Object.hasOwn(pauses, event.pausedBy) ? pauses[event.pausedBy] : null
    emit({ id: session.id, type: 'metrics', metrics: { clipboardText: event.text === true, clipboardFiles: event.files === true, nativeClipboard: event.nativeSync === true, clipboardActive: event.active === true, clipboardPause } })
    session.checkClipboard?.()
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
  else if (event.type === 'ready') {
    session.cardSupported = event.smartcardHotplug === true
    emit({ id: session.id, type: 'metrics', metrics: cleanMetrics({ backendVersion: event.version ?? 'unknown', rendererKind: event.rendererKind ?? event.rendering ?? 'unknown' }) })
  }
  else if (event.type === 'certificate') void certificate(session, event).catch(() => {})
  else if (event.type === 'activity' && active(session) && (session.focused || session.inputCaptured) && workspaceFocused(session)) { activity(); emit({ id: session.id, type: 'activity' }) }
}
function setSuspended(value) {
  if (suspended === value) return
  if (value) restoreSessionWindow()
  suspended = value
  if (value && controls) refreshInputRouting()
  for (const session of sessions.values()) {
    if (value) { finishLogin(session); session.cardReferences = null; session.loginReferences = null; session.pinRetry = null }
    if (value && ['on', 'starting'].includes(session.cardStatus)) changeCard(session, false)
    // A hung STA (for example delayed file rendering) must not silently
    // keep its system clipboard subscription after the workspace locks.
    if (value && controls && (session.state === 'connecting' || session.state === 'connected')) {
      const request = randomUUID()
      clearTimeout(session.pauseTimer)
      session.pauseRequest = request
      session.pauseTimer = setTimeout(() => {
        if (session.pauseRequest === request) abort(session, 'clipboard-isolation-failed')
      }, 2000)
      session.pauseTimer.unref?.()
      send(session, { type: 'suspend', locked: true, request })
    } else send(session, { type: 'suspend', locked: value })
    if (value) { session.certAbort?.abort('locked'); hide(session) }
    applyBounds(session)
  }
  emit({ type: 'lock', locked: value })
  if (!value) void confirmPendingCertificate().catch(() => {})
  if (value) { fileDrags?.dispose(); for (const session of sessions.values()) { session.files?.cancel(); session.fileSave?.abort(); clipboardController?.cancelPending?.(session) } }
  refreshInputRouting()
}
function waitForClipboard(session, visibleOnly = false) {
  return new Promise((resolve, reject) => {
    const finish = code => {
      clearTimeout(timer)
      session.checkClipboard = session.cancelClipboardWait = null
      if (code) reject(Object.assign(new Error(code), { code }))
      else resolve()
    }
    const timer = setTimeout(() => finish('clipboard-grant-timeout'), 2000)
    session.cancelClipboardWait = () => finish('clipboard-cancelled')
    session.checkClipboard = () => {
      if (selectedSessionId !== session.id || session.closing || suspended || obstructed) return finish('clipboard-inactive')
      if (visibleOnly) { if (active(session)) finish(); return }
      if (!explicitClipboardAllowed(session)) return finish('clipboard-inactive')
      if (session.clipboardCapabilities?.nativeSync === false) return finish('clipboard-unsupported')
      if (session.clipboardCapabilities?.active) finish()
    }
    session.checkClipboard()
  })
}
async function dropFiles(session, paths, plugin = false) {
  if (!active(session) || session.state !== 'connected' || session.inputBlocked) throw Object.assign(new Error('inactive-session'), { code: 'clipboard-inactive' })
  if (session.dropAuthorized || session.checkClipboard) throw Object.assign(new Error('clipboard-busy'), { code: 'clipboard-busy' })
  // A native/DOM drop is an explicit per-session user gesture even while the
  // source file manager still owns OS keyboard focus.
  session.dropAuthorized = true
  try {
    if (controls) emit({ id: session.id, type: 'metrics', metrics: { clipboardProgress: '已收到文件，等待前台授权' } })
    if (!workspaceFocused(session) && !plugin) window.focus?.()
    if (controls && !plugin && !workspaceFocused(session)) {
      // OLE can finish before the window manager delivers activation.
      await new Promise(resolve => {
        const finish = () => {
          clearTimeout(timeout)
          window.removeListener('focus', finish)
          session.finishDropFocus = null
          resolve()
        }
        const timeout = setTimeout(finish, 750)
        session.finishDropFocus = finish
        window.once('focus', finish)
      })
    }
    if (!explicitClipboardAllowed(session)) throw Object.assign(new Error('inactive-session'), { code: 'clipboard-inactive' })
    clipboardController.activate(session)
    if (controls) await waitForClipboard(session)
    if (plugin) await clipboardController.offerPlugin(session, paths[0])
    else await clipboardController.toRemote(session, paths)
    if (!explicitClipboardAllowed(session) || session.closing) throw Object.assign(new Error('inactive-session'), { code: 'clipboard-inactive' })
    await clipboardController.pasteFiles(session, plugin)
    if (!plugin) emit({ id: session.id, type: 'clipboard-status', state: 'ready', message: controls ? '已发送 Ctrl+V，请在远端目标文件夹确认。' : '已提交文件粘贴指令。' })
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
    isAllowed: session => !session.closing && ((controls ? nativeClipboardAllowed(session) : inputFocused(session)) || explicitClipboardAllowed(session)),
    emit(event) {
      const session = sessions.get(event.id)
      if (!session) return
      if (event.type === 'clipboard-files') { session.clipboardFiles = event.files; session.clipboardGeneration = event.generation; emit(event) }
      else if (event.type === 'clipboard-diagnostic') {
        emit({ id: session.id, type: 'metrics', metrics: { clipboardProgress: clipboardMessage(event.code) } })
      }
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
      // A late Chromium blur must not revoke an already focused native desktop.
      if (!controls || !session.desktopFocused) session.inputCaptured = false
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
  // Main process only. Never expose the sender or its ticket to renderer IPC.
  register('login-offer', id => {
    const session = find(id), ticket = session.loginTicket
    const valid = () => ticket && session.loginTicket === ticket && !disposed && !session.closing &&
      sessions.get(id) === session && active(session) && session.state === 'connected' &&
      window.isFocused() && Date.now() < ticket.expires
    if (!valid() || ticket.claimed) throw new Error('远程登录请求已失效')
    ticket.claimed = true
    return {
      payload:ticket.payload, endpoint:session.endpoint, signal:ticket.controller.signal,
      scope:session.loginScope ??= {},
      retry:ticket.retry,
      valid, cancel() { if (ticket === session.loginTicket) finishLogin(session) },
      reference(publicKey) { return session.cardReferences?.get(publicKey) },
      loginReference(publicKey) { return session.loginReferences?.get(publicKey) },
      rememberLogin(ref) {
        if (!valid() || ticket.waiting) throw new Error('远程登录请求已失效')
        session.loginReferences ??= new Map()
        session.loginReferences.set(ref.publicKey, ref)
        if (session.loginReferences.size > 512) session.loginReferences.delete(session.loginReferences.keys().next().value)
      },
      async matched(index) {
        if (!valid() || ticket.matched || !Number.isInteger(index) || index<0 || index>=128) throw new Error('登录钥匙匹配已失效')
        ticket.matched=true
        await new Promise((resolve,reject)=>{
          ticket.waiting={resolve,reject}
          if (!send(session,{type:'login-response',packet:ticket.nonce+':match:'+index})) finishLogin(session)
        })
        if (!valid()) throw new Error('远程登录请求已失效')
      },
      submitTouch(signature, retry) {
        if (!valid() || ticket.retry || ticket.waiting || !Buffer.isBuffer(signature) || signature.length < 6 || signature.length > 90 ||
            (signature[signature.length-5] & 5) !== 1 || !retry?.payload) throw new Error('远程登录请求或签名已失效')
        session.pinRetry = { ...retry, expires:Date.now()+90000 }
        finishLogin(session, 'touch:' + signature.toString('base64'))
      },
      submit(signature) {
        if (!valid() || ticket.waiting || !Buffer.isBuffer(signature) || signature.length < 6 || signature.length > 90 ||
            (signature[signature.length-5] & 5) !== 5) throw new Error('远程登录请求或签名已失效')
        finishLogin(session, signature.toString('base64'))
      }
    }
  })
  register('public-key-offer', id => {
    const session = find(id), ticket = session.publicRequest
    const valid = () => process.platform === 'darwin' && ticket && ticket === session.publicRequest &&
      Date.now() < ticket.expires && !disposed && !session.closing && sessions.get(id) === session &&
      active(session) && session.state === 'connected' && window.isFocused()
    if (!valid()) throw new Error('请先在当前 Windows 的 TermDesk 密钥管理中点击「读取钥匙」')
    return { endpoint: session.endpoint, signal: ticket.controller.signal, includeIdentity:ticket.includeIdentity,
      async authorize(signal) {
        if (!valid() || signal.aborted || ticket.prompted) return false
        ticket.prompted = true
        const result = await dialog.showMessageBox(window, {
          type: 'question', message: session.endpoint + ' 请求读取 YubiKey 的 SSH 公钥',
          detail: ticket.includeIdentity ? '允许后，请在本机选择钥匙并输入 FIDO2 PIN。发送前请核对公钥、名称、用户名和凭据 ID 摘要。本次操作不会开启智能卡共享。' : '允许后，请在本机选择钥匙并输入 FIDO2 PIN。发送前你可以核对公钥信息。本次操作不会开启智能卡共享。',
          buttons: ['取消', '允许读取'], defaultId: 0, cancelId: 0, signal
        })
        ticket.authorized = result.response === 1 && !signal.aborted && valid()
        return ticket.authorized
      },
      cancel() {
        if (ticket !== session.publicRequest) return
        if (valid()) send(session, { type:'public-key-response', packet: ticket.nonce + ':cancel' })
        clearPublicRequest(session)
      },
      submit(publicPacket, localReferences = []) {
        if (!ticket.authorized || !valid()) throw new Error('远程桌面或读取请求已改变，请重新读取')
        session.publicRequest = null
        clearTimeout(ticket.timer)
        const packet = ticket.nonce + ':' + publicPacket
        if (packet.length > 30000 || !send(session, { type:'public-key-response', packet })) throw new Error('无法提交 SSH 公钥')
        session.cardReferences ??= new Map()
        for (const [key, reference] of localReferences) {
          session.cardReferences.set(key,reference)
          if(session.cardReferences.size>512)session.cardReferences.delete(session.cardReferences.keys().next().value)
        }
      }
    }
  })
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
    if (!bounds.visible) { finishLogin(session); clearPublicRequest(session) }
    Object.assign(session, { rect: bounds.rect, visible: bounds.visible, focused: bounds.focused,
      startupCovered, controls: floating, modal })
    applyBounds(session)
    refreshInputRouting()
    session.checkClipboard?.()
  }, true)
  register('close', id => { if (sessions.has(id)) stop(sessions.get(id)) }, true)
  register('suspend', value => { if (typeof value?.locked !== 'boolean') throw new Error('invalid-suspend'); setSuspended(value.locked) }, true)
  register('command', value => {
    const session = find(value?.id)
    if (process.platform === 'darwin' && value.action === 'smartcard-off') {
      if (['on', 'starting'].includes(session.cardStatus)) changeCard(session, false)
      return
    }
    if (session.inputBlocked || !active(session) || !workspaceFocused(session)) return
    if (process.platform === 'darwin' && value.action === 'smartcard-on' && session.state === 'connected')
      return shareCard(session)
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
    if (controls || !['copy-intent', 'to-remote', 'to-local'].includes(value.action)) throw new Error('invalid-clipboard-action')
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
    if (!controls && !canSend()) throw new Error('请在文件栏中发送插件')
    if (!controls && session.clipboardCapabilities?.files === false) throw new Error('此会话未启用文件剪贴板')
    if (session.sendingPlugin) throw new Error('正在发送插件')
    session.sendingPlugin = true
    try {
      if (controls) {
        if (selectedSessionId !== session.id || !workspaceFocused(session) || session.checkClipboard || session.dropAuthorized) throw new Error('请先打开对应的远程桌面')
        if (!active(session)) await waitForClipboard(session, true)
        return await dropFiles(session, [value.path], true)
      }
      await clipboardController.offerPlugin(session, value.path)
      if (!canSend()) throw new Error('插件粘贴已取消')
      await clipboardController.pasteFiles(session, true)
    } catch (error) {
      if (error.code === 'clipboard-invalid-files') throw new Error('无法读取本机随附的 TermDeskFiles.exe，请检查安装文件或重新安装 TermDesk。')
      if (error.code) throw new Error(clipboardMessage(error.code))
      throw error
    } finally { session.sendingPlugin = false }
  })
  register('drop-files', value => {
    if (controls) throw new Error('Windows 远程桌面已禁用拖入，请使用 Ctrl+C 和 Ctrl+V。')
    return sendLocalFiles(value)
  })
  // This internal method is only called by main-process file actions.
  register('send-local-files', sendLocalFiles)
  async function sendLocalFiles(value) {
    try { await dropFiles(find(value?.id), value.paths) }
    catch (error) { throw new Error(clipboardMessage(error.code)) }
  }
  function startFileDrag(id) {
    try {
      const session = find(id)
      if (!active(session) || session.state !== 'connected' || suspended) throw new Error('inactive-session')
      if (process.platform === 'win32') send(session, { type: 'clipboard-drag', request: randomUUID() })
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
