import type { RdpFrame } from './frames'

export interface ViewRect { x: number; y: number; width: number; height: number }
export interface PrototypeInfo { platform: string; backend: string; rendering: 'native' | 'frames'; floatingControls?: boolean; available: boolean; reason?: string; versions?: Record<string, string> }
export interface ConnectRequest { host: string; port: number; username: string; domain: string; password: string; width: number; height: number; network: 'auto' }
export type PrototypeState = 'connecting' | 'connected' | 'closed' | 'error' | 'certificate-required'
export interface ClipboardFile { index: number; name: string; size: number; directory: boolean }
export type ClipboardState = 'busy' | 'ready' | 'error'
export type CardStatus = 'off' | 'starting' | 'on' | 'stopping'
export type SessionEvent = { id: string; type: 'smartcard'; status: CardStatus; message?: string }
  | { id: string; type: 'public-key-request' | 'login-request' }
  | { id: string; type: 'fullscreen'; enabled: boolean } | { id: string; type: 'state'; state: PrototypeState; code?: string; message?: string } | { id: string; type: 'metrics'; metrics: Record<string, number | string | boolean | null> } | { id: string; type: 'activity' | 'input-released' } | { id: string; type: 'clipboard-files'; generation: number; files: ClipboardFile[] } | { id: string; type: 'clipboard-status'; state: ClipboardState; message?: string } | { id: string; type: 'frame'; frame: RdpFrame }
export type PrototypeEvent = SessionEvent | { type: 'lock'; locked: boolean }
export interface ViewPresentation { id: string; rect: ViewRect; windowFrame?: { width: number; height: number; fullscreen: boolean }; overlays?: ViewRect[]; floating?: boolean; modal?: boolean; visible: boolean; focused: boolean }
export type PrototypeInput = { id: string; kind: 'key'; scanCode: number; down: boolean; extended: boolean } | { id: string; kind: 'pointer'; x: number; y: number; flags: number } | { id: string; kind: 'text'; text: string }
export interface RdpPrototypeApi {
  info(): Promise<PrototypeInfo>
  connect(input: ConnectRequest): Promise<{ id: string }>
  activate(id: string | null): Promise<void>
  bounds(input: ViewPresentation): Promise<void>
  close(id: string): Promise<void>
  command(input: { id: string; action: 'ctrl-alt-del' | 'fullscreen' | 'smartcard-on' | 'smartcard-off' }): Promise<void>
  suspend(input: { locked: boolean }): Promise<void>
  onEvent(callback: (event: PrototypeEvent) => void): () => void
  present(input: { id: string; seq: number; renderMs: number }): Promise<void>
  input(input: PrototypeInput): Promise<void>
  releaseInput(id: string): Promise<void>
  clipboard(input: { id: string; action: 'to-remote' | 'to-local' | 'copy-intent' }): Promise<void>
  dropFiles(id: string, files: File[]): Promise<void>
  startFileDrag(id: string): void
}
export interface PrototypeTab {
  cardStatus?: CardStatus
  key: string; id: string; host: string; port: number; username: string; domain: string
  state: PrototypeState; code: string; message: string; metrics: Record<string, number | string | boolean | null>
  fullscreen: boolean; toolbarVisible: boolean; diagnosticsVisible: boolean; activity: boolean; pending: boolean
  clipboardFiles: ClipboardFile[]; clipboardGeneration: number; clipboardState: ClipboardState; clipboardMessage: string
}
export interface PrototypeWorkspace { tabs: PrototypeTab[]; activeKey: string; formOpen: boolean; locked: boolean; info: PrototypeInfo | null; notice: string }
export const hiddenRect: ViewRect = { x: 0, y: 0, width: 1, height: 1 }
const browserInfo: PrototypeInfo = { platform: 'browser', backend: 'unavailable', rendering: 'native', available: false, reason: 'RDP 后端不可用，请使用桌面应用。' }
const states: PrototypeState[] = ['connecting', 'connected', 'closed', 'error', 'certificate-required']

export function validateConnect(input: ConnectRequest) {
  if (!input.host.trim() || input.host.length > 253 || /[\s\0]/.test(input.host.trim()) || !input.username.trim() || input.username.length > 256 || /[\r\n\0]/.test(input.username) || input.domain.length > 256 || /[\r\n\0]/.test(input.domain) || input.password.length > 4096 || !Number.isInteger(input.port) || input.port < 1 || input.port > 65535 || !Number.isInteger(input.width) || !Number.isInteger(input.height) || input.width < 1 || input.height < 1 || input.width > 8192 || input.height > 8192 || input.network !== 'auto') throw new Error('请检查地址、端口和账号。')
}

