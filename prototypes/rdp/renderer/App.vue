<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, shallowRef, triggerRef, watch, useId } from 'vue'
import { Activity, CreditCard, Eye, EyeOff, GripVertical, Keyboard, LockKeyhole, Maximize, Minimize, Monitor, Pin, PanelRightClose, PanelRightOpen, Plus, Power, RefreshCw, X } from '@lucide/vue'
import Button from '../../../src/renderer/src/components/ui/Button.vue'
import PasswordVisibilityButton from '../../../src/renderer/src/components/ui/PasswordVisibilityButton.vue'
import Input from '../../../src/renderer/src/components/ui/Input.vue'
import Tips from '../../../src/renderer/src/components/ui/Tips.vue'
import { notify, clearTips } from '../../../src/renderer/src/tips'
import { notifyFormInvalid } from '../../../src/renderer/src/formTips'
import { createPrototypeModel, hiddenRect, type ConnectRequest, type PrototypeTab, type PrototypeWorkspace, type RdpPrototypeApi } from './model'
import { DirtyRectPresenter, validateFrame, type RdpFrame } from './frames'
import { createKeyboardInput, createWheelAccumulator, mapPointerButton, projectPointer, PTR_FLAGS_DOWN, PTR_FLAGS_MOVE } from './input'
import { createMoveBatcher, type PointerPosition } from './inputQueue'
import { controlsTarget, independentSurface, mountControls, panelSelector } from './controlsWindow'

const props = withDefaults(defineProps<{ embedded?:boolean; covered?:boolean; setupTarget?:HTMLElement|null; bridge?:RdpPrototypeApi; target?:{name:string;address:string;port:number;username:string;domain?:string}; visible?:boolean }>(),{embedded:false,visible:true})
const emit=defineEmits<{state:[value:string];session:[id:string];close:[];reconnect:[];toolbarHidden:[]}>()
const instanceId=useId(), elementId=(id:string)=>props.embedded?instanceId+'-'+id:id
const api = props.bridge || window.rdpPrototype
const state = shallowRef<PrototypeWorkspace>({ tabs: [], activeKey: '', formOpen: true, locked: false, info: null, notice: '' })
const form = reactive({ host: props.target?.address||'', port: String(props.target?.port||3389), username: props.target?.username||'', domain: props.target?.domain||'', password: '' })
const creating = ref(false), revealPassword = ref(false), viewportFocus = ref(''), toolsButton = ref<InstanceType<typeof Button>>()
const viewportElements = new Map<string, HTMLElement>(), canvasElements = new Map<string, HTMLCanvasElement>(), presenters = new Map<string, DirtyRectPresenter>()
const waitingFrames = new Map<string, { frames: RdpFrame[]; bytes: number }>(), localFrames = new Map<string, { frames: number; renderMs: number; width: number; height: number }>()
const keyboardInputs = new Map<string, ReturnType<typeof createKeyboardInput>>(), inputHosts = new Map<string, HTMLTextAreaElement>(), pointerButtons = new Map<string, Set<number>>()
const inputGenerations = new Map<string, number>(), focusBarriers = new Map<string, Promise<void>>()
const wheelAccumulators = new Map<string, { accumulator: ReturnType<typeof createWheelAccumulator>; point: PointerPosition }>()
const metricTick = ref(0)
const clipboardPending = reactive(new Set<string>())
let disposed = false, observer: ResizeObserver | undefined, boundsFrame = 0, wheelFrame = 0, lastLayout = '', metricsTimer = 0
const moves = createMoveBatcher((id, point) => { const tab = state.value.tabs.find(tab => tab.id === id); if (tab) sendInput(tab, { id, kind: 'pointer', ...point, flags: PTR_FLAGS_MOVE }) }, { request: callback => requestAnimationFrame(callback), cancel: handle => cancelAnimationFrame(handle) })
const model = createPrototypeModel(api, {
  async measureViewport(key) {
    await nextTick()
    const rect = viewportElements.get(key)?.getBoundingClientRect()
    if (rect && rect.width >= 320 && rect.height >= 200) return { width: Math.floor(rect.width), height: Math.floor(rect.height) }
  },
  onChange() { triggerRef(state); scheduleBounds() },
  onNotice(message, tone = 'error') { if (message) notify(message, tone) },
  onFrame: receiveFrame,
  onPresentationInvalidated: invalidateBounds,
  onDeactivate(id) { clearQueuedInput(id); pointerButtons.delete(id); if (viewportFocus.value && state.value.tabs.find(tab => tab.key === viewportFocus.value)?.id === id) viewportFocus.value = '' },
  onInputReleased(id) { const tab = state.value.tabs.find(tab => tab.id === id); if (tab?.key === state.value.activeKey && !state.value.formOpen && !state.value.locked) releaseToTools(tab) }
})
state.value = model.state
const active = computed(() => state.value.tabs.find(tab => tab.key === state.value.activeKey))
const renderingFrames = computed(() => state.value.info?.rendering === 'frames')
// Some Windows hosts need interaction on the remote logon screen before
// LoginComplete. Only expose it on request, and only for that connection.
const manualLogin = ref('')
const loginOffer = ref('')
watch(() => {
  const tab = state.value.tabs.find(item => item.key === state.value.activeKey)
  return state.value.info?.rendering === 'native' && tab?.state === 'connecting' && tab.code === 'authenticating' ? tab.key : ''
}, (key, _old, cleanup) => {
  loginOffer.value = ''
  if (!key) return
  const timer = setTimeout(() => { loginOffer.value = key }, 2000)
  cleanup(() => clearTimeout(timer))
})
watch(manualLogin, scheduleBounds)
const canCommand = computed(() => !state.value.formOpen && !state.value.locked && props.visible && Boolean(api && active.value?.id && active.value.state === 'connected'))
const controlsRoot = shallowRef<HTMLElement | null>(null)
const controlsRetry = ref(0)
watch([() => canCommand.value && state.value.info?.floatingControls, controlsRetry], ([enabled], _, cleanup) => {
  if (!enabled) return
  const owner = Symbol()
  independentSurface.value = owner
  let timer: ReturnType<typeof setTimeout>, attempts = 0
  let unmount: (() => void) | undefined
  function detached() {
    unmount?.()
    unmount = undefined
    controlsRoot.value = null
    attempts = 0
    timer = setTimeout(openControls, 80)
  }
  function openControls() {
    if (disposed || independentSurface.value !== owner) return
    const root = controlsTarget()
    if (!root) {
      if (++attempts < 5) timer = setTimeout(openControls, 100 * attempts)
      else notify('无法打开远程桌面工具栏，请点击工具栏按钮重试。', 'error')
      return
    }
    controlsRoot.value = root
    unmount = mountControls(root, scheduleBounds)
    root.ownerDocument.defaultView?.addEventListener('pagehide', detached, { once: true })
    invalidateBounds()
  }
  cleanup(() => {
    clearTimeout(timer)
    controlsRoot.value?.ownerDocument.defaultView?.removeEventListener('pagehide', detached)
    unmount?.()
    controlsRoot.value = null
    if (independentSurface.value === owner) independentSurface.value = undefined
    invalidateBounds()
  })
  openControls()
})
const fullscreen = computed(() => canCommand.value && state.value.tabs.some(tab => tab.key === state.value.activeKey && tab.fullscreen))
const pinned = ref(true), toolbarOpen = ref(true)
let hideTimer: ReturnType<typeof setTimeout>
function revealToolbar() {
  clearTimeout(hideTimer)
  toolbarOpen.value = true
}
function hideToolbarSoon() {
  clearTimeout(hideTimer)
  hideTimer = setTimeout(() => {
    if (!pinned.value && !props.covered && !active.value?.diagnosticsVisible && !fullscreenTools()?.matches(':hover, :focus-within'))
      toolbarOpen.value = false
  }, 450)
}
function fullscreenTools() {
  return active.value && (controlsRoot.value || viewportElements.get(active.value.key)?.parentElement)?.querySelector<HTMLElement>('.rdp-session-toolbar')
}
function togglePin(event: MouseEvent) {
  pinned.value = !pinned.value
  if (!pinned.value && event.detail) (event.currentTarget as HTMLElement).blur()
  if (pinned.value) revealToolbar()
  else if (!fullscreenTools()?.matches(':hover')) hideToolbarSoon()
}
watch(fullscreen, () => { pinned.value = true; revealToolbar(); scheduleBounds() })
watch([toolbarOpen, pinned], scheduleBounds)
const stateNames = { connecting: '正在连接', connected: '已连接', closed: '连接已关闭', error: '连接失败', 'certificate-required': '需要验证远程证书' } as const
const diagnosticRows = computed(() => {
  metricTick.value
  const tab = active.value, info = state.value.info
  const rows: [string, string][] = [['平台', info?.platform || '—'], ['后端', info?.backend || '—'], ['绘制', info ? info.rendering === 'frames' ? 'Canvas RGBA 脏区（软件）' : '原生视图' : '—']]
  if (info?.versions) rows.push(...Object.entries(info.versions).map(([key, value]) => [key, value] as [string, string]))
  if (tab) {
    const { nativeClipboard, clipboardActive, clipboardPause, clipboardProgress, desktopCursorChanged, ownedDesktop, rdpControlVersion,
      requestedDesktopScale, initialScaleAccepted, desktopWidth, desktopHeight, viewportWidth, viewportHeight,
      requestedDesktopWidth, requestedDesktopHeight, remoteWidth, remoteHeight, pixelAligned,
      displayUpdateAccepted, displayUpdateError, ...other } = tab.metrics
    rows.push(['状态', stateNames[tab.state]], ['远程地址', `${tab.host}:${tab.port}`])
    if (info?.platform === 'win32') {
      if (rdpControlVersion) rows.push(['RDP 控件', 'MsRdpClient' + rdpControlVersion])
      if (requestedDesktopScale) rows.push(['请求桌面缩放', requestedDesktopScale + '%'])
      if (initialScaleAccepted === false) rows.push(['初始缩放', '控件未接受'])
      if (desktopWidth && desktopHeight) rows.push(['初始桌面', `${desktopWidth} × ${desktopHeight}`])
      if (viewportWidth && viewportHeight) rows.push(['本地视口', `${viewportWidth} × ${viewportHeight}`])
      if (remoteWidth && remoteHeight) rows.push(['远端回报', `${remoteWidth} × ${remoteHeight}`])
      if (typeof pixelAligned === 'boolean') rows.push(['显示方式', (pixelAligned ? '1:1 原始像素' : '适应窗口') + (remoteWidth ? '' : '（按初始尺寸）')])
      if (requestedDesktopWidth && requestedDesktopHeight) rows.push(['请求分辨率', `${requestedDesktopWidth} × ${requestedDesktopHeight}`])
      if (typeof displayUpdateAccepted === 'boolean') rows.push(['分辨率更新', displayUpdateAccepted ? '控件已受理' : ('未受理 ' + (displayUpdateError || '')).trim()])
      rows.push(['桌面宿主', ownedDesktop === true ? '独立原生窗口' : '等待系统确认'])
      rows.push(['桌面指针', desktopCursorChanged === true ? '已检测到指针变化' : desktopCursorChanged === false ? '尚未检测到指针变化' : '等待鼠标移入远程桌面'])
      rows.push(['Windows 剪贴板', nativeClipboard === false ? '无法安全切换，已禁用' : clipboardActive ? '自动同步已开启' : clipboardPause ? '已暂停（' + clipboardPause + '）' : '已暂停'])
      rows.push(['最近同步', typeof clipboardProgress === 'string' ? clipboardProgress : '暂无主动同步记录'])
    } else if (typeof clipboardProgress === 'string') rows.push(['最近自动同步异常', clipboardProgress])
    rows.push(...Object.entries(other).map(([key, value]) => [key, value === null ? '—' : String(value)] as [string, string]))
  }
  const frame = tab?.id ? localFrames.get(tab.id) : undefined
  if (frame) rows.push(['桌面像素', `${frame.width} × ${frame.height}`], ['已绘制帧', String(frame.frames)], ['最近绘制耗时', `${frame.renderMs.toFixed(2)} ms`])
  return rows
})

