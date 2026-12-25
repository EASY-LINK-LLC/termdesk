<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { Fingerprint, KeyRound, X } from '@lucide/vue'
import { keyRoles, type PivChoice, type YubiKeyPromptEvent, type YubiKeyRole } from '../../../shared/security'
import Button from './ui/Button.vue'
import Input from './ui/Input.vue'
import type { FidoDevice, FidoAction } from '../../../shared/fido'
import FidoCredentialForm from './FidoCredentialForm.vue'
import { securityState } from '../security'
import { notify } from '../tips'

const emit = defineEmits<{ unlockError: [message: string] }>()
const props = defineProps<{ blocked: boolean }>()
const instructions: Record<YubiKeyRole,string> = {
  primary: '请插入要登记的主钥匙。',
  backup: '请插入要登记的备用钥匙，主钥匙可保持连接。',
  fido: '请插入 YubiKey，需要 PIN 时会提示输入。',
  original: '请插入任意一把已配对钥匙，验证后才能登记新钥匙。',
  removal: '请插入任意一把已配对的 YubiKey。',
  'new-primary': '请插入新的主钥匙，原钥匙可保持连接。',
  'new-backup': '请插入新的备用钥匙，原钥匙可保持连接。',
  paired: '请插入一把已与当前工作区配对的 YubiKey。',
  'backup-file': '请插入一把与此备份配对的 YubiKey。',
}
const state = ref<{
  id: string; stage: 'insert' | 'choose' | 'connecting' | 'reading' | 'login-pin' | 'touch' | 'failed' | 'rdp-public'
  action?:FidoAction
  devices?:FidoDevice[]
  login?:string
  loginTarget?:string
  keyName?:string
  serials?:number[]
  role:YubiKeyRole|'piv'; message:string; removalSerial?:number; elevationTarget?:string; choices?:PivChoice[]; selected?:number
}>()
const titles = {'login-pin':'输入 FIDO2 PIN',insert:'等待插入 YubiKey',choose:'选择 YubiKey',connecting:'正在连接 YubiKey',reading:'正在读取 YubiKey',touch:'等待 YubiKey 确认',failed:'YubiKey 操作失败','rdp-public':'等待客户端发送 SSH 公钥'}
const title = computed(() => {
  const current=state.value
  if(current?.role==='piv'&&current.stage==='touch')return '请触摸 YubiKey'
  if(current?.stage==='choose'&&current.login)return current.elevationTarget?'授权本次提权':'授权 SSH 登录'
  if(current?.stage==='choose'&&current.role==='fido')return current.action==='create'?'新增 FIDO2 SSH 密钥':'读取 YubiKey 凭据'
  return titles[current?.stage??'insert']
})
const alternatives = computed(() => {
  const choices = state.value?.choices ?? []
  return choices.length > 1 ? choices.filter(key => key.serial !== state.value?.selected) : []
})
function choiceLabel(key: PivChoice) {
  if (!key.role) return '序列号 ' + key.serial
  const number = alternatives.value.length > 1 && key.backupNumber ? ' ' + key.backupNumber : ''
  return '改用' + keyRoles[key.role] + number + ' · ' + key.serial
}
const container = shallowRef<HTMLElement>()
const dialog = ref<HTMLDialogElement>()
const cancelling = ref(false)
const loginPin=ref('')
const submitting=ref(false)
let unsubscribe: (() => void) | undefined

