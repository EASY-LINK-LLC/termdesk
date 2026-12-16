import { reactive, ref } from 'vue'
import { LOCK_MINUTES, type LockMinutes, type SecurityApi, type SecurityState, type SecurityTask } from '../../shared/security'

export const securityPreview = !window.termdesk
export const securityState = reactive<SecurityState>({ configured: false, locked: true, lockMinutes: 5 })
export const securityReady = ref(false)
const unavailable = '请重启 TermDesk 调试模式以启用主密码锁。安全状态确认前不能打开工作区。'
let clients = 0, lifecycle = 0, revision = 0, lastActivity = 0, listening = false
let stopListening = () => {}

function bridge(): SecurityApi {
  const api = (window.termdesk as (typeof window.termdesk & { security?: SecurityApi }) | undefined)?.security
  if (!api || ['status', 'setup', 'unlock', 'lock', 'setLockMinutes', 'changePassword', 'activity', 'onChange'].some(key => typeof api[key as keyof SecurityApi] !== 'function')) throw new Error(unavailable)
  return api
}
function errorMessage(error: unknown) {
  return error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': Error: /, '') : '无法确认安全状态，请重试。'
}
function minutes(value: number): LockMinutes {
  if (!(LOCK_MINUTES as readonly number[]).includes(value)) throw new Error('自动锁定时间仅支持 1、5、10 或 30 分钟，也可选择「从不」。')
  return value as LockMinutes
}
function password(value: string) {
  if (typeof value !== 'string' || Array.from(value).length < 8 || Array.from(value).length > 1024) throw new Error('主密码长度须为 8–1024 个字符。')
}
function applyState(value: SecurityState) {
  if (!value || typeof value.configured !== 'boolean' || typeof value.locked !== 'boolean' || !(LOCK_MINUTES as readonly number[]).includes(value.lockMinutes) || value.error !== undefined && typeof value.error !== 'string') throw new Error('安全状态无效，请重试。')
  revision++
  if(value.lockEpoch!==undefined)securityState.lockEpoch=value.lockEpoch
  Object.assign(securityState, { configured: value.configured, locked: value.locked || !value.configured || Boolean(value.error), lockMinutes: value.lockMinutes, mode:value.mode, primaryVacant:value.primaryVacant, pairedKeys:value.pairedKeys, otherTask:value.otherTask, error: value.error })
  securityReady.value = true
}
function failClosed(error: unknown) {
  revision++
  securityState.pairedKeys = undefined; securityState.locked = true
  securityState.error = errorMessage(error)
  securityReady.value = false
}
export async function refreshSecurity() {
  if (securityPreview) {
    Object.assign(securityState, { configured: false, locked: false, lockMinutes: 5, error: undefined })
    securityReady.value = true
    return
  }
  const currentLifecycle = lifecycle
  let currentRevision = revision
  try {
    if (clients > 0) listen()
    currentRevision = revision
    const value = await bridge().status()
    if (currentLifecycle === lifecycle && currentRevision === revision) applyState(value)
  } catch (error) {
    if (currentLifecycle === lifecycle && currentRevision === revision) failClosed(error)
    throw new Error(errorMessage(error))
  }
}
async function mutate(action: (api: SecurityApi) => Promise<SecurityState>) {
  if (securityPreview) throw new Error('浏览器预览不启用真实安全锁，请在桌面版设置主密码。')
  const currentLifecycle = lifecycle, currentRevision = revision
  const value = await action(bridge())
  if (currentLifecycle === lifecycle && currentRevision === revision) applyState(value)
}
export async function setupSecurity(value: string, lockMinutes: number = 5) {
  password(value)
  await mutate(api => api.setup(value, minutes(lockMinutes)))
}
export async function unlockSecurity(value: string) {
  if(securityState.mode!=='yubikey')password(value)
  await mutate(api => api.unlock(value))
}
export async function lockSecurity() {
  if (!securityPreview) { securityState.pairedKeys = undefined; securityState.locked = true; revision++ }
  await mutate(api => api.lock())
}
export async function setSecurityMinutes(value: number) {
  const lockMinutes = minutes(value)
  await mutate(api => api.setLockMinutes(lockMinutes))
}
export async function changeSecurityPassword(current: string, next: string, token:string) {
  if(securityState.mode!=='yubikey')password(current); password(next)
  await mutate(api => api.changePassword(current, next,token))
}
function trustedActivity(event: Event) {
  if (!event.isTrusted || document.visibilityState !== 'visible' || !securityReady.value || !securityState.configured || securityState.locked || securityState.error) return
  const now = Date.now()
  if (now - lastActivity < 1000) return
  lastActivity = now
  try { bridge().activity() } catch { /* The main process still owns the inactivity deadline. */ }
}
function listen() {
  if (listening) return
  const currentLifecycle = lifecycle
  const unsubscribe = bridge().onChange(value => {
    if (currentLifecycle !== lifecycle) return
    try { applyState(value) } catch (error) { failClosed(error) }
  })
  if (typeof unsubscribe !== 'function') throw new Error('安全状态监听不可用，请重启 TermDesk。')
  stopListening = unsubscribe; listening = true
  document.addEventListener('pointerdown', trustedActivity, true)
  document.addEventListener('pointermove', trustedActivity, true)
  document.addEventListener('keydown', trustedActivity, true)
  document.addEventListener('wheel', trustedActivity, { capture: true, passive: true })
}
function stopAll() {
  lifecycle++
  try { stopListening() } catch { /* Always finish local cleanup. */ }
  stopListening = () => {}; listening = false
  document.removeEventListener('pointerdown', trustedActivity, true)
  document.removeEventListener('pointermove', trustedActivity, true)
  document.removeEventListener('keydown', trustedActivity, true)
  document.removeEventListener('wheel', trustedActivity, true)
  clients = 0
  if (!securityPreview) { securityReady.value = false; securityState.pairedKeys = undefined; securityState.locked = true }
}
export function startSecurity(): () => void {
  clients++
  if (clients === 1) {
    lifecycle++; lastActivity = 0
    if (securityPreview) void refreshSecurity()
    else {
      securityReady.value = false
      void refreshSecurity().catch(() => {})
    }
  }
  let stopped = false
  return () => {
    if (stopped) return
    stopped = true
    if (--clients <= 0) stopAll()
  }
}
if (import.meta.hot) import.meta.hot.dispose(stopAll)

/** Keep each dialog's cancellation scoped even if an earlier IPC response arrives late. */
export function useSecurityTask(){
  let token=''
  return {
    get token(){return token},
    async begin(kind:SecurityTask){
      if(token)return false
      const id=crypto.randomUUID()
      token=id
      try{await bridge().beginTask(kind,id);return token===id}
      catch(error){if(token!==id)return false;token='';throw error}
    },
    end(){
      if(!token)return
      const id=token;token=''
      void bridge().endTask(id).catch(()=>{})
    }
  }
}