export function createPrototypeModel(api: RdpPrototypeApi | undefined, options: { measureViewport?: (key: string) => Promise<{ width: number; height: number } | undefined>; onChange?: () => void; onNotice?: (message: string, tone?: 'info' | 'error') => void; onFrame?: (tab: PrototypeTab, frame: RdpFrame) => void; onDeactivate?: (id: string) => void; onPresentationInvalidated?: () => void; onInputReleased?: (id: string) => void; key?: () => string } = {}) {
  const state: PrototypeWorkspace = { tabs: [], activeKey: '', formOpen: true, locked: false, info: null, notice: '' }
  let disposed = false, creating = 0, earlyBytes = 0, presentationRevision = 0, activationRevision = 0, presentationRunning = false
  let desiredPresentation: ViewPresentation[] = [], suspension = Promise.resolve(), activation = Promise.resolve(), presentationTask = Promise.resolve()
  const pendingLogins = new Set<ConnectRequest>()
  function clearLogins() {
    for (const request of pendingLogins) request.password = ''
    pendingLogins.clear()
  }
  const early = new Map<string, SessionEvent[]>(), earlyErrors = new Set<string>(), retired = new Set<string>()
  const change = () => { if (!disposed) options.onChange?.() }
  const active = () => state.tabs.find(tab => tab.key === state.activeKey)
  const live = (tab: PrototypeTab) => tab.state === 'connecting' || tab.state === 'connected'
  const safe = (action: () => Promise<unknown>) => { try { void action().catch(() => {}) } catch { /* A closing backend is already hidden. */ } }
  function deactivate(tab?: PrototypeTab) {
    if (!tab?.id || !api) return
    options.onDeactivate?.(tab.id)
    if (!live(tab)) return
    safe(() => api.releaseInput(tab.id))
    safe(() => api.bounds({ id: tab.id, rect: hiddenRect, visible: false, focused: false }))
  }
  function activateSelected() { if (!api || disposed) return; const tab = active(), id = !state.formOpen && !state.locked && tab?.id && ['connecting', 'connected'].includes(tab.state) ? tab.id : null, revision = ++activationRevision; activation = activation.catch(() => {}).then(async () => { if (disposed || revision !== activationRevision) return; await api.activate(id); if (id && !disposed && revision === activationRevision) options.onPresentationInvalidated?.() }).catch(() => { if (!disposed && revision === activationRevision) notify('会话选择更新失败。') }) }
  function rememberRetired(id: string) { retired.add(id); if (retired.size > 256) retired.delete(retired.values().next().value!); const events = early.get(id); if (events) for (const event of events) if (event.type === 'frame') earlyBytes -= event.frame.data.byteLength; early.delete(id); earlyErrors.delete(id) }
  function applyEvent(tab: PrototypeTab, event: SessionEvent) {
    if (event.type === 'state') {
      if (!states.includes(event.state) || (tab.state === 'error' || tab.state === 'certificate-required') && event.state === 'closed') return
      if (tab.state === 'connecting' && event.state === 'connected') tab.toolbarVisible = true
      tab.state = event.state; tab.code = (event.code || '').slice(0, 128); tab.message = (event.message || '').slice(0, 1024)
      if (!live(tab)) {
        tab.cardStatus = 'off'
        tab.clipboardFiles = []; tab.clipboardState = 'ready'; tab.clipboardMessage = ''
        deactivate(tab)
        if (active() === tab) activateSelected()
      } else if (state.info?.platform !== 'win32') activateSelected()
      change()
    } else if (event.type === 'smartcard' && tab.state === 'connected') {
      tab.cardStatus = event.status
      if (event.message && active() === tab && !state.locked) notify(event.message)
      else change()
    } else if (event.type === 'fullscreen') {
      tab.fullscreen = event.enabled
      if (!tab.fullscreen && !tab.toolbarVisible) tab.diagnosticsVisible = false
      change()
    } else if (event.type === 'metrics') {
      for (const [key, value] of Object.entries(event.metrics).slice(0, 48)) if (key.length <= 80 && (value === null || typeof value === 'number' && Number.isFinite(value) || typeof value === 'string' || typeof value === 'boolean')) tab.metrics[key] = typeof value === 'string' ? value.slice(0, 512) : value
      change()
    } else if (event.type === 'activity') {
      if ((state.activeKey !== tab.key || state.formOpen || state.locked) && !tab.activity) { tab.activity = true; change() }
    } else if (event.type === 'input-released') {
      options.onInputReleased?.(tab.id)
    } else if (event.type === 'clipboard-files') {
      if (!['connecting', 'connected'].includes(tab.state) || !Number.isSafeInteger(event.generation) || event.generation < 0 || event.generation < tab.clipboardGeneration || !Array.isArray(event.files)) return
      if (event.generation > tab.clipboardGeneration) { tab.clipboardMessage = ''; tab.clipboardState = 'ready' }
      tab.clipboardGeneration = event.generation
      tab.clipboardFiles = event.files.slice(0, 1024).filter(file => file && Number.isSafeInteger(file.index) && file.index >= 0 && typeof file.name === 'string' && file.name.length > 0 && file.name.length <= 256 && !/[\r\n\0]/.test(file.name) && Number.isSafeInteger(file.size) && file.size >= 0 && typeof file.directory === 'boolean').map(file => ({ index: file.index, name: file.name, size: file.size, directory: file.directory }))
      change()
    } else if (event.type === 'clipboard-status') {
      if (!['connecting', 'connected'].includes(tab.state) || !['busy', 'ready', 'error'].includes(event.state)) return
      tab.clipboardState = event.state; tab.clipboardMessage = (event.message || '').slice(0, 512)
      if (event.state === 'error') notify(tab.clipboardMessage || '剪贴板操作失败。')
      else if (event.state === 'ready' && tab.clipboardMessage && state.info?.platform === 'win32' && active() === tab && !state.locked)
        options.onNotice?.(tab.clipboardMessage, 'info')
      change()
    } else if (event.type === 'frame' && tab.state !== 'error' && tab.state !== 'closed' && tab.state !== 'certificate-required') options.onFrame?.(tab, event.frame)
  }
  function onEvent(event: PrototypeEvent) {
    if (disposed || !event) return
    if (event.type === 'lock') { if (event.locked === state.locked) return; if (event.locked) clearLogins(); state.locked = event.locked; for (const tab of state.tabs) deactivate(tab); activateSelected(); change(); return }
    if (typeof event.id !== 'string' || retired.has(event.id)) return
    const tab = state.tabs.find(tab => tab.id === event.id)
    if (tab) { applyEvent(tab, event); return }
    if (!creating || earlyErrors.has(event.id)) return
    const events = early.get(event.id) || [], bytes = event.type === 'frame' ? event.frame.data.byteLength : 0
    if (events.length >= 128 || early.size >= 16 && !early.has(event.id) || earlyBytes + bytes > 64 * 1024 * 1024) { earlyErrors.add(event.id); if (api) safe(() => api.close(event.id)); return }
    events.push(event); early.set(event.id, events); earlyBytes += bytes
  }
  const unsubscribe = api?.onEvent(onEvent) || (() => {})
  async function loadInfo() {
    try { const info = api ? await api.info() : browserInfo; if (!disposed) { state.info = info; change() } }
    catch { if (!disposed) { state.info = { ...browserInfo, reason: '无法读取 RDP 后端状态。' }; change() } }
  }
  async function connect(input: ConnectRequest) {
    input = { ...input, username: input.username.trim() || 'administrator' }
    validateConnect(input)
    if (disposed || state.locked || !api || !state.info?.available) throw new Error(state.info?.reason || 'RDP 后端不可用。')
    if (state.tabs.length >= 4) throw new Error('最多打开 4 个 RDP 标签。')
    deactivate(active())
    const tab: PrototypeTab = { key: options.key?.() || crypto.randomUUID(), id: '', host: input.host.trim(), port: input.port, username: input.username.trim(), domain: input.domain.trim(), state: 'connecting', code: '', message: '', metrics: {}, fullscreen: false, toolbarVisible: false, diagnosticsVisible: false, activity: false, pending: true, clipboardFiles: [], clipboardGeneration: -1, clipboardState: 'ready', clipboardMessage: '' }
    state.tabs.push(tab); state.activeKey = tab.key; state.formOpen = false; state.notice = ''; creating++; pendingLogins.add(input); activateSelected(); change()
    try {
      const size = state.info.platform === 'darwin' && options.measureViewport ? await options.measureViewport(tab.key) : undefined
      if (disposed || !state.tabs.includes(tab)) return
      if (!pendingLogins.has(input) || state.locked) throw new Error('工作区已锁定')
      Object.assign(input, size, {host:tab.host, username:tab.username, domain:tab.domain})
      const result = await api.connect(input)
      if (disposed || !state.tabs.includes(tab)) { rememberRetired(result.id); safe(() => api.close(result.id)); return }
      if (!result.id || state.tabs.some(other => other !== tab && other.id === result.id)) throw new Error('invalid-session')
      tab.id = result.id; tab.pending = false
      if (earlyErrors.has(result.id)) { rememberRetired(result.id); tab.state = 'error'; tab.code = 'EARLY_EVENT_LIMIT'; tab.message = '连接初始化事件超过限制。'; safe(() => api.close(result.id)) }
      else { const events = early.get(result.id) || []; for (const event of events) if (event.type === 'frame') earlyBytes -= event.frame.data.byteLength; early.delete(result.id); for (const event of events) applyEvent(tab, event) }
      activateSelected()
      change()
    } catch (error) {
      if (!disposed && state.tabs.includes(tab)) {
        tab.pending = false
        tab.state = 'error'
        tab.code = 'CONNECT_FAILED'
        tab.message = '连接创建失败，请检查后端状态。'
        change()
      }
    }
    finally { input.password=''; pendingLogins.delete(input); creating--; if (!creating) { early.clear(); earlyErrors.clear(); earlyBytes = 0 } }
  }
  function selectTab(key: string) { const tab = state.tabs.find(tab => tab.key === key); if (!tab || disposed || state.locked) return; if (active() !== tab) deactivate(active()); state.activeKey = key; state.formOpen = false; tab.activity = false; activateSelected(); change() }
  function openForm() { if (disposed || state.locked) return; deactivate(active()); state.formOpen = true; activateSelected(); change() }
  function closeForm() { if (disposed || state.locked || !state.tabs.length) return; state.formOpen = false; activateSelected(); change() }
  function closeTab(key: string) { const index = state.tabs.findIndex(tab => tab.key === key); if (index < 0) return; const tab = state.tabs[index]; deactivate(tab); state.tabs.splice(index, 1); if (tab.id) { rememberRetired(tab.id); if (api) safe(() => api.close(tab.id)) } if (state.activeKey === key) state.activeKey = state.tabs[Math.min(index, state.tabs.length - 1)]?.key || ''; if (!state.tabs.length) state.formOpen = true; activateSelected(); change() }
  function toggleToolbar() {
    const tab = active()
    if (!tab || state.locked || state.formOpen) return
    tab.toolbarVisible = !tab.toolbarVisible
    if (!tab.toolbarVisible) tab.diagnosticsVisible = false
    change()
  }
  function toggleDiagnostics() {
    const tab = active()
    if (!tab || state.locked || state.formOpen) return
    tab.diagnosticsVisible = !tab.diagnosticsVisible
    // The title-bar connection details action can also open diagnostics.
    if (tab.diagnosticsVisible && !tab.fullscreen) tab.toolbarVisible = true
    change()
  }
  function notify(message: string) { state.notice = message.slice(0, 512); options.onNotice?.(state.notice); change() }
  function failSession(id: string, code: string, message: string) { const tab = state.tabs.find(tab => tab.id === id); if (!tab) return; tab.state = 'error'; tab.code = code; tab.message = message; deactivate(tab); activateSelected(); if (api) safe(() => api.close(id)); change() }
  function suspend(locked: boolean) { if (disposed || state.locked === locked) return; if (locked) clearLogins(); state.locked = locked; for (const tab of state.tabs) deactivate(tab); activateSelected(); change(); if (api) suspension = suspension.catch(() => {}).then(() => api.suspend({ locked })).catch(() => { if (!disposed && state.locked === locked) notify('暂停状态更新失败，请关闭当前连接。') }) }
  function presentation(requests: ViewPresentation[]) {
    desiredPresentation = requests; presentationRevision++
    if (presentationRunning || !api || disposed) return presentationTask
    presentationRunning = true
    presentationTask = (async () => {
      let completed = -1
      try {
        while (!disposed && completed !== presentationRevision) {
          completed = presentationRevision
          const selected = active(), selection = activationRevision
          const current = () => !disposed && completed === presentationRevision && selection === activationRevision && active() === selected
          const canShow = () => current() && selected && live(selected) && !state.locked && !state.formOpen
          const visible = canShow() && desiredPresentation.find(request => request.visible && request.id === selected?.id)
          for (const request of desiredPresentation) {
            if (!current()) break
            if (request === visible || !state.tabs.some(tab => tab.id === request.id && live(tab))) continue
            try { await api.bounds({ ...request, visible: false, focused: false }) }
            catch { /* A concurrent close invalidates this id. */ }
          }
          // A tab can change while a hide IPC is pending, before the next
          // renderer layout has been scheduled.
          if (visible && canShow()) {
            try { await api.bounds(visible) }
            catch { if (canShow()) notify('远程桌面视图更新失败。') }
          }
        }
      } finally { presentationRunning = false }
    })()
    return presentationTask
  }
  function dispose() { if (disposed) return; clearLogins(); disposed = true; presentationRevision++; unsubscribe(); for (const tab of state.tabs) if (tab.id && api) { safe(() => api.releaseInput(tab.id)); safe(() => api.close(tab.id)) } state.tabs.length = 0; early.clear(); earlyErrors.clear(); desiredPresentation = [] }
  return { state, loadInfo, connect, selectTab, openForm, closeForm, closeTab, toggleToolbar, toggleDiagnostics, suspend, presentation, whenPresented: () => presentationTask, failSession, notify, dispose, active }
}