function clear() {
  loginPin.value=''
  submitting.value=false
  dialog.value?.close()
  state.value = undefined
  cancelling.value = false
}
async function receive(event: YubiKeyPromptEvent) {
  if (event.stage === 'cooldown') {
    const host = document.querySelector<HTMLElement>('.security-gate') ?? undefined
    notify('YubiKey 正在准备', 'info', host, event.until)
    return
  }
  if (event.stage === 'insert' || event.stage === 'piv-touch') {
    if (event.stage === 'piv-touch' && (props.blocked || securityState.locked)) return
    clear()
    // Keep the top layer inside the active focus trap, including the lock screen.
    container.value = document.querySelector<HTMLElement>('.security-gate')
      ?? Array.from(document.querySelectorAll<HTMLElement>('.dialog-content[data-state="open"]')).at(-1)
      ?? document.body
    if (event.stage === 'piv-touch') {
      const action = { csr:'签署证书申请', renew:'续期自签证书', selfsign:'生成自签证书' }[event.operation]
      state.value = { id:event.id, role:'piv', stage:'touch', message:`槽位 ${event.slot} · ${action}\n指示灯闪烁时，请触摸钥匙上的金属触点。` }
    } else {
      state.value = { id: event.id, role:event.role, stage: 'insert', loginTarget:event.loginTarget, keyName:event.keyName, message: instructions[event.role], removalSerial:event.removalSerial, elevationTarget:event.elevationTarget }
    }
    await nextTick()
    const prompt = dialog.value
    if (state.value?.id === event.id && prompt && !prompt.open) {
      prompt.showModal()
      prompt.focus({ preventScroll: true })
    }
    return
  }
  if (!state.value || state.value.id !== event.id) return
  if (cancelling.value && event.stage !== 'closed') return
  if (event.stage === 'closed') clear()
  else if (event.stage === 'failed') {
    if (props.blocked && state.value.role === 'paired') {
      clear()
      emit('unlockError', event.message)
      return
    }
    cancelling.value = false
    state.value = { id: event.id, role:state.value.role, stage: 'failed', message: event.message }
  } else if (event.stage === 'login-pin') {
    if(!state.value.loginTarget)return
    state.value.stage='login-pin'
    state.value.message=''
    loginPin.value=''
    submitting.value=false
    await nextTick()
    dialog.value?.querySelector<HTMLInputElement>('.login-pin input')?.focus()
  } else if (event.stage === 'fido-devices') {
    if(state.value.role!=='fido'||!['insert','connecting','choose','touch'].includes(state.value.stage))return
    state.value.stage='choose'
    state.value.action=event.action
    state.value.login=event.login
    state.value.serials=event.serials
    state.value.devices=event.devices
    state.value.message=event.login&&!state.value.elevationTarget?'正在授权 '+event.login:''
  } else if (event.stage === 'fido') {
    if(state.value.role!=='fido'||state.value.stage==='failed')return
    // Device lists and discovery progress arrive on separate pipes.
    if(state.value.serials&&event.phase!=='reading')return
    state.value.stage=event.phase==='waiting'?'insert':event.phase
    if(event.phase==='rdp-public'){
      state.value.message='请保持 Mac 上的当前远程桌面标签在前台，并在两分钟内确认授权、输入 PIN。若未弹窗，请取消后重新点击「读取钥匙」。'
      return
    }
    state.value.message=event.phase==='waiting'?instructions.fido:event.phase==='connecting'
      ?'已检测到 YubiKey，正在连接 FIDO2 接口。':'正在读取 FIDO2 凭据，请保持钥匙连接。'
  } else if (event.stage === 'devices') {
    const current=state.value
    if(current.role==='piv')return
    current.choices=event.choices
    current.selected=event.selected
    if (!event.choices.length) {
      const enrolling=['backup','new-primary','new-backup'].includes(current.role)
      current.stage='insert'
      current.message = enrolling?'已登记的钥匙不能重复添加。请插入一把新钥匙。':'当前没有匹配的钥匙。'+instructions[current.role]
    } else if (!event.selected) {
      current.stage='choose'
      const primary=current.role==='primary'||current.role==='new-primary'
      current.message='请选择要登记为'+(primary?'主钥匙':'备用钥匙')+'的设备。'
      await nextTick()
      dialog.value?.querySelector<HTMLButtonElement>('.device-choice')?.focus()
    } else {
      current.stage='connecting'
      current.message='正在核对所选钥匙的身份。'
    }
  } else {
    state.value.stage = 'touch'
    state.value.message = state.value.selected ? '请触摸序列号为 '+state.value.selected+' 的 YubiKey。' : '已识别 YubiKey，请触摸钥匙上的金属触点。'
  }
}
async function submitLoginPin(){
  const current=state.value
  if(current?.stage!=='login-pin'||cancelling.value||submitting.value||!loginPin.value)return
  if(new TextEncoder().encode(loginPin.value).length>63){
    notify('PIN 不能超过 63 字节','error',dialog.value)
    return
  }
  submitting.value=true
  const pin=loginPin.value
  loginPin.value=''
  try{
    await window.termdesk!.security!.submitLoginPin(current.id,pin)
    if(state.value===current&&current.stage==='login-pin'){
      current.stage='connecting'
      current.message='正在验证 YubiKey'
    }
  }catch{
    if(state.value===current&&!cancelling.value)notify('无法提交 PIN，请重试','error',dialog.value)
  }finally{if(state.value===current)submitting.value=false}
}
async function selectDevice(serial:number) {
  const current=state.value
  if(!current || cancelling.value || current.selected===serial)return
  try {await window.termdesk!.security!.selectDevice(current.id,serial)}
  catch {if(state.value===current)current.message='选择已失效，请关闭后重试。'}
}
async function dismiss() {
  const active = state.value
  if (!active || cancelling.value) return
  if (active.stage === 'failed') { clear(); return }
  loginPin.value=''
  cancelling.value = true
  try { await window.termdesk!.security!.cancelOperation(active.id) }
  catch {
    if (state.value?.id === active.id) {
      cancelling.value = false
      state.value.message = '取消失败，请重试。'
    }
  }
}
function keydown(event: KeyboardEvent) {
  if (!dialog.value?.open) return
  if (event.shiftKey && (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'l') return
  event.stopImmediatePropagation()
  if (event.key === 'Enter' && event.repeat && state.value?.role === 'fido') event.preventDefault()
  if (event.key === 'Escape') { event.preventDefault(); void dismiss() }
  if (event.key === 'Tab') {
    event.preventDefault()
    document.documentElement.dataset.inputMethod = 'keyboard'
    const controls=Array.from(dialog.value.querySelectorAll<HTMLElement>('button:enabled:not([tabindex="-1"]),input:enabled'))
    const index=controls.indexOf(document.activeElement as HTMLElement)
    controls[index<0?0:(index+(event.shiftKey?-1:1)+controls.length)%controls.length]?.focus()
  }
}

watch(() => securityState.lockEpoch, clear, { flush: 'sync' })
watch(() => props.blocked, clear, { flush: 'sync' })
onMounted(() => {
  unsubscribe = window.termdesk?.security?.onYubiKeyPrompt(receive)
  window.addEventListener('keydown', keydown, true)
})
onBeforeUnmount(() => {
  unsubscribe?.()
  window.removeEventListener('keydown', keydown, true)
  clear()
})
</script>

<template>
  <Teleport v-if="state && container" :to="container">
    <dialog ref="dialog" class="key-prompt" :class="{'fido-prompt':state.role==='fido'}" autofocus aria-labelledby="key-prompt-title" :aria-describedby="state.message?'key-prompt-message':undefined" @cancel.prevent="dismiss">
      <h2 id="key-prompt-title"><span v-if="state.role==='fido'" class="fido-mark"><Fingerprint aria-hidden="true"/></span>{{ title }}</h2>
      <Button class="key-close" variant="ghost" size="icon" aria-label="关闭 YubiKey 弹层" :disabled="cancelling" @click="dismiss"><X aria-hidden="true"/></Button>
      <div v-if="alternatives.length>1" class="device-choices" role="group" aria-label="选择 YubiKey">
        <Button v-for="item in alternatives" :key="item.serial" class="device-choice" :disabled="cancelling" @click="selectDevice(item.serial)">
          <KeyRound aria-hidden="true"/>{{ choiceLabel(item) }}
        </Button>
      </div>
      <div v-else-if="state.role!=='fido'" class="device" :class="{short: alternatives.length}" aria-hidden="true">
        <span class="reticle"></span>
        <div class="key"><span class="plug"></span><span class="casing"><span class="hole"></span><span class="contact"><Fingerprint/></span></span></div>
      </div>
      <p v-if="state.role==='original'">验证已配对钥匙</p>
      <p v-if="state.role==='new-primary' || state.role==='new-backup'">读取新钥匙</p>
      <p v-if="state.removalSerial">将移除序列号为 {{ state.removalSerial }} 的钥匙</p>
      <p v-if="state.loginTarget">{{ state.keyName }} · {{ state.loginTarget }}</p>
      <form v-if="state.stage==='login-pin'&&!cancelling" class="login-pin" @submit.prevent="submitLoginPin">
        <Input v-model="loginPin" label="FIDO2 PIN" placeholder="FIDO2 PIN" type="password" autocomplete="off" maxlength="63" :disabled="submitting"/>
        <Button type="submit" variant="primary" :disabled="submitting||!loginPin">确认</Button>
      </form>
      <p v-if="state.elevationTarget">提权验证 · {{ state.elevationTarget }}</p>
      <p v-if="cancelling || state.message" id="key-prompt-message" :class="{failed: state.stage === 'failed', 'piv-message': state.role==='piv'}" role="status">{{ cancelling ? '正在取消…' : state.message }}</p>
      <FidoCredentialForm v-if="state.stage==='choose' && state.action && state.serials && !cancelling" :key="state.id" :prompt-id="state.id" :action="state.action" :login="Boolean(state.login)" :serials="state.serials" :devices="state.devices" @cancel="dismiss"/>
      <Button v-if="alternatives.length===1" :key="alternatives[0].serial" class="device-choice alternate" size="sm" :disabled="cancelling" @click="selectDevice(alternatives[0].serial)">
        {{ choiceLabel(alternatives[0]) }}
      </Button>
    </dialog>
  </Teleport>
</template>

<style scoped>
.key-prompt {
  position:fixed; inset:0; margin:auto; width:min(420px,calc(100vw - 32px)); max-height:calc(100dvh - 32px);
  box-sizing:border-box; padding:24px; border:1px solid var(--border); border-radius:12px; background:var(--card);
  color:var(--foreground); font-family:var(--font-ui); text-align:center; box-shadow:0 18px 56px var(--overlay);
  pointer-events:auto; -webkit-app-region:no-drag;
}
.login-pin { display:grid;grid-template-columns:minmax(0,1fr) auto;gap:10px;margin-top:16px;align-items:center; }
.key-prompt::backdrop { background:var(--overlay); }
.key-prompt:focus { outline:none; }
.key-prompt h2 { margin:0; padding:0 28px; font-size:21px; line-height:29px; }
.key-prompt .key-close { position:absolute; right:12px; top:12px; }
.key-prompt p { margin:12px 0 0; font-size:14px; line-height:1.6; color:var(--muted-foreground); overflow-wrap:anywhere; }
.key-prompt p.failed { color:var(--destructive); }
.key-prompt p.piv-message { white-space:pre-line; color:var(--foreground); }
.key-prompt.fido-prompt { width:min(440px,calc(100vw - 32px)); border-radius:16px; text-align:left; padding:clamp(16px,4vw,24px); overflow:auto; }
.fido-prompt h2 { display:flex; align-items:center; gap:12px; font-size:18px; line-height:1.4; padding:0 32px 0 0; }
.fido-mark { display:grid; place-items:center; width:36px; height:36px; flex:none; border-radius:11px; color:var(--primary); background:var(--primary-soft); }
.fido-mark svg { width:23px; height:23px; }
.fido-prompt .key-close { top:calc(clamp(16px,4vw,24px) + 4px); right:clamp(16px,4vw,24px); width:28px; height:28px; }
.fido-prompt p { margin-top:20px; font-size:13px; }
.device-choices {
  display:flex; flex-direction:column; justify-content:safe center;
  overflow-y:auto; height:160px; margin-top:12px; padding:4px; gap:8px;
}
.device-choice { flex-shrink:0; font-variant-numeric:tabular-nums; }
.device.short { height:116px; }
.device.short .key { transform:rotate(-26deg) scale(.84); }
.key-prompt .alternate {
  height:32px; min-height:32px; margin-top:12px; padding:0 10px; font-size:12px;
  border-color:color-mix(in srgb,var(--primary) 36%,transparent);
  color:var(--primary); background:var(--primary-soft);
}
.key-prompt .alternate:hover { border-color:var(--primary); }
.device {
  position: relative;
  display: grid;
  place-items: center;
  height: 160px;
  margin-top: 12px;
  border-radius: 8px;
  overflow: hidden;
  background: radial-gradient(ellipse, var(--muted), transparent 72%);
}
.device::before,
.device::after {
  content: "";
  position: absolute;
  background: var(--border);
}
.device::before { width: 78%; height: 1px; }
.device::after { width: 1px; height: 90%; }
.reticle {
  position: absolute;
  width: 127px;
  aspect-ratio: 1;
  border: 1px dashed var(--muted-foreground);
  border-radius: 50%;
  outline: 1px solid var(--border);
  outline-offset: 12px;
}
.key {
  position: relative;
  z-index: 1;
  width: 144px;
  height: 56px;
  transform: rotate(-32deg);
  filter: drop-shadow(2px 6px 4px #0004);
}
.casing,
.plug,
.hole,
.contact {
  position: absolute;
}
.casing {
  inset: 0 auto 0 0;
  width: 110px;
  border: 1px solid #85827d;
  border-radius: 28px 9px 9px 28px;
  background: linear-gradient(165deg, #5c5c5d, #323438 48%, #202124);
  box-shadow: inset 0 2px 2px #ffffff31, inset 0 -4px 1px #151619;
}
.plug {
  inset: 12px 0 auto auto;
  width: 43px;
  height: 32px;
  border: 1px solid #aba9a5;
  border-radius: 0 5px 5px 0;
  background: repeating-linear-gradient(90deg, #6d7075 0, #9d9b97 2px, #6d7075 3px);
  box-shadow: inset 0 4px 4px #e8e5e48a, inset 0 -4px 3px #1119;
}
.hole {
  top: 20px;
  left: 10px;
  width: 14px;
  height: 14px;
  border-radius: 50%;
  background: var(--card);
  box-shadow: inset 1px 2px 2px #000;
}
.contact {
  top: 8px;
  right: 14px;
  display: grid;
  place-items: center;
  width: 37px;
  height: 37px;
  border-radius: 50%;
  color: #624827;
  background: linear-gradient(145deg, #f3cc91, #b48a55 65%, #e3be85);
  box-shadow: 0 0 0 2px #272727, inset 0 1px 2px #ffedcd;
}
.contact svg { width: 22px; height: 22px; }
</style>