function existing(id: string) { return !disposed && state.value.tabs.some(tab => tab.id === id) }
function clearQueuedInput(id: string) { inputGenerations.set(id, (inputGenerations.get(id) || 0) + 1); focusBarriers.delete(id); keyboardInputs.get(id)?.reset(); const tab = state.value.tabs.find(tab => tab.id === id), host = tab && inputHosts.get(tab.key); if (host) host.value = ''; moves.remove(id); wheelAccumulators.delete(id); if (!wheelAccumulators.size && wheelFrame) { cancelAnimationFrame(wheelFrame); wheelFrame = 0 } }
function releaseInput(id: string) {
  clearQueuedInput(id)
  pointerButtons.delete(id)
  // release-input clears main-process focus immediately. A refocus before
  // the next frame must resend focused bounds even at the same dimensions.
  if (renderingFrames.value) lastLayout = ''
  if (api) void api.releaseInput(id).catch(() => {})
}
function releaseAll() { viewportFocus.value = ''; for (const tab of state.value.tabs) if (tab.id) releaseInput(tab.id) }
function leaveViewport() { const tab = active.value; if (tab?.id) releaseInput(tab.id); viewportFocus.value = ''; const host = tab && inputHosts.get(tab.key); if (host && document.activeElement === host) host.blur(); scheduleBounds() }
function releaseToTools(tab: PrototypeTab) { if (!props.visible || disposed || tab.key !== state.value.activeKey) return; leaveViewport()
  if (fullscreen.value) { revealToolbar(); void nextTick(() => fullscreenTools()?.querySelector<HTMLElement>('.rdp-pin')?.focus()) }
  else (toolsButton.value?.$el as HTMLElement | undefined)?.focus() }
