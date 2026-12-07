<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { CircleAlert, Eye, EyeOff, LockKeyhole, ShieldCheck, X } from '@lucide/vue'
import { isPresentedKeyError, LOCK_MINUTES, type LockMinutes } from '../../../shared/security'
import { securityState, securityReady, securityPreview, startSecurity, refreshSecurity, setupSecurity, unlockSecurity, migrateSecurity } from '../security'
import { applySkin, terminalPreferences } from '../terminalPreferences'
import { platform, windowsTitleBarOverlay } from '../platform'
import { clearTips } from '../tips'
import YubiKeyPrompt from './YubiKeyPrompt.vue'
import DatabaseActions from './DatabaseActions.vue'
import Button from './ui/Button.vue'
import PasswordVisibilityButton from './ui/PasswordVisibilityButton.vue'
import Input from './ui/Input.vue'

const blocked = computed(() => !securityPreview && (!securityReady.value || !securityState.configured || securityState.locked || Boolean(securityState.error)))
const admitted = ref(securityPreview), overlay = ref<HTMLElement>(), password = ref(''), confirmation = ref(''), lockMinutes = ref<LockMinutes>(5), busy = ref(false)
const revealPassword = ref(false), revealConfirmation = ref(false)
const tip = ref(''), editingDatabase=ref(false)
const hardware=computed(()=>securityState.mode==='yubikey')
const failed = computed(() => Boolean(securityState.error) && (!securityReady.value || !securityState.configured))
const setup = computed(() => securityReady.value && !securityState.configured && !failed.value)
let stopSecurity = () => {}, observer: MutationObserver | undefined, previousFocus: HTMLElement | null = null, disposed = false, tipTimer: ReturnType<typeof setTimeout> | undefined
const isolated = new Map<HTMLElement, boolean>()
function clearSecrets() { password.value = ''; confirmation.value = ''; revealPassword.value = false; revealConfirmation.value = false }
function dismissTip() { clearTimeout(tipTimer); tipTimer = undefined; tip.value = '' }
function errorTip(message: string) { if (disposed) return; dismissTip(); tip.value = message; tipTimer = setTimeout(dismissTip, 5000) }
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
  busy.value = true
  try { if (setup.value) await setupSecurity(password.value, lockMinutes.value); else if (securityState.migrationRequired) await migrateSecurity(password.value); else await unlockSecurity(password.value) }
  catch (error) { if (!isPresentedKeyError(error)) errorTip(error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': Error: /, '') : '解锁失败，请重试。') }
  finally { clearSecrets(); busy.value = false; if (blocked.value && !hardware.value) void nextTick(focusFirst) }
}
async function retry() {
  if (busy.value) return
  busy.value = true
  try { await refreshSecurity() } catch (error) { errorTip(error instanceof Error ? error.message : '无法确认安全状态，请重试。') }
  finally { busy.value = false; void nextTick(focusFirst) }
}
watch(() => terminalPreferences.value.theme, applySkin, { immediate: true })
watch([securityReady, failed], () => {
  if (blocked.value && document.activeElement === overlay.value) focusFirst()
}, { flush: 'post' })
watch(blocked, async value => {
  clearSecrets(); dismissTip()
  if (!value) { admitted.value = true; restore(); await nextTick(); if (!disposed && previousFocus?.isConnected) previousFocus.focus({ preventScroll: true }); previousFocus = null; return }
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
  disposed = true; clearSecrets(); dismissTip(); stopSecurity(); restore()
  document.removeEventListener('keydown', keydown, true); document.removeEventListener('focusin', focusIn, true)
  document.removeEventListener('pointerdown', preventOutside, true); document.removeEventListener('click', preventOutside, true)
})
</script>

<template>
  <div class="security-stage">
    <div v-if="admitted" class="security-content" :inert="blocked" :aria-hidden="blocked || undefined" :style="{ visibility: blocked ? 'hidden' : undefined }"><slot /></div>
    <YubiKeyPrompt :blocked="blocked"/>
    <Teleport to="body">
      <section v-if="blocked" ref="overlay" class="security-gate" role="dialog" aria-modal="true" aria-labelledby="security-heading" tabindex="-1" @keydown.stop @keyup.stop @pointerdown.stop @click.stop>
        <div v-if="windowsTitleBarOverlay" class="security-titlebar-drag" aria-hidden="true" />
        <div class="security-card">
          <div class="security-symbol"><ShieldCheck v-if="setup" aria-hidden="true" /><LockKeyhole v-else aria-hidden="true" /></div>
          <template v-if="failed">
            <h1 id="security-heading">工作区已锁定</h1><p class="security-description">{{ securityState.error }}</p>
            <Button variant="primary" :disabled="busy" @click="retry">{{ busy ? '正在重试…' : '重新检查安全状态' }}</Button>
          </template>
          <template v-else-if="!securityReady">
            <h1 id="security-heading" role="status">正在检查安全锁</h1>
          </template>
          <template v-else>
            <h1 id="security-heading">{{ setup ? (editingDatabase?'设置工作区':'设置主密码') : securityState.migrationRequired ? '迁移旧工作区' : '解锁 TermDesk' }}</h1>
            <p v-if="securityState.error" class="security-description">{{ securityState.error }}</p>
            <p v-if="securityState.migrationRequired" class="security-description">请输入原主密码。点击后将使用当前 Windows 账号的系统密钥迁移旧数据。</p>
            <form v-if="!setup || !editingDatabase" class="security-form host-form" :inert="hardware && busy" novalidate @submit.prevent="submit">
              <label v-if="!hardware">{{ setup ? '主密码' : '输入主密码' }}<span class="security-secret-field"><Input v-model="password" label="主密码" :type="revealPassword ? 'text' : 'password'" :autocomplete="setup ? 'new-password' : 'current-password'" minlength="8" maxlength="2048" :disabled="busy" spellcheck="false" /><PasswordVisibilityButton class="security-secret-toggle" :aria-label="revealPassword ? '隐藏主密码' : '显示主密码'" :aria-pressed="revealPassword" :disabled="busy" @click="revealPassword = !revealPassword"><EyeOff v-if="revealPassword" aria-hidden="true"/><Eye v-else aria-hidden="true"/></PasswordVisibilityButton></span></label>
              <template v-if="setup">
                <label>确认主密码<span class="security-secret-field"><Input v-model="confirmation" label="确认主密码" :type="revealConfirmation ? 'text' : 'password'" autocomplete="new-password" minlength="8" maxlength="2048" :disabled="busy" spellcheck="false" /><PasswordVisibilityButton class="security-secret-toggle" :aria-label="revealConfirmation ? '隐藏确认主密码' : '显示确认主密码'" :aria-pressed="revealConfirmation" :disabled="busy" @click="revealConfirmation = !revealConfirmation"><EyeOff v-if="revealConfirmation" aria-hidden="true"/><Eye v-else aria-hidden="true"/></PasswordVisibilityButton></span></label>
                <fieldset><legend>无操作自动锁定</legend><div class="security-time-options"><Button v-for="value in LOCK_MINUTES" :key="value" :class="{ selected: lockMinutes === value }" :aria-pressed="lockMinutes === value" :disabled="busy" @click="lockMinutes = value">{{ value }} 分钟</Button></div></fieldset>
                <p class="security-notice">请妥善保管主密码。忘记后无法找回，请确认能够妥善保存。</p>
              </template>
              <Button variant="primary" type="submit" :disabled="busy && !hardware">{{ busy && !hardware ? '处理中…' : setup ? '设置并进入' : securityState.migrationRequired ? '迁移并解锁' : hardware ? '使用 YubiKey 解锁' : '解锁' }}</Button>
            </form>
            <DatabaseActions v-if="setup" class="setup-database" initial :minutes="lockMinutes" @editing="editingDatabase=$event" @error="errorTip"/>
          </template>
        </div>
        <div v-if="tip" class="security-tip" role="status" aria-live="polite" aria-atomic="true"><CircleAlert aria-hidden="true"/><span>{{tip}}</span><Button variant="ghost" size="icon-sm" aria-label="关闭此提示" @pointerdown.prevent @click="dismissTip"><X aria-hidden="true"/></Button></div>
      </section>
    </Teleport>
  </div>
</template>

<style scoped>
.setup-database{margin-top:16px}
.security-stage,.security-content{height:100%;min-height:0;min-width:0;display:flex;flex:1;flex-direction:column}
.security-gate{position:fixed;inset:0;z-index:2147483646;display:flex;align-items:center;justify-content:center;padding:32px 20px;overflow:auto;background:var(--background);color:var(--foreground);font-family:var(--font-ui);outline:none;pointer-events:auto;-webkit-app-region:no-drag}
.security-gate:focus-visible{outline:none;box-shadow:none}
.security-card{width:min(100%,400px);margin:auto;padding:28px;border:1px solid var(--border);border-radius:16px;background:var(--card);box-shadow:0 16px 48px var(--overlay)}
.security-symbol{display:grid;place-items:center;width:44px;height:44px;border-radius:12px;background:var(--primary-soft);color:var(--primary);margin-bottom:20px}.security-symbol>svg{width:24px;height:24px}
.security-card h1{margin:0;font-size:22px;line-height:30px;letter-spacing:0;font-weight:500}.security-description{margin:10px 0 24px;color:var(--muted-foreground);font-size:12px;line-height:20px;overflow-wrap:anywhere}
.security-form{gap:16px}.security-form fieldset{min-width:0;margin:0;padding:0;border:0}.security-form legend{padding:0;margin-bottom:8px;font-size:12px}.security-time-options{display:flex;gap:6px}.security-time-options>.button{flex:1;min-width:0;padding:0 6px;font-size:12px;height:36px}.security-time-options>.button.selected{background:var(--primary-soft);border-color:var(--primary);color:var(--foreground)}
.security-form>.button{width:100%;margin-top:4px}.security-notice{margin:0;font-size:12px;line-height:20px;color:var(--muted-foreground)}
.security-card h1 + .security-form > .button:only-child{margin-top:20px}
.security-tip{position:fixed;left:50%;bottom:24px;transform:translateX(-50%);z-index:1;display:flex;align-items:flex-start;gap:10px;width:max-content;max-width:calc(100vw - 32px);padding:12px 14px;border:1px solid var(--border);border-radius:9px;background:var(--card);color:var(--foreground);box-shadow:0 8px 30px var(--overlay);font-size:12px;line-height:20px}.security-tip>svg{width:16px;height:16px;flex-shrink:0;margin-top:2px;color:var(--destructive)}.security-tip>span{min-width:0;overflow-wrap:anywhere;max-height:120px;overflow:auto}.security-tip>.button{width:24px;height:24px;min-height:24px;padding:0;flex-shrink:0}.security-tip>.button :deep(svg){width:14px;height:14px}
:global(html.termdesk-security-blocked .tips-stack){visibility:hidden!important;pointer-events:none!important}
@media(max-width:540px){.security-card{padding:24px}.security-gate{padding:20px 16px}.security-card h1{font-size:20px}.security-time-options>.button{min-height:44px;font-size:11px}}
</style>
