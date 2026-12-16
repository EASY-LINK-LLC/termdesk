<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { Eye, EyeOff, LockKeyhole, ShieldCheck } from '@lucide/vue'
import { isPresentedKeyError, LOCK_MINUTES, lockMinutesLabel, type LockMinutes } from '../../../shared/security'
import { securityState, securityReady, securityPreview, startSecurity, refreshSecurity, setupSecurity, unlockSecurity } from '../security'
import { applySkin, terminalPreferences } from '../terminalPreferences'
import { platform, windowsTitleBarOverlay } from '../platform'
import { clearTips, notify } from '../tips'
import { clearLockTip } from '../feedback'
import YubiKeyPrompt from './YubiKeyPrompt.vue'
import DatabaseActions from './DatabaseActions.vue'
import Button from './ui/Button.vue'
import PasswordVisibilityButton from './ui/PasswordVisibilityButton.vue'
import Input from './ui/Input.vue'

const blocked = computed(() => !securityPreview && (!securityReady.value || !securityState.configured || securityState.locked || Boolean(securityState.error)))
const admitted = ref(securityPreview), overlay = ref<HTMLElement>(), password = ref(''), confirmation = ref(''), lockMinutes = ref<LockMinutes>(5), busy = ref(false)
const revealPassword = ref(false), revealConfirmation = ref(false)
const creatingPassword=ref(false)
function choosePassword(value:boolean) {
 clearSecrets();clearLockTip();creatingPassword.value=value
 void nextTick(focusFirst)
}
const hardware=computed(()=>securityState.mode==='yubikey')
const failed = computed(() => Boolean(securityState.error) && (!securityReady.value || !securityState.configured))
const setup = computed(() => securityReady.value && !securityState.configured && !failed.value)
const unlockingWorkspace = computed(() => securityReady.value && securityState.configured)
let stopSecurity = () => {}, observer: MutationObserver | undefined, previousFocus: HTMLElement | null = null, disposed = false
const isolated = new Map<HTMLElement, boolean>()
function clearSecrets() { password.value = ''; confirmation.value = ''; revealPassword.value = false; revealConfirmation.value = false }
function errorTip(message: string) {
  if (disposed || !blocked.value || !overlay.value) return
  notify(message, 'error', overlay.value)
}
function allowed(target: EventTarget | null) { return target instanceof Node && Boolean(overlay.value?.contains(target)) }
function isolate() {
  if (!blocked.value || !overlay.value) return
  for (const element of Array.from(document.body.children)) {
    if (!(element instanceof HTMLElement) || element === overlay.value || ['SCRIPT', 'STYLE', 'LINK'].includes(element.tagName)) continue
    if (!isolated.has(element)) isolated.set(element, element.inert)
    element.inert = true
  }
}
function restore() {
  observer?.disconnect(); observer = undefined
  for (const [element, previous] of isolated) element.inert = previous
  isolated.clear(); document.documentElement.classList.remove('termdesk-security-blocked')
}
function controls() { return Array.from(overlay.value?.querySelectorAll<HTMLElement>('button:not(:disabled),input:not(:disabled),[tabindex="0"]') || []).filter(element => element.tabIndex >= 0 && element.getClientRects().length) }
function focusFirst() { (overlay.value?.querySelector<HTMLElement>('input:not(:disabled)') || controls()[0] || overlay.value)?.focus({ preventScroll: true }) }
function focusIn(event: FocusEvent) { if (blocked.value && !allowed(event.target)) { event.stopImmediatePropagation(); focusFirst() } }
function altGraphInput(event: KeyboardEvent) {
  if (event.metaKey) return false
  const printable = Array.from(event.key).length === 1 && !/[\u0000-\u001f\u007f]/u.test(event.key)
  if (event.getModifierState('AltGraph')) return printable || event.key === 'AltGraph' || event.key === 'Dead' || event.isComposing
  // Some Windows layouts expose AltGr only as Ctrl+Alt. Limit that fallback to text keys.
  return platform === 'win32' && event.ctrlKey && event.altKey && printable
}
function keydown(event: KeyboardEvent) {
  if (!blocked.value) return
  if (!allowed(event.target)) { event.preventDefault(); event.stopImmediatePropagation(); focusFirst(); return }
  if (event.key === 'Tab') {
    const elements = controls(), index = elements.indexOf(document.activeElement as HTMLElement)
    if (!elements.length) { event.preventDefault(); overlay.value?.focus(); return }
    if (event.shiftKey && index <= 0 || !event.shiftKey && (index < 0 || index === elements.length - 1)) {
      event.preventDefault(); elements[event.shiftKey ? elements.length - 1 : 0]?.focus()
    }
    return
  }
  const editing = event.target instanceof HTMLInputElement && (altGraphInput(event) || !event.metaKey && !event.ctrlKey || (event.metaKey || event.ctrlKey) && !event.altKey && ['a', 'c', 'v', 'x', 'z', 'y', 'arrowleft', 'arrowright', 'backspace', 'delete'].includes(event.key.toLowerCase()))
  if (event.key === 'Escape' || (event.metaKey || event.ctrlKey || event.altKey) && !editing) {
    event.preventDefault(); event.stopImmediatePropagation()
  }
}
function preventOutside(event: Event) { if (blocked.value && !allowed(event.target)) { event.preventDefault(); event.stopImmediatePropagation() } }
async function submit() {
  if (busy.value || !securityReady.value || failed.value) return
  if (!hardware.value && (Array.from(password.value).length < 8 || Array.from(password.value).length > 1024)) { errorTip('主密码长度须为 8–1024 个字符。'); return }
  if (setup.value && password.value !== confirmation.value) { errorTip('两次输入的主密码不一致。'); return }
  clearLockTip()
  busy.value = true
  try { if (setup.value) await setupSecurity(password.value, lockMinutes.value); else await unlockSecurity(password.value) }
  catch (error) { if (!isPresentedKeyError(error)) errorTip(error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': Error: /, '') : '解锁失败，请重试。') }
  finally {
    clearSecrets()
    busy.value = false
    await nextTick()
    if (blocked.value && !overlay.value?.querySelector('dialog[open]')) focusFirst()
  }
}
async function retry() {
  if (busy.value) return
  clearLockTip()
  busy.value = true
  try { await refreshSecurity() } catch (error) { errorTip(error instanceof Error ? error.message : '无法确认安全状态，请重试。') }
  finally { busy.value = false; void nextTick(focusFirst) }
}
watch(() => terminalPreferences.value.theme, applySkin, { immediate: true })
watch(() => securityState.error, message => {
  if (message && !busy.value) errorTip(message)
}, { flush: 'post' })
watch([securityReady, failed], () => {
  if (blocked.value && document.activeElement === overlay.value) focusFirst()
}, { flush: 'post' })
// An OS lock can arrive while setup or unlock is already on screen.
watch(()=>securityState.lockEpoch,()=>{
  clearSecrets()
  clearLockTip()
  creatingPassword.value=false
})
watch(blocked, async value => {
  clearSecrets(); clearLockTip()
  if (!value) { creatingPassword.value=false; admitted.value = true; restore(); await nextTick(); if (!disposed && previousFocus?.isConnected) previousFocus.focus({ preventScroll: true }); previousFocus = null; return }
  previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
  clearTips(); document.documentElement.classList.add('termdesk-security-blocked')
  await nextTick()
  if (disposed || !blocked.value) return
  isolate(); observer = new MutationObserver(isolate); observer.observe(document.body, { childList: true }); focusFirst()
}, { immediate: true })
onMounted(() => {
  document.addEventListener('keydown', keydown, true)
  document.addEventListener('focusin', focusIn, true)
  document.addEventListener('pointerdown', preventOutside, true)
  document.addEventListener('click', preventOutside, true)
  stopSecurity = startSecurity()
})
onBeforeUnmount(() => {
  disposed = true; clearSecrets(); clearLockTip(); stopSecurity(); restore()
  document.removeEventListener('keydown', keydown, true); document.removeEventListener('focusin', focusIn, true)
  document.removeEventListener('pointerdown', preventOutside, true); document.removeEventListener('click', preventOutside, true)
})
</script>

<template>
  <div class="security-stage">
    <div v-if="admitted" class="security-content" :inert="blocked" :aria-hidden="blocked || undefined" :style="{ visibility: blocked ? 'hidden' : undefined }"><slot /></div>
    <YubiKeyPrompt :blocked="blocked" @unlock-error="errorTip" />
    <Teleport to="body">
      <section v-if="blocked" ref="overlay" class="security-gate" :class="{ 'workspace-lock': unlockingWorkspace }" role="dialog" aria-modal="true" aria-labelledby="security-heading" tabindex="-1" @keydown.stop @keyup.stop @pointerdown.stop @click.stop>
        <div v-if="windowsTitleBarOverlay" class="security-titlebar-drag" aria-hidden="true" />
        <div class="security-card">
          <div v-if="!unlockingWorkspace" class="security-symbol"><ShieldCheck v-if="setup" aria-hidden="true" /><LockKeyhole v-else aria-hidden="true" /></div>
          <template v-if="failed">
            <h1 id="security-heading">工作区已锁定</h1>
            <p class="security-description">请重新检查安全状态后解锁。</p>
            <Button variant="primary" :disabled="busy" @click="retry">{{ busy ? '正在重试…' : '重新检查安全状态' }}</Button>
          </template>
          <template v-else-if="!securityReady">
            <h1 id="security-heading" role="status">正在检查安全锁</h1>
          </template>
          <template v-else>
            <h1 v-if="setup" id="security-heading">{{ creatingPassword ? '设置主密码' : '设置工作区' }}</h1>
            <div v-else class="lock-heading">
              <span class="security-symbol"><LockKeyhole aria-hidden="true" /></span>
              <div>
                <h1 id="security-heading">TermDesk 已锁屏</h1>
                <p>本地加密工作区</p>
              </div>
            </div>
            <form v-if="!setup || creatingPassword" class="security-form host-form" :inert="hardware && busy" novalidate @submit.prevent="submit">
              <label v-if="!hardware">{{ setup ? '主密码' : '输入主密码' }}<span class="security-secret-field"><Input v-model="password" @input="clearLockTip" label="主密码" :type="revealPassword ? 'text' : 'password'" :autocomplete="setup ? 'new-password' : 'current-password'" minlength="8" maxlength="2048" :disabled="busy" spellcheck="false" /><PasswordVisibilityButton class="security-secret-toggle" :aria-label="revealPassword ? '隐藏主密码' : '显示主密码'" :aria-pressed="revealPassword" :disabled="busy" @click="revealPassword = !revealPassword"><EyeOff v-if="revealPassword" aria-hidden="true"/><Eye v-else aria-hidden="true"/></PasswordVisibilityButton></span></label>
              <template v-if="setup">
                <label>确认主密码<span class="security-secret-field"><Input v-model="confirmation" label="确认主密码" :type="revealConfirmation ? 'text' : 'password'" autocomplete="new-password" minlength="8" maxlength="2048" :disabled="busy" spellcheck="false" /><PasswordVisibilityButton class="security-secret-toggle" :aria-label="revealConfirmation ? '隐藏确认主密码' : '显示确认主密码'" :aria-pressed="revealConfirmation" :disabled="busy" @click="revealConfirmation = !revealConfirmation"><EyeOff v-if="revealConfirmation" aria-hidden="true"/><Eye v-else aria-hidden="true"/></PasswordVisibilityButton></span></label>
                <fieldset><legend>自动锁定时间</legend><div class="security-time-options"><Button v-for="value in LOCK_MINUTES" :key="value" :class="{ selected: lockMinutes === value }" :aria-pressed="lockMinutes === value" :disabled="busy" @click="lockMinutes = value">{{ lockMinutesLabel(value) }}</Button></div></fieldset>
                <p class="security-notice">请妥善保管主密码。忘记后无法找回，请确认能够妥善保存。</p>
              </template>
              <div v-if="hardware && !setup" class="lock-guide">
                <p>请插入已配对的 YubiKey，点击解锁后触摸钥匙。</p>
                <img class="yubikey-unlock-art" src="../assets/yubikey-unlock.svg" alt="" draggable="false" />
              </div>
              <Button variant="primary" type="submit" :disabled="busy && !hardware">{{ busy && !hardware ? '处理中…' : setup ? '设置并进入' : hardware ? '用 YubiKey 解锁' : '解锁' }}</Button>
              <Button v-if="setup" :disabled="busy" @click="choosePassword(false)">返回</Button>
            </form>
            <DatabaseActions v-if="setup && !creatingPassword" class="setup-database security-form" initial :minutes="lockMinutes" @editing="clearLockTip" @error="errorTip">
              <template #default>
                <Button variant="primary" :disabled="!!securityState.otherTask" @click="choosePassword(true)">使用主密码创建</Button>
              </template>
              <template #pair-options="{ disabled }">
                <fieldset><legend>自动锁定时间</legend><div class="security-time-options"><Button v-for="value in LOCK_MINUTES" :key="value" :class="{ selected: lockMinutes === value }" :aria-pressed="lockMinutes === value" :disabled="disabled" @click="lockMinutes = value">{{ lockMinutesLabel(value) }}</Button></div></fieldset>
              </template>
            </DatabaseActions>
          </template>
        </div>

      </section>
    </Teleport>
  </div>
</template>

<style scoped>
.setup-database{margin-top:16px}
.security-stage,.security-content{height:100%;min-height:0;min-width:0;display:flex;flex:1;flex-direction:column}
.security-gate{position:fixed;inset:0;z-index:2147483646;display:flex;align-items:center;justify-content:center;padding:32px 20px;overflow:auto;background:var(--background);color:var(--foreground);font-family:var(--font-ui);outline:none;pointer-events:auto;-webkit-app-region:no-drag}
.security-gate:focus-visible{outline:none;box-shadow:none}
.security-card{width:min(100%,420px);margin:auto;max-height:calc(100dvh - 64px);overflow-y:auto;padding:28px;border:1px solid var(--border);border-radius:16px;background:var(--card);box-shadow:0 16px 48px var(--overlay)}
.security-symbol{display:grid;place-items:center;width:44px;height:44px;border-radius:12px;background:var(--primary-soft);color:var(--primary);margin-bottom:20px}.security-symbol>svg{width:24px;height:24px}
.security-card h1{margin:0;font-size:22px;line-height:30px;letter-spacing:0;font-weight:500}.security-description{margin:10px 0 24px;color:var(--muted-foreground);font-size:12px;line-height:20px;overflow-wrap:anywhere}
.security-form{gap:16px}.security-form fieldset{min-width:0;margin:0;padding:0;border:0}.security-form legend{padding:0;margin-bottom:8px;font-size:12px}.security-time-options{display:flex;gap:6px}.security-time-options>.button{flex:1;min-width:0;padding:0 6px;font-size:12px;height:36px}.security-time-options>.button.selected{background:var(--primary-soft);border-color:var(--primary);color:var(--foreground)}
.security-form>.button{width:100%;margin-top:4px}.security-notice{margin:0;font-size:12px;line-height:20px;color:var(--muted-foreground)}
.workspace-lock {
  background: radial-gradient(ellipse 420px 300px at center,
    color-mix(in srgb, var(--primary) 8%, var(--background)), var(--background));
}
.workspace-lock::before {
  content: "";
  position: absolute;
  inset: 0;
  pointer-events: none;
  --grid-line: color-mix(in srgb, var(--primary) 9%, transparent);
  background:
    linear-gradient(to right, var(--grid-line) 1px, transparent 1px),
    linear-gradient(to bottom, var(--grid-line) 1px, transparent 1px);
  background-size: 32px 32px;
  mask-image: radial-gradient(ellipse at center, #000 32%, transparent 76%);
}
.workspace-lock .security-card {
  position: relative;
  width: min(100%, 380px);
  padding: 24px;
  border-radius: 14px;
  box-shadow: 0 6px 24px color-mix(in srgb, var(--overlay) 35%, transparent);
}
.lock-heading { display: flex; align-items: center; gap: 10px; margin-bottom: 16px; }
.lock-heading .security-symbol { width: 34px; height: 34px; border-radius: 8px; margin: 0; }
.lock-heading .security-symbol svg { width: 18px; height: 18px; }
.workspace-lock .lock-heading h1 { font-size: 18px; font-weight: 700; line-height: 1.3; }
.lock-heading p, .lock-guide p {
  margin: 0;
  font-size: 12px;
  line-height: 18px;
  color: color-mix(in srgb, var(--muted-foreground) 78%, var(--foreground));
}
.lock-heading p { margin-top: 2px; }
.workspace-lock .security-form { gap: 8px; }
.workspace-lock .security-form > .button { height: 40px; border-radius: 10px; font-size: 13px; }
.lock-guide { display: grid; gap: 4px; min-height: 85px; }
.yubikey-unlock-art { display: block; width: min(100%, 330px); height: auto; margin-inline: auto; }
:global(html.termdesk-security-blocked .tips-stack){visibility:hidden!important;pointer-events:none!important}
@media(max-width:540px){.security-card{padding:24px}.security-gate{padding:20px 16px}.security-card h1{font-size:20px}.security-time-options>.button{min-height:44px;font-size:11px}}
</style>