function markViewportFocused(tab: PrototypeTab) { if (!props.visible || disposed || state.value.locked || state.value.formOpen || tab.key !== state.value.activeKey || tab.state !== 'connected') return; viewportFocus.value = tab.key; const previous = focusBarriers.get(tab.id) || Promise.resolve(); focusBarriers.set(tab.id, Promise.all([previous.catch(() => {}), syncBounds()]).then(() => {})) }
function focusViewport(tab: PrototypeTab) { if (!props.visible || disposed || state.value.locked || state.value.formOpen || tab.key !== state.value.activeKey || tab.state !== 'connected') return; (renderingFrames.value ? inputHosts.get(tab.key) : viewportElements.get(tab.key))?.focus({ preventScroll: true }); markViewportFocused(tab) }
// Native approval sheets and the PIN dialog can leave focus on the page.
// Only return it to the same desktop that owned it before the prompt.
function captureInputFocus() {
  const tab = active.value
  if (!tab || !inputReady(tab) || props.covered) return
  const host = inputHosts.get(tab.key)
  if (!host || document.activeElement !== host) return
  const revision = visibilityRevision
  return () => {
    if (disposed || revision !== visibilityRevision || props.covered || !props.visible ||
        active.value !== tab || !host.isConnected || !document.hasFocus() ||
        document.visibilityState !== 'visible' || document.querySelector('dialog[open], [aria-modal="true"]')) return
    const current = document.activeElement
    if (current !== document.body && current !== host && current !== viewportElements.get(tab.key)) return
    // Chromium can restore activeElement when closing the PIN dialog without
    // reactivating the Mac text input context. Give it a new focus transition.
    if (current === host && !keyboardInputs.get(tab.id)?.isComposing()) host.blur()
    focusViewport(tab)
  }
}
function bindInputHost(key: string, element: unknown) { if (element instanceof HTMLTextAreaElement) inputHosts.set(key, element); else inputHosts.delete(key) }
function bindViewport(key: string, element: unknown) {
  const previous = viewportElements.get(key)
  if (!(element instanceof HTMLElement)) { if (previous) observer?.unobserve(previous); viewportElements.delete(key); return }
  if (previous !== element) { if (previous) observer?.unobserve(previous); viewportElements.set(key, element); observer?.observe(element) }
  scheduleBounds()
}
const vObserveOverlay = {
  mounted(element: HTMLElement) { observer?.observe(element) },
  beforeUnmount(element: HTMLElement) { observer?.unobserve(element) }
}
function nativeOverlayRects(viewport: HTMLElement, rect: DOMRect) {
  const root = controlsRoot.value || viewport.parentElement
  const controls = '.rdp-overlays > *, .tips-stack:has(.operation-tip)'
  const overlays = root?.querySelectorAll<HTMLElement>(controlsRoot.value ? controls + ', ' + panelSelector : controls)
  const left = controlsRoot.value ? 0 : rect.left, top = controlsRoot.value ? 0 : rect.top
  return Array.from(overlays || [], element => {
    const box = element.getBoundingClientRect()
    const x = Math.floor(box.left - left), y = Math.floor(box.top - top)
    return { x, y, width: Math.ceil(box.right - left) - x, height: Math.ceil(box.bottom - top) - y }
  })
}
function bindCanvas(key: string, element: unknown) {
  if (!(element instanceof HTMLCanvasElement)) { canvasElements.delete(key); return }
  canvasElements.set(key, element)
  const tab = state.value.tabs.find(tab => tab.key === key)
  if (!tab?.id) return
  const waiting = waitingFrames.get(tab.id)
  if (waiting) { waitingFrames.delete(tab.id); for (const frame of waiting.frames) paintFrame(tab, element, frame) }
}
function receiveFrame(tab: PrototypeTab, frame: RdpFrame) {
  if (disposed || !existing(tab.id)) return
  const canvas = canvasElements.get(tab.key)
  if (canvas) { paintFrame(tab, canvas, frame); return }
  try {
    validateFrame(frame)
    const pending = waitingFrames.get(tab.id) || { frames: [], bytes: 0 }
    if (pending.frames.length >= 64 || pending.bytes + frame.data.byteLength > 64 * 1024 * 1024) throw new Error('queue-budget')
    pending.frames.push(frame); pending.bytes += frame.data.byteLength; waitingFrames.set(tab.id, pending)
  } catch { model.failSession(tab.id, 'FRAME_QUEUE_INVALID', '远程帧初始化失败，连接已停止。') }
}
function paintFrame(tab: PrototypeTab, canvas: HTMLCanvasElement, frame: RdpFrame) {
  if (!existing(tab.id) || tab.state === 'error' || tab.state === 'closed') return
  try {
    const presenter = presenters.get(tab.id) || new DirtyRectPresenter(canvas); presenters.set(tab.id, presenter)
    const result = presenter.present(frame), previous = localFrames.get(tab.id)
    localFrames.set(tab.id, { frames: (previous?.frames || 0) + 1, renderMs: result.renderMs, width: result.desktopWidth, height: result.desktopHeight })
    if (api) void api.present({ id: tab.id, seq: result.seq, renderMs: result.renderMs }).catch(() => { if (existing(tab.id) && tab.state === 'connected') model.failSession(tab.id, 'FRAME_ACK_FAILED', '远程帧确认失败，连接已停止。') })
  } catch { waitingFrames.delete(tab.id); model.failSession(tab.id, 'FRAME_INVALID', '远程画面数据无效，连接已停止。') }
}
function invalidateBounds() { lastLayout='';scheduleBounds() }
function scheduleBounds() {
  if (disposed) return
  void nextTick(() => { if (!disposed && !boundsFrame) boundsFrame = requestAnimationFrame(() => { void syncBounds() }) })
}
function syncBounds(): Promise<void> {
  if (boundsFrame) cancelAnimationFrame(boundsFrame)
  boundsFrame = 0
  if (disposed) return Promise.resolve()
  // A covered Chromium document can be hidden while the Windows child still
  // owns a live desktop. The main process and HWND handle actual minimization.
  const native = state.value.info?.rendering === 'native'
  const canDisplay = native || document.visibilityState === 'visible'
  // Pair the measured viewport with its window. A delayed toolbar measurement
  // can arrive after the parent has already started another resize.
  const windowFrame = native ? { width: window.innerWidth, height: window.innerHeight, fullscreen: fullscreen.value } : undefined
  const requests = state.value.tabs.filter(tab => tab.id).flatMap(tab => {
    const element = viewportElements.get(tab.key), rect = element?.getBoundingClientRect()
    const selected = Boolean(props.visible && canDisplay && state.value.activeKey === tab.key && ['connecting', 'connected'].includes(tab.state) && !state.value.formOpen && !state.value.locked)
    const visible = Boolean(selected && rect && rect.width >= 1 && rect.height >= 1)
    if (native && selected && !visible) return []
    // ActiveX needs a visible, correctly sized HWND to begin connecting.
    // Expose only a single pixel of the blank host until login.
    const layer = visible && controlsRoot.value
    const floating = Boolean(visible && state.value.info?.floatingControls && tab.state === 'connected')
    const coverDesktop = (props.covered && !floating) || (tab.state === 'connecting' && manualLogin.value !== tab.key)
    if (layer && rect) {
      layer.style.setProperty('--rdp-left', rect.left + 'px')
      layer.style.setProperty('--rdp-top', rect.top + 'px')
      layer.style.setProperty('--rdp-width', rect.width + 'px')
      layer.style.setProperty('--rdp-height', rect.height + 'px')
    }
    const modal = Boolean(layer && layer.querySelector(panelSelector))
    const overlays = visible && element && rect && native
      ? coverDesktop ? [{ x: 0, y: 0, width: Math.floor(rect.width), height: Math.floor(rect.height) }] : floating && !layer ? [] : nativeOverlayRects(element, rect)
      : undefined
    return { id: tab.id, overlays, floating, modal, windowFrame, rect: rect && visible ? { x: Math.round(rect.left), y: Math.round(rect.top), width: Math.max(1, Math.floor(rect.width)), height: Math.max(1, Math.floor(rect.height)) } : hiddenRect, visible, focused: visible && !props.covered && viewportFocus.value === tab.key && document.hasFocus() }
  })
  const layout = JSON.stringify(requests)
  if (layout === lastLayout) return model.whenPresented()
  lastLayout = layout; return model.presentation(requests)
}
async function submitConnection(event?: Event) {
  event?.preventDefault()
  if (creating.value || state.value.locked) return
  const rect = viewportElements.values().next().value?.getBoundingClientRect()
  const request: ConnectRequest = { host: form.host, port: Number(form.port), username: form.username, domain: form.domain, password: form.password, width: Math.max(320, Math.floor(rect?.width || 1024)), height: Math.max(240, Math.floor(rect?.height || 768)), network: 'auto' }
  form.password = ''; revealPassword.value = false; creating.value = true
  try { if(props.embedded)for(const tab of [...state.value.tabs])closeTab(tab.key); const pending = model.connect(request); request.password = ''; await pending } catch (error) { model.notify(error instanceof Error ? error.message : '无法启动连接。') }
  finally { request.password = ''; if (!disposed) creating.value = false }
}
function formEnter(event: KeyboardEvent) { if (event.isComposing || event.repeat || event.keyCode === 229) { event.preventDefault(); return } }
function openForm() { if(props.embedded)for(const tab of [...state.value.tabs]){if(tab.id)releaseInput(tab.id)}; form.password = ''; revealPassword.value = false; leaveViewport(); model.openForm(); void nextTick(() => document.getElementById('rdp-host')?.focus()) }
function closeForm() { form.password = ''; revealPassword.value = false; model.closeForm() }
function selectTab(key: string) { form.password = ''; model.selectTab(key); lastLayout = ''; scheduleBounds() }
function closeTab(key: string) { const tab = state.value.tabs.find(tab => tab.key === key); if (tab?.id) { waitingFrames.delete(tab.id); presenters.delete(tab.id); localFrames.delete(tab.id); releaseInput(tab.id); keyboardInputs.delete(tab.id) } model.closeTab(key); if(props.embedded&&!creating.value)emit('close'); lastLayout = ''; scheduleBounds() }
function toggleToolbar() {
  leaveViewport()
  if (canCommand.value && state.value.info?.floatingControls && (!controlsRoot.value || controlsRoot.value.ownerDocument.defaultView?.closed)) {
    controlsRetry.value++
    if (active.value?.toolbarVisible) return
  }
  model.toggleToolbar()
  if (!active.value?.toolbarVisible) emit('toolbarHidden')
}
function toggleDiagnostics() {
  leaveViewport()
  if (fullscreen.value && !active.value?.diagnosticsVisible) revealToolbar()
  model.toggleDiagnostics()
  if (fullscreen.value && !active.value?.diagnosticsVisible) hideToolbarSoon()
}
async function command(action: 'ctrl-alt-del' | 'fullscreen' | 'smartcard-on' | 'smartcard-off') {
  const tab = active.value
  if (!api || !tab?.id || !canCommand.value) return
  const id = tab.id; leaveViewport()
  try { await api.command({ id, action }); if (existing(id)) { lastLayout = ''; scheduleBounds() } }
  catch { if (existing(id)) model.notify('操作未完成，请检查连接状态。') }
}
function pause() { form.password = ''; revealPassword.value = false; releaseAll(); model.suspend(true); lastLayout = ''; scheduleBounds() }
function resume() { model.suspend(false); lastLayout = ''; scheduleBounds() }
function inputReady(tab: PrototypeTab) { return Boolean(props.visible && !disposed && api && renderingFrames.value && tab.id && tab.key === state.value.activeKey && tab.state === 'connected' && !state.value.formOpen && !state.value.locked && viewportFocus.value === tab.key) }
function queueInput(tab: PrototypeTab, operation: () => Promise<void>, failure: string) {
  if (!inputReady(tab)) return Promise.resolve()
  const revision = inputGenerations.get(tab.id) || 0
  const queued = (focusBarriers.get(tab.id) || Promise.resolve()).catch(() => {}).then(async () => { if ((inputGenerations.get(tab.id) || 0) === revision && inputReady(tab)) await operation() }).catch(() => { if (existing(tab.id) && tab.state === 'connected') model.notify(failure) })
  focusBarriers.set(tab.id, queued)
  return queued
}
function sendInput(tab: PrototypeTab, input: Parameters<NonNullable<typeof api>['input']>[0]) { const bridge = api; if (bridge) void queueInput(tab, () => bridge.input(input), '远程输入发送失败。') }
function prepareRemoteCopy(tab: PrototypeTab) { const bridge = api; return bridge?.clipboard ? queueInput(tab, () => bridge.clipboard({ id: tab.id, action: 'copy-intent' }), '无法准备远程复制，请检查连接状态。') : Promise.resolve() }
function keyboardFor(tab: PrototypeTab) {
  let keyboard = keyboardInputs.get(tab.id)
  if (!keyboard) { keyboard = createKeyboardInput({ platform: state.value.info?.platform || '', send: input => sendInput(tab, { id: tab.id, ...input }), release: () => releaseToTools(tab), invalidText: () => model.notify('输入文本超过长度限制或包含无效字符。'), paste: () => { void pasteFromKeyboard(tab) }, remoteCopy: () => { void prepareRemoteCopy(tab) } }); keyboardInputs.set(tab.id, keyboard) }
  return keyboard
}
function keyEvent(tab: PrototypeTab, event: KeyboardEvent, down: boolean) {
  if (!inputReady(tab)) return
  event.stopPropagation()
  const keyboard = keyboardFor(tab), wasComposing = keyboard.isComposing()
  if (keyboard.key(event, down)) event.preventDefault()
  if (wasComposing && !keyboard.isComposing()) {
    const host = inputHosts.get(tab.key)
    if (host) host.value = ''
  }
}
function compositionStart(tab: PrototypeTab) { if (inputReady(tab)) keyboardFor(tab).compositionStart() }
function compositionEnd(tab: PrototypeTab, event: CompositionEvent) { if (inputReady(tab)) keyboardFor(tab).compositionEnd(event.data); const host = inputHosts.get(tab.key); if (host) host.value = '' }
function beforeTextInput(tab: PrototypeTab, event: Event) { const input = event as InputEvent; if (!inputReady(tab)) { event.preventDefault(); return }; if (keyboardFor(tab).beforeInput(input.data, input.inputType, input.isComposing)) event.preventDefault() }
function textInput(tab: PrototypeTab, event: Event) { const input = event as InputEvent, host = event.target as HTMLTextAreaElement; if (inputReady(tab)) keyboardFor(tab).input(input.data ?? host.value, input.isComposing); if (!input.isComposing && !keyboardInputs.get(tab.id)?.isComposing()) host.value = '' }
function clipboardBusy(tab: PrototypeTab) { return clipboardPending.has(tab.id) || tab.clipboardState === 'busy' }
function canUseClipboard(tab: PrototypeTab) { return Boolean(tab.key === state.value.activeKey && canCommand.value && !clipboardBusy(tab)) }
async function pasteFromKeyboard(tab: PrototypeTab) {
  const bridge = api
  if (!bridge?.clipboard || !inputReady(tab)) return
  clipboardPending.add(tab.id)
  try { await queueInput(tab, () => bridge.clipboard({ id: tab.id, action: 'to-remote' }), '剪贴板操作未完成，请检查连接状态。') }
  finally { clipboardPending.delete(tab.id) }
}
function dragOver(tab: PrototypeTab, event: DragEvent) { if (!event.dataTransfer?.types.includes('Files')) return; event.preventDefault(); event.dataTransfer.dropEffect = renderingFrames.value && api?.dropFiles && canUseClipboard(tab) ? 'copy' : 'none' }
async function dropFiles(tab: PrototypeTab, event: DragEvent) {
  event.preventDefault()
  if (!renderingFrames.value) return
  const files = Array.from(event.dataTransfer?.files || [])
  if (!files.length || !api?.dropFiles || !canUseClipboard(tab)) return
  leaveViewport(); clipboardPending.add(tab.id)
  try { await api.dropFiles(tab.id, files) }
  catch (error) {
    const message = error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': Error: /, '') : ''
    if (existing(tab.id)) model.notify(message || '文件未能粘贴到远端，请检查连接和目标窗口。')
  }
  finally { clipboardPending.delete(tab.id) }
}
function startFileDrag(tab: PrototypeTab, event: DragEvent) { event.preventDefault(); if (!api?.startFileDrag || !canUseClipboard(tab) || !tab.clipboardFiles.length) return; leaveViewport(); try { api.startFileDrag(tab.id) } catch { if (existing(tab.id)) model.notify('无法开始拖出远程文件。') } }
function pointerEvent(tab: PrototypeTab, event: PointerEvent, action: 'move' | 'down' | 'up') {
  if (!renderingFrames.value || tab.state !== 'connected') return
  if (action === 'down') focusViewport(tab)
  if (!inputReady(tab)) return
  const canvas = canvasElements.get(tab.key), frame = localFrames.get(tab.id)
  if (!canvas || !frame) return
  const rect = canvas.getBoundingClientRect(), held = pointerButtons.get(tab.id) || new Set<number>(), point = projectPointer(event.clientX, event.clientY, { x: rect.left, y: rect.top, width: rect.width, height: rect.height }, frame.width, frame.height, held.size > 0)
  if (!point) return
  event.preventDefault()
  if (action === 'move') moves.push(tab.id, point)
  else {
    const flag = mapPointerButton(event.button)
    if (flag === null) return
    if (action === 'down') { held.add(event.button); pointerButtons.set(tab.id, held); (event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId) }
    else { if (!held.delete(event.button)) return; if (!held.size) (event.currentTarget as HTMLElement).releasePointerCapture?.(event.pointerId) }
    moves.remove(tab.id)
    sendInput(tab, { id: tab.id, kind: 'pointer', ...point, flags: flag | (action === 'down' ? PTR_FLAGS_DOWN : 0) })
  }
}
function flushWheel() {
  wheelFrame = 0
  let pending = false
  for (const [id, wheel] of wheelAccumulators) {
    const tab = state.value.tabs.find(tab => tab.id === id)
    if (!tab || !inputReady(tab)) { wheelAccumulators.delete(id); continue }
    for (const flags of wheel.accumulator.drain()) sendInput(tab, { id, kind: 'pointer', ...wheel.point, flags })
    pending ||= wheel.accumulator.hasPending()
  }
  if (pending && !disposed) wheelFrame = requestAnimationFrame(flushWheel)
}
function wheelEvent(tab: PrototypeTab, event: WheelEvent) {
  if (!renderingFrames.value || tab.state !== 'connected') return
  focusViewport(tab)
  if (!inputReady(tab)) return
  const canvas = canvasElements.get(tab.key), frame = localFrames.get(tab.id)
  if (!canvas || !frame) return
  const rect = canvas.getBoundingClientRect(), point = projectPointer(event.clientX, event.clientY, { x: rect.left, y: rect.top, width: rect.width, height: rect.height }, frame.width, frame.height)
  if (!point) return
  event.preventDefault()
  const wheel = wheelAccumulators.get(tab.id) || { accumulator: createWheelAccumulator(), point }
  wheel.point = point; wheel.accumulator.accumulate(event.deltaX, event.deltaY, event.deltaMode, rect.height); wheelAccumulators.set(tab.id, wheel)
  if (!wheelFrame) wheelFrame = requestAnimationFrame(flushWheel)
}
function blurViewport(tab: PrototypeTab, event?: FocusEvent) {
  if (event?.relatedTarget instanceof Node && viewportElements.get(tab.key)?.contains(event.relatedTarget)) return
  if (viewportFocus.value === tab.key) viewportFocus.value = ''
  const nativeHandoff = state.value.info?.rendering === 'native' && event && !event.relatedTarget
  if (tab.id && !nativeHandoff) releaseInput(tab.id)
  scheduleBounds()
}
function windowBlur() {
  // Moving focus into the Windows child HWND can blur Chromium too. The
  // native host checks the foreground window and releases keys on real blur.
  if (state.value.info?.rendering === 'native') return
  releaseAll()
  scheduleBounds()
}
function windowFocus() {
  if (state.value.info?.rendering === 'native') return
  const tab = active.value
  if (tab && !props.covered && document.activeElement === inputHosts.get(tab.key)) markViewportFocused(tab)
  else scheduleBounds()
}
function visibility() {
  if (state.value.info?.rendering === 'native') return
  if (document.visibilityState !== 'visible') releaseAll()
  invalidateBounds()
}
let visibilityRevision = 0
function surfaceVisibility(value: boolean) {
  const revision = ++visibilityRevision
  lastLayout = ''
  if (!value) {
    releaseAll(); form.password = ''
    // Native HWNDs outlive the DOM. Hide immediately, even if Chromium pauses RAF.
    void syncBounds()
  } else {
    const tab = active.value
    if (tab?.id && api && (tab.state === 'connecting' || tab.state === 'connected')) {
      const id = tab.id
      const activation = api.activate(id)
      if (state.value.info?.platform === 'win32') {
        // Chromium may pause RAF while the parent is covered. Present the
        // selected HWND as soon as both activation and v-show have finished.
        void Promise.all([activation, nextTick()]).then(() => {
          if (disposed || revision !== visibilityRevision || !props.visible || active.value?.id !== id || state.value.locked) return
          lastLayout = ''
          return syncBounds()
        }).catch(() => {})
        return
      }
      void activation.then(invalidateBounds).catch(() => {})
    }
    // The parent v-show must finish before measuring the restored viewport.
    scheduleBounds()
  }
}
watch(() => props.covered, covered => {
  invalidateBounds()
  if (!covered && fullscreen.value) hideToolbarSoon()
})
watch(()=>props.visible,surfaceVisibility,{flush:'sync'})
watch(()=>props.setupTarget,target=>{if(!target&&!props.visible)form.password=''},{flush:'sync'})
watch(()=>state.value.locked,value=>{if(value){form.password='';revealPassword.value=false;releaseAll()}})
watch(()=>{const tab=state.value.tabs.find(tab=>tab.key===state.value.activeKey);return [tab?.id,tab?.state]},()=>{if(active.value?.id)emit('session',active.value.id);if(active.value?.state)emit('state',active.value.state)})
async function windowsSecurity(id:string) {
  await syncBounds()
  if (active.value?.id === id && !props.covered && props.visible && canCommand.value) await command('ctrl-alt-del')
}
defineExpose({windowsSecurity,captureInputFocus,connect:async()=>{if(!state.value.info?.available)await model.loadInfo();await submitConnection()},openForm,showConnectionDetails:toggleDiagnostics,focusTerminal:()=>{if(active.value)focusViewport(active.value);return true},showSftpConnection:()=>{}})
function unload() { form.password = ''; releaseAll(); model.dispose(); if(!props.embedded)clearTips() }
onMounted(() => {
  observer = new ResizeObserver(scheduleBounds); for (const element of viewportElements.values()) observer.observe(element)
  window.addEventListener('resize', scheduleBounds); window.addEventListener('blur', windowBlur); window.addEventListener('focus', windowFocus); window.addEventListener('beforeunload', unload); document.addEventListener('visibilitychange', visibility)
  metricsTimer = window.setInterval(() => { metricTick.value++ }, 1000)
  void model.loadInfo(); if(!props.embedded)void nextTick(() => document.getElementById('rdp-host')?.focus())
})
onBeforeUnmount(() => { clearTimeout(hideTimer); disposed = true; form.password = ''; releaseAll(); moves.clear(); wheelAccumulators.clear(); cancelAnimationFrame(wheelFrame); model.dispose(); if(!props.embedded)clearTips(); observer?.disconnect(); cancelAnimationFrame(boundsFrame); clearInterval(metricsTimer); window.removeEventListener('resize', scheduleBounds); window.removeEventListener('blur', windowBlur); window.removeEventListener('focus', windowFocus); window.removeEventListener('beforeunload', unload); document.removeEventListener('visibilitychange', visibility); waitingFrames.clear(); presenters.clear(); localFrames.clear() })
</script>

