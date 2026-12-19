<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { ArrowRightLeft, ChevronRight, Eye, EyeOff, LockKeyhole } from '@lucide/vue'
import Button from './ui/Button.vue'
import Input from './ui/Input.vue'
import PasswordVisibilityButton from './ui/PasswordVisibilityButton.vue'
import YubiKeyIcon from './YubiKeyIcon.vue'

const props=defineProps<{promptId:string; login?:boolean; action:'read'|'create'; serials:number[]}>()
const emit=defineEmits<{cancel:[]}>()
const panel=ref<HTMLElement>()
const selected=ref<number|undefined>(props.serials.length===1?props.serials[0]:undefined)
const pin=ref(''), visible=ref(false), name=ref(''), username=ref('devops'), busy=ref(false)
const errorMessage=ref('')

function clearPin(){
  pin.value=''
  visible.value=false
}
async function focusStep(){
  await nextTick()
  panel.value?.querySelector<HTMLElement>(selected.value?'input':'.serial-row')?.focus()
}
function select(serial?:number){
  if(busy.value)return
  clearPin()
  errorMessage.value=''
  selected.value=serial
  void focusStep()
}
watch(()=>props.serials,serials=>{
  if(selected.value&&!serials.includes(selected.value)){
    busy.value=false
    select()
    errorMessage.value='所选 YubiKey 已断开，请重新选择。'
  }
})
onMounted(focusStep)
onBeforeUnmount(clearPin)

async function submit(){
  const serial=selected.value
  if(busy.value||!serial||!props.serials.includes(serial)||!pin.value||!window.termdesk?.fido)return
  if(props.action==='create'&&!username.value.trim())return
  busy.value=true
  errorMessage.value=''
  try{
    const input=props.action==='read'?{action:'read' as const,serial,pin:pin.value}:
      {action:'create' as const,serial,pin:pin.value,name:name.value.trim(),username:username.value.trim()}
    clearPin()
    // End Mac password editing while the field is still enabled and mounted.
    // Keep focus inside the approval dialog until signing actually finishes.
    if(props.login && panel.value?.querySelector('#fido-device-pin')===document.activeElement)
      panel.value?.closest('dialog')?.focus({preventScroll:true})
    await window.termdesk.fido.submitPin(props.promptId,input)
  }catch(error){
    if(selected.value!==serial)return
    busy.value=false
    if(props.login)void focusStep()
    errorMessage.value=error instanceof Error?error.message.replace(/^Error invoking remote method '[^']+': Error: /,''):'无法提交，请重新读取钥匙'
  }
}
</script>

<template>
  <section ref="panel" class="fido-panel">
    <template v-if="!selected">
      <div class="serial-label">
        <span id="serial-label">选择设备序列号</span>
        <span class="connected" role="status">已连接 {{ serials.length }} 把</span>
      </div>
      <div class="serial-list" role="group" aria-labelledby="serial-label">
        <Button v-for="serial in serials" :key="serial" class="serial-row" variant="ghost" @click="select(serial)">
          <YubiKeyIcon/><span class="serial">{{ serial }}</span><ChevronRight aria-hidden="true"/>
        </Button>
      </div>
    </template>
    <form v-else class="fido-form" @submit.prevent="submit">
      <div class="chosen-key">
        <YubiKeyIcon/>
        <div><span class="caption">设备序列号</span><span class="serial">{{ selected }}</span></div>
        <Button v-if="serials.length>1" class="switch-key" variant="ghost" size="sm" :disabled="busy" @click="select()">
          <ArrowRightLeft aria-hidden="true"/>切换
        </Button>
      </div>
      <template v-if="action==='create'">
        <label>名称（可选）<Input v-model="name" label="凭据名称" maxlength="64" :disabled="busy"/></label>
        <label>账号<Input v-model="username" label="凭据账号" required maxlength="64" :disabled="busy"/></label>
      </template>
      <div class="pin-group">
        <label for="fido-device-pin">FIDO2 PIN</label>
        <div class="pin-field">
          <LockKeyhole aria-hidden="true"/>
          <Input id="fido-device-pin" v-model="pin" label="FIDO2 PIN" :type="visible?'text':'password'" placeholder="请输入 FIDO2 PIN" autocomplete="off" maxlength="63" required :disabled="busy"/>
          <PasswordVisibilityButton :aria-label="visible?'隐藏 PIN':'显示 PIN'" :aria-pressed="visible" :disabled="busy" @click="visible=!visible"><EyeOff v-if="visible"/><Eye v-else/></PasswordVisibilityButton>
        </div>
      </div>
      <div class="actions">
        <Button @click="emit('cancel')">取消</Button>
        <Button variant="primary" type="submit" :disabled="busy||!pin||(action==='create'&&!username.trim())">{{login?'确认并签名':action==='create'?'创建密钥':'读取凭据'}}</Button>
      </div>
    </form>
    <div v-if="errorMessage" role="alert">{{ errorMessage }}</div>
  </section>
</template>

<style scoped>
.fido-panel{margin-top:21px;font-size:13px}
.serial-label,.connected,.chosen-key,.actions{display:flex;align-items:center}
.serial-label{justify-content:space-between;gap:10px;margin-bottom:10px;font-weight:500}
.connected,.caption{font-size:12px;color:var(--muted-foreground);font-weight:400}
.connected{gap:7px}
.connected::before{content:"";width:7px;height:7px;border-radius:50%;background:var(--success)}
.serial-list,.chosen-key{border:1px solid var(--border);border-radius:11px;background:var(--muted)}
.serial-list{max-height:300px;overflow:auto}
.serial-list .serial-row,.chosen-key{padding:0 15px;gap:14px;justify-content:flex-start}
.serial-list .serial-row{width:100%;height:60px;color:var(--foreground);border:0;border-radius:0;background:transparent}
.serial-list .serial-row+.serial-row{border-top:1px solid var(--border)}
.serial-list .serial-row:hover,.serial-list .serial-row:focus-visible{background:var(--primary-soft);color:var(--primary);outline-offset:-2px}
.serial-row>svg:last-child{margin-left:auto;color:var(--muted-foreground)}
.serial{font:600 16px/1.25 'SFMono-Regular',Consolas,monospace;letter-spacing:.6px}
.chosen-key{height:68px}
.caption{display:block;margin-bottom:2px}
.chosen-key .switch-key{margin-left:auto;color:var(--primary);font-size:13px;padding:0 4px}
.switch-key svg{width:15px;height:15px}
.fido-form,.fido-form label,.pin-group{display:grid;gap:9px;font-weight:500;min-width:0}
.fido-form{gap:20px;grid-template-columns:minmax(0,1fr)}
.pin-field{position:relative}
.pin-field :deep(input){padding:0 44px 0 38px;font-size:13px;font-weight:400;height:42px;border-radius:8px}
.pin-field :deep(input:focus){outline:none;border-color:var(--primary);box-shadow:0 0 0 1px var(--primary)}
.pin-field>svg,.pin-field>.button{position:absolute;top:50%;transform:translateY(-50%)}
.pin-field>svg{left:13px;width:16px;height:16px;color:var(--muted-foreground);pointer-events:none}
.pin-field>.button{right:4px}
.actions{justify-content:flex-end;gap:10px;margin-top:4px}
.actions .button{height:38px;padding:0 18px;font-size:13px;border-radius:8px}
.actions .button.primary:disabled{background:var(--muted);color:var(--muted-foreground);opacity:1;border-color:transparent}
.fido-panel [role=alert]{margin-top:10px;color:var(--destructive)}
@media(max-width:385px){.chosen-key{gap:8px;padding:0 9px}.serial{font-size:14px}}
</style>
