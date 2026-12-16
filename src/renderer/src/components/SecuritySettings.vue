<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { Eye, EyeOff, LockKeyhole } from '@lucide/vue'
import { isExpiredApproval, isPresentedKeyError, LOCK_MINUTES, lockMinutesLabel } from '../../../shared/security'
import { securityState, securityReady, securityPreview, useSecurityTask, setSecurityMinutes, changeSecurityPassword } from '../security'
import { notify } from '../tips'
import DatabaseActions from './DatabaseActions.vue'
import YubiKeyManagement from './YubiKeyManagement.vue'
import Button from './ui/Button.vue'
import PasswordVisibilityButton from './ui/PasswordVisibilityButton.vue'
import Input from './ui/Input.vue'
import Select from './ui/Select.vue'
import Dialog from './ui/Dialog.vue'

const busy = ref(false), editing = ref(false), current = ref(''), next = ref(''), confirmation = ref('')
const showCurrent = ref(false), showNext = ref(false), showConfirmation = ref(false)
const disabled = computed(() => securityPreview || !securityReady.value || !securityState.configured || securityState.locked || Boolean(securityState.error))
const showBusy = computed(() => busy.value && editing.value)
const options = LOCK_MINUTES.map(value => ({ value: String(value), label: lockMinutesLabel(value) }))
let disposed = false
function clearSecrets() { current.value = ''; next.value = ''; confirmation.value = ''; showCurrent.value = false; showNext.value = false; showConfirmation.value = false }
function errorTip(error: unknown) { if (!disposed && !isPresentedKeyError(error)) notify(error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': Error: /, '') : '安全设置操作失败，请重试。', 'error') }
async function changeMinutes(value: string) {
  if (busy.value || disabled.value) return
  busy.value = true
  try { await setSecurityMinutes(Number(value)); if (!disposed && !disabled.value) notify('自动锁定时间已更新') }
  catch (error) { errorTip(error) }
  finally { if (!disposed) busy.value = false }
}
const reservation=useSecurityTask()
async function edit() {
  if(busy.value||disabled.value)return
  busy.value=true
  try {
    if(!await reservation.begin('password'))return
    if(securityState.mode==='yubikey')await window.termdesk!.security!.verifyPasswordSwitch(reservation.token)
    if(!reservation.token || disposed || disabled.value)return
    clearSecrets()
    editing.value=true
  } catch(error) {
    reservation.end()
    errorTip(error)
  } finally {busy.value=false}
}
async function changePassword() {
  if (busy.value || disabled.value || !editing.value) return
  if ((securityState.mode!=='yubikey' && (Array.from(current.value).length < 8 || Array.from(current.value).length > 1024)) || Array.from(next.value).length < 8 || Array.from(next.value).length > 1024) { notify('主密码长度须为 8–1024 个字符。', 'error'); return }
  if (next.value !== confirmation.value) { notify('两次输入的新主密码不一致。', 'error'); return }
  busy.value = true
  try { await changeSecurityPassword(current.value, next.value,reservation.token); if (!disposed) { editing.value = false; if (!disabled.value) notify('主密码已修改') } }
  catch (error) { if(isExpiredApproval(error))editing.value=false; errorTip(error) }
  finally { clearSecrets(); if (!disposed) busy.value = false }
}
watch([disabled, () => securityState.lockEpoch], ([value, epoch], [, previous]) => {
  if (value || epoch !== previous) { reservation.end();editing.value = false; clearSecrets() }
})
watch(editing, value => { if (!value) {reservation.end();clearSecrets()} })
onBeforeUnmount(() => { disposed = true; reservation.end();clearSecrets() })
</script>

<template>
  <template v-if="securityPreview"><div class="setting-card"><div><h2>主密码与自动锁定</h2><p>浏览器仅供界面预览，不启用真实安全锁。请在桌面版设置主密码。</p></div><LockKeyhole class="security-setting-icon" aria-hidden="true" /></div></template>
  <template v-else>
    <div class="setting-card security-settings">
      <div class="security-summary"><h2>工作区数据库</h2><p>{{securityState.mode==='yubikey'?'当前使用 YubiKey · PIV 84':'当前使用主密码'}}</p></div>
      <DatabaseActions class="security-controls">
        <div class="security-time-control"><Select :model-value="String(securityState.lockMinutes)" :options="options" label="自动锁定时间" class="security-minutes" :disabled="disabled || showBusy || !!securityState.otherTask" @update:model-value="changeMinutes" /></div>
        <Button :disabled="disabled || showBusy || !!securityState.otherTask" @click="edit">{{securityState.mode==='yubikey'?'切换到主密码':'修改主密码'}}</Button>
      </DatabaseActions>
    </div>
    <YubiKeyManagement v-if="securityState.mode==='yubikey' && securityState.pairedKeys?.length"/>
    <Dialog :open="editing" @update:open="!busy && (editing = $event)" :title="securityState.mode==='yubikey'?'切换到主密码':'修改主密码'"  :busy="showBusy" :description="securityState.mode==='yubikey'?undefined:'请妥善保管新主密码，忘记后无法找回。'">
      <form id="security-password-form" class="host-form" @submit.prevent="changePassword">
        <label v-if="securityState.mode!=='yubikey'">当前主密码
          <span class="security-secret-field">
            <Input v-model="current" label="当前主密码" :type="showCurrent ? 'text' : 'password'" autocomplete="current-password" minlength="8" maxlength="2048" :disabled="showBusy" spellcheck="false" />
            <PasswordVisibilityButton class="security-secret-toggle" :aria-label="showCurrent ? '隐藏当前主密码' : '显示当前主密码'" :aria-pressed="showCurrent" :disabled="showBusy" @click="showCurrent = !showCurrent">
              <EyeOff v-if="showCurrent" aria-hidden="true"/><Eye v-else aria-hidden="true"/>
            </PasswordVisibilityButton>
          </span>
        </label>
        <label>新主密码
          <span class="security-secret-field">
            <Input v-model="next" label="新主密码" :type="showNext ? 'text' : 'password'" autocomplete="new-password" minlength="8" maxlength="2048" :disabled="showBusy" spellcheck="false" />
            <PasswordVisibilityButton class="security-secret-toggle" :aria-label="showNext ? '隐藏新主密码' : '显示新主密码'" :aria-pressed="showNext" :disabled="showBusy" @click="showNext = !showNext">
              <EyeOff v-if="showNext" aria-hidden="true"/><Eye v-else aria-hidden="true"/>
            </PasswordVisibilityButton>
          </span>
        </label>
        <label>确认新主密码
          <span class="security-secret-field">
            <Input v-model="confirmation" label="确认新主密码" :type="showConfirmation ? 'text' : 'password'" autocomplete="new-password" minlength="8" maxlength="2048" :disabled="showBusy" spellcheck="false" />
            <PasswordVisibilityButton class="security-secret-toggle" :aria-label="showConfirmation ? '隐藏确认新主密码' : '显示确认新主密码'" :aria-pressed="showConfirmation" :disabled="showBusy" @click="showConfirmation = !showConfirmation">
              <EyeOff v-if="showConfirmation" aria-hidden="true"/><Eye v-else aria-hidden="true"/>
            </PasswordVisibilityButton>
          </span>
        </label>
      </form>
      <template #footer><Button :disabled="showBusy" @click="!busy && (editing = false)">取消</Button><Button variant="primary" type="submit" form="security-password-form" :disabled="showBusy || disabled">{{ showBusy ? '处理中…' : '保存新主密码' }}</Button></template>
    </Dialog>
  </template>
</template>

<style scoped>
.setting-card.security-settings{padding:16px 20px;gap:16px;flex-wrap:wrap}
.security-summary{min-width:0;flex:1 0 auto}.security-summary p{line-height:1.5}
.security-controls{max-width:100%;min-width:0}
.security-controls > :deep(.db-buttons){flex-wrap:nowrap;overflow-x:auto;white-space:nowrap;scrollbar-width:thin;padding-block:2px}
.security-controls > :deep(.db-buttons > *){flex:none}
.security-time-control{display:flex;align-items:center}
.security-time-control :deep(.security-minutes){width:108px;flex:none}.security-setting-icon{width:22px;height:22px;flex-shrink:0;color:var(--muted-foreground)}
@media(max-width:700px){.setting-card.security-settings{padding:16px}}
</style>