<template>
  <div :id="embedded ? undefined : 'rdp-prototype'" class="rdp-prototype" :style="embedded ? {height:'100%'} : undefined" :class="{ 'is-rdp-fullscreen': fullscreen, 'is-darwin': state.info?.platform === 'darwin', 'is-win32': state.info?.platform === 'win32', 'has-native-desktop': !renderingFrames && !state.formOpen && !state.locked && (active?.state === 'connecting' || active?.state === 'connected') }">
    <header v-if="!embedded && !fullscreen" class="rdp-titlebar" @pointerdown="leaveViewport">
      <Button :id="elementId('rdp-new-connection')" class="rdp-fixed-tab" :disabled="state.locked" @click="openForm"><Monitor/>RDP 原型</Button>
      <div class="rdp-tab-strip" role="tablist" aria-label="RDP 会话">
        <div v-for="tab in state.tabs" :key="tab.key" class="rdp-tab" :class="{ selected: state.activeKey === tab.key && !state.formOpen, connected: tab.state === 'connected', failed: tab.state === 'error' || tab.state === 'certificate-required' }" :data-tab-key="tab.key" :data-session-id="tab.id" :data-state="tab.state">
          <button class="rdp-tab-select" :id="`rdp-tab-${tab.key}`" role="tab" :aria-selected="state.activeKey === tab.key && !state.formOpen" :aria-controls="`rdp-panel-${tab.key}`" :title="`${tab.host}:${tab.port} · ${stateNames[tab.state]}`" :disabled="state.locked" @click="selectTab(tab.key)"><Monitor/><span>{{tab.host}}</span><i v-if="tab.activity" class="rdp-activity-dot" aria-label="有新画面"/></button>
          <button class="rdp-tab-close" :aria-label="`关闭 ${tab.host}`" :disabled="state.locked" @click="closeTab(tab.key)"><X/></button>
        </div>
        <Button :id="elementId('rdp-add-tab')" variant="ghost" size="icon" aria-label="新建 RDP 连接" :disabled="state.locked" @click="openForm"><Plus/></Button>
      </div>
      <div class="rdp-title-actions"><Button :id="elementId('rdp-toolbar-toggle')" ref="toolsButton" variant="ghost" size="icon" :aria-label="active?.toolbarVisible ? '隐藏远程桌面工具栏' : '显示远程桌面工具栏'" :title="active?.toolbarVisible ? '隐藏远程桌面工具栏' : '显示远程桌面工具栏'" :aria-expanded="Boolean(active?.toolbarVisible)" :disabled="!active || state.formOpen || state.locked" @click="toggleToolbar"><PanelRightClose v-if="active?.toolbarVisible"/><PanelRightOpen v-else/></Button><Button :id="elementId('rdp-pause')" variant="ghost" size="icon" aria-label="手动暂停原型" title="手动暂停原型" :disabled="state.locked" @click="pause"><LockKeyhole/></Button></div>
    </header>
    <Teleport v-if="embedded && visible" to="#terminal-title-actions"><Button ref="toolsButton" variant="ghost" size="icon" aria-label="显示或隐藏远程桌面工具栏" :aria-expanded="Boolean(active?.toolbarVisible)" :disabled="!active || state.formOpen" @click="toggleToolbar"><PanelRightClose v-if="active?.toolbarVisible"/><PanelRightOpen v-else/></Button></Teleport>
    <main :id="elementId('rdp-content')" class="rdp-content">
      <Teleport :disabled="!setupTarget" :to="setupTarget || 'body'">
      <section v-if="state.formOpen && !state.locked" :id="elementId('rdp-connection-form-stage')" class="rdp-form-stage">
        <form :id="elementId('rdp-connection-form')" class="rdp-connection-form" @submit.prevent="submitConnection" @invalid.capture="notifyFormInvalid" @keydown.enter="formEnter">
          <header><h1>{{embedded ? target?.name : '新建 RDP 连接'}}</h1><Button v-if="state.tabs.length" variant="ghost" size="icon" aria-label="关闭新建连接" @click="closeForm"><X/></Button></header>
          <div class="rdp-form-fields"><div v-if="!embedded" class="rdp-address-row"><label>主机地址<Input :id="elementId('rdp-host')" v-model="form.host" label="主机地址" placeholder="IP 地址或域名" required maxlength="253" autocomplete="off"/></label><label>端口<Input :id="elementId('rdp-port')" v-model="form.port" label="RDP 端口" type="number" min="1" max="65535" required/></label></div><div v-if="!embedded" class="rdp-identity-row"><label>账号<Input :id="elementId('rdp-username')" v-model="form.username" label="RDP 账号" placeholder="administrator" maxlength="256" autocomplete="off"/></label><label><span>域 <span class="rdp-optional">可选</span></span><Input :id="elementId('rdp-domain')" v-model="form.domain" label="RDP 域" placeholder="LAB" maxlength="256" autocomplete="off"/></label></div><p v-if="embedded" class="rdp-backend-unavailable">{{form.domain ? form.domain+'\\' : ''}}{{form.username}}@{{form.host}}:{{form.port}}</p><slot name="authentication" :form="form"><label>密码<div class="rdp-password"><Input :id="elementId('rdp-password')" v-model="form.password" label="RDP 密码" :type="revealPassword ? 'text' : 'password'" autocomplete="off" maxlength="4096"/><PasswordVisibilityButton :aria-label="revealPassword ? '隐藏密码' : '显示密码'" @click="revealPassword = !revealPassword"><Eye v-if="revealPassword"/><EyeOff v-else/></PasswordVisibilityButton></div></label></slot><p v-if="!state.info" class="rdp-backend-unavailable" role="status">正在检查 RDP 后端…</p><p v-if="state.info && !state.info.available" :id="elementId('rdp-backend-unavailable')" class="rdp-backend-unavailable" role="status">{{state.info.reason || '当前平台的 RDP 后端不可用。'}}</p></div>
          <footer><Button :disabled="creating || (!embedded && !state.tabs.length)" @click="embedded && active?.state!=='connected' ? emit('close') : closeForm()">取消</Button><Button :id="elementId('rdp-connect')" variant="primary" type="submit" :disabled="creating || !state.info?.available">{{creating ? '正在创建…' : '连接'}}</Button></footer>
        </form>
      </section>
      <div v-else-if="setupTarget&&active" class="file-empty-state" role="status">
        <Monitor v-if="active.state==='connecting'" class="rdp-state-icon" aria-hidden="true"/>
        <h2>{{stateNames[active.state]}}</h2><p v-if="active.message">{{active.message}}</p>
        <Button v-if="active.state==='error'||active.state==='closed'" @click="emit('reconnect')">重新连接</Button>
        <Button variant="ghost" @click="emit('close')">取消</Button>
      </div>
      </Teleport>
      <section v-for="tab in state.tabs" v-show="!state.formOpen && state.activeKey === tab.key && !state.locked" :id="`rdp-panel-${tab.key}`" :key="tab.key" class="rdp-session-panel" role="tabpanel" :aria-labelledby="`rdp-tab-${tab.key}`">
        <div class="rdp-session-body">
          <div :ref="element => bindViewport(tab.key, element)" class="rdp-native-viewport" :class="{ 'is-focused': viewportFocus === tab.key }" :data-viewport-key="tab.key" :data-rendering="state.info?.rendering" tabindex="0" aria-label="远程桌面，按 Ctrl+Alt+Shift 返回本地工具" @pointerdown="pointerEvent(tab, $event, 'down')" @pointerup="pointerEvent(tab, $event, 'up')" @pointermove="pointerEvent(tab, $event, 'move')" @wheel="wheelEvent(tab, $event)" @pointercancel="blurViewport(tab)" @contextmenu.prevent @dragover="dragOver(tab, $event)" @drop="dropFiles(tab, $event)" @keydown="keyEvent(tab, $event, true)" @keyup="keyEvent(tab, $event, false)" @focus="focusViewport(tab)" @blur="blurViewport(tab, $event)">
            <canvas v-if="renderingFrames" :ref="element => bindCanvas(tab.key, element)" class="rdp-frame-canvas" :data-canvas-key="tab.key" aria-label="远程桌面帧"/>
            <textarea v-if="renderingFrames" :ref="element => bindInputHost(tab.key, element)" class="rdp-input-host" aria-label="远程桌面输入" tabindex="-1" autocomplete="off" autocapitalize="off" autocorrect="off" :spellcheck="false" @focus="markViewportFocused(tab)" @blur="blurViewport(tab, $event)" @compositionstart="compositionStart(tab)" @compositionend="compositionEnd(tab, $event)" @beforeinput="beforeTextInput(tab, $event)" @input="textInput(tab, $event)"/>
            <div v-if="tab.state !== 'connected'" class="rdp-state-panel">
              <Monitor class="rdp-state-icon" aria-hidden="true"/>
              <h2>{{stateNames[tab.state]}}</h2>
              <p v-if="tab.message">{{tab.message}}</p>
              <code v-if="tab.code && tab.state !== 'connecting'">{{tab.code}}</code>
              <Button v-if="loginOffer === tab.key && manualLogin !== tab.key" @click="manualLogin = tab.key">显示 Windows 登录界面</Button>
              <div v-if="tab.state !== 'connecting'" class="rdp-state-actions"><Button @click="embedded ? emit('reconnect') : openForm()"><RefreshCw/>{{embedded ? '重新连接' : '新建连接'}}</Button><Button @click="closeTab(tab.key)">关闭</Button></div>
            </div>
          </div>
          <Teleport :to="controlsRoot || 'body'" :disabled="!controlsRoot || state.activeKey !== tab.key">
          <div class="rdp-overlays" :class="{ 'is-floating': controlsRoot, 'is-fullscreen': fullscreen }">
            <button v-if="fullscreen && !pinned && !tab.diagnosticsVisible" v-observe-overlay type="button" class="rdp-reveal" aria-label="显示全屏工具栏" @pointerenter="revealToolbar" @pointerleave="hideToolbarSoon" @focus="releaseToTools(tab)" @click="releaseToTools(tab)"></button>
            <template v-if="fullscreen ? toolbarOpen : tab.toolbarVisible">
            <nav v-observe-overlay @pointerenter="fullscreen && revealToolbar()" @pointerleave="fullscreen && hideToolbarSoon()" @focusout="fullscreen && hideToolbarSoon()" @dragover="dragOver(tab, $event)" @drop="dropFiles(tab, $event)" class="rdp-session-toolbar" aria-label="远程桌面工具栏" @pointerdown.capture="leaveViewport">
              <span class="rdp-toolbar-address"><Monitor/>{{tab.host}}:{{tab.port}}</span><span class="rdp-toolbar-space"/><span class="rdp-fit-label"><Maximize/>适应窗口</span>
              <Button variant="ghost" :disabled="!canCommand" @click="command('ctrl-alt-del')"><Keyboard/>Ctrl + Alt + Del</Button><Button variant="ghost" :disabled="!canCommand" @click="command('fullscreen')"><Minimize v-if="fullscreen"/><Maximize v-else/>{{fullscreen ? '退出全屏' : '全屏'}}</Button>
              <Button v-if="state.info?.platform === 'darwin'" variant="ghost" class="rdp-smartcard"
                :aria-pressed="tab.cardStatus === 'on'" :disabled="!canCommand || tab.cardStatus === 'stopping'"
                @click="command(tab.cardStatus === 'on' || tab.cardStatus === 'starting' ? 'smartcard-off' : 'smartcard-on')">
                <CreditCard/>{{ tab.cardStatus === 'on' ? '关闭共享' : tab.cardStatus === 'starting' ? '取消共享' : tab.cardStatus === 'stopping' ? '正在关闭' : '共享智能卡' }}
              </Button>
              <slot name="access-tools" :ready="canCommand"/>
              <Button variant="ghost" :aria-expanded="tab.diagnosticsVisible" @click="toggleDiagnostics"><Activity/>诊断</Button><Button variant="ghost" @click="closeTab(tab.key)"><Power/>断开</Button>
              <Button v-if="fullscreen" class="rdp-pin" variant="ghost" size="icon-sm" :title="pinned ? '取消固定工具栏' : '固定工具栏'" :aria-label="pinned ? '取消固定工具栏' : '固定工具栏'" :aria-pressed="pinned" @click="togglePin"><Pin/></Button>
              <span v-if="tab.clipboardFiles.length && api?.startFileDrag && canUseClipboard(tab)" class="rdp-file-drag" draggable="true" title="拖到本机文件夹后才开始下载" @dragstart="startFileDrag(tab, $event)"><GripVertical/>拖到本机</span>
            </nav>
            <aside v-observe-overlay v-if="tab.diagnosticsVisible" :id="elementId('rdp-diagnostics')" class="rdp-diagnostics" aria-label="RDP 诊断" @pointerdown.capture="leaveViewport"><header><h2>诊断</h2><Button variant="ghost" size="icon-sm" aria-label="关闭诊断" @click="toggleDiagnostics"><X/></Button></header><dl><template v-for="([label, value], index) in diagnosticRows" :key="`${label}-${index}`"><dt>{{label}}</dt><dd>{{value}}</dd></template></dl><div v-if="tab.code" class="rdp-diagnostic-error"><strong>{{tab.code}}</strong><p>{{tab.message}}</p></div></aside>
            </template>
          </div>
          </Teleport>
        </div>
      </section>
      <div v-if="state.locked && !embedded" :id="elementId('rdp-pause-overlay')" class="rdp-pause-overlay" role="dialog" aria-modal="true" aria-labelledby="rdp-pause-title"><LockKeyhole/><h1 :id="elementId('rdp-pause-title')">原型已暂停</h1><Button :id="elementId('rdp-resume')" variant="primary" @click="resume">继续原型</Button></div>
    </main>
    <Tips v-if="!embedded"/>
  </div>
</template>

<style scoped>
.rdp-input-host{position:absolute;left:1px;top:1px;width:1px;height:1px;min-width:0;min-height:0;margin:0;padding:0;border:0;opacity:0;resize:none;overflow:hidden;pointer-events:none}
.rdp-session-body{position:relative}
.rdp-overlays{position:absolute;inset:8px 18px 18px;z-index:1;display:flex;flex-direction:column;align-items:flex-end;gap:8px;pointer-events:none}
.rdp-overlays.is-fullscreen{inset:0 8px 8px}
.rdp-overlays.is-floating{inset:auto;left:var(--rdp-left);top:var(--rdp-top);width:var(--rdp-width);height:var(--rdp-height);padding:8px;box-sizing:border-box}
.rdp-overlays.is-floating.is-fullscreen{padding-top:0}
.rdp-overlays.is-floating>.rdp-reveal{left:0;width:100%}
.rdp-overlays.is-fullscreen .rdp-session-toolbar{position:relative;align-self:center}
.rdp-overlays>*{pointer-events:auto;max-width:100%;overflow:auto;overscroll-behavior:contain;border:1px solid var(--border);border-radius:10px;background:var(--surface);box-shadow:var(--popover-shadow)}
.rdp-overlays .rdp-diagnostics{flex:0 1 auto}
.rdp-session-toolbar .rdp-smartcard[aria-pressed="true"]{background:var(--accent);color:var(--accent-foreground)}
.rdp-session-toolbar{max-height:50%;flex-direction:row;flex-wrap:wrap;height:auto;min-height:42px;padding-block:6px}.rdp-session-toolbar>.button{width:auto}
.rdp-file-drag{cursor:grab;display:inline-flex;align-items:center;gap:6px;min-height:30px;padding:4px 9px;border:1px dashed var(--border);border-radius:6px;font-size:11px;white-space:nowrap}.rdp-file-drag>svg{width:15px;height:15px;flex-shrink:0}
.is-rdp-fullscreen .rdp-session-body{padding:0}
.is-rdp-fullscreen .rdp-native-viewport{border-radius:0}
.is-rdp-fullscreen .rdp-pin[aria-pressed=true]{background:var(--primary-soft);color:var(--primary)}
.rdp-overlays>.rdp-reveal{position:absolute;top:0;left:-8px;width:calc(100% + 16px);max-width:none;height:12px;min-height:0;padding:0;background:transparent;border:0;border-radius:0;box-shadow:none}
</style>
