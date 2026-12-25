<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { ArrowRightLeft, Check, ChevronRight, Eye, EyeOff, Info, LockKeyhole } from '@lucide/vue'
import type { FidoAction, FidoDevice, FidoRequest } from '../../../shared/fido'
import { notify } from '../tips'
import Button from './ui/Button.vue'
import Input from './ui/Input.vue'
import PasswordVisibilityButton from './ui/PasswordVisibilityButton.vue'
import YubiKeyIcon from './YubiKeyIcon.vue'

const props=defineProps<{promptId:string; login?:boolean; action:FidoAction; serials:number[]; devices?:FidoDevice[]}>()
const emit=defineEmits<{cancel:[]}>()
const panel=ref<HTMLElement>()
const selected=ref<number|undefined>(props.serials.length===1?props.serials[0]:undefined)
const name=ref(''), username=ref('devops')
const pending=ref<'setup'|'discard'|'finish'>()
const busy=computed(()=>!!pending.value)
const device=computed(()=>props.devices?.find(d=>d.serial===selected.value))
const setup=computed(()=>props.action==='create'&&device.value?.pinSet===false)
const ready=computed(()=>props.action==='create'&&device.value?.ready===true)
const creating=computed(()=>props.action==='create'&&!setup.value)
const steps=computed(()=>setup.value||ready.value)
const minimum=computed(()=>device.value?.minimum??4)
const primary=computed(()=>props.login?'确认并签名':setup.value?'下一步':creating.value?'创建密钥':'读取凭据')
const secrets=reactive({pin:'',newPin:'',repeat:''})
type Field=keyof typeof secrets
const visible=reactive({pin:false,newPin:false,repeat:false})
const touched=reactive({pin:false,newPin:false,repeat:false})
const pinFields=computed(()=>{
  const fields:{key:Field;label:string;placeholder:string}[]=[]
  if(!setup.value&&!ready.value)fields.push({key:'pin',label:'FIDO2 PIN',placeholder:'请输入 FIDO2 PIN'})
  if(setup.value)fields.push(
    {key:'newPin',label:'新 FIDO2 PIN',placeholder:'至少 '+minimum.value+' 个字符'},
    {key:'repeat',label:'确认新 PIN',placeholder:'再次输入新 PIN'})
  return fields
})
const bytes=(value:string)=>new TextEncoder().encode(value).length
const errors=computed(()=>({
  pin:bytes(secrets.pin)>63?'PIN 不能超过 63 字节':'',
  newPin:Array.from(secrets.newPin).length<minimum.value?'至少输入 '+minimum.value+' 个字符':
    bytes(secrets.newPin)>63?'PIN 不能超过 63 字节':'',
  repeat:secrets.newPin!==secrets.repeat?'两次输入的 PIN 不一致':''
}))
const valid=computed(()=>pinFields.value.every(({key})=>secrets[key]&&!errors.value[key])&&
  (!creating.value||!!username.value.trim()))

function clearPin(){
  for(const key of Object.keys(secrets) as Field[]){
    secrets[key]=''
    visible[key]=touched[key]=false
  }
}
async function focusStep(){
  await nextTick()
  panel.value?.querySelector<HTMLElement>(selected.value?'input':'.serial-row')?.focus()
}
function select(serial?:number){
  if(busy.value)return
  if(ready.value&&selected.value){
    void send({action:'create',step:'discard',serial:selected.value})
    return
  }
  selected.value=serial
  clearPin()
  void focusStep()
}
watch(()=>props.serials,serials=>{
  if(selected.value&&!serials.includes(selected.value)){
    pending.value=undefined
    select()
    notify('所选 YubiKey 已断开，请重新选择。','error')
    return
  }
  // Only a device update from the helper can advance the form after a write.
  if(pending.value==='setup'&&ready.value){
    pending.value=undefined
    void focusStep()
  }else if(pending.value==='discard'&&!ready.value){
    pending.value=undefined
    select()
  }
})
onMounted(focusStep)
onBeforeUnmount(clearPin)

async function send(input:FidoRequest){
  if(!window.termdesk?.fido||busy.value)return
  pending.value=input.step&&input.step!=='continue'?input.step:'finish'
  clearPin()
  if(props.login&&panel.value?.querySelector('#fido-device-pin')===document.activeElement)
    panel.value?.closest('dialog')?.focus({preventScroll:true})
  try{
    await window.termdesk.fido.submitPin(props.promptId,input)
  }catch(error){
    if(selected.value!==input.serial||!panel.value)return
    pending.value=undefined
    void focusStep()
    notify(error instanceof Error?error.message.replace(/^Error invoking remote method '[^']+': Error: /,''):'无法提交，请重新读取钥匙','error')
  }
}
function submit(){
  const serial=selected.value,action=props.action
  if(busy.value||!serial||!props.serials.includes(serial)||!valid.value)return
  const {pin,newPin}=secrets
  if(action==='read')return send({action,serial,pin})
  if(setup.value)return send({action,serial,step:'setup',newPin})
  const identity={name:name.value.trim(),username:username.value.trim()}
  if(bytes(identity.name)>64||bytes(identity.username)>64){notify('名称与账号各最多 64 字节','error');return}
  return send(ready.value?{action,serial,step:'continue',...identity}:{action,serial,pin,...identity})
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
          <YubiKeyIcon/><span class="serial">{{ serial }}</span><span v-if="devices" class="caption">{{ devices.find(d=>d.serial===serial)?.pinSet?'已设置 PIN':'未设置 PIN' }}</span>
          <ChevronRight aria-hidden="true"/>
        </Button>
      </div>
    </template>
    <form v-else class="fido-form" @submit.prevent="submit">
      <div v-if="steps" class="steps">
        <span :aria-current="setup?'step':undefined"><b><Check v-if="ready" :size="15" aria-label="已完成"/><template v-else>1</template></b>设置 PIN</span>
        <i/>
        <span :aria-current="ready?'step':undefined"><b>2</b>创建密钥</span>
      </div>
      <div class="chosen-key">
        <YubiKeyIcon/>
        <div><span class="caption">设备序列号<template v-if="device"> · <span :class="{unconfigured:setup}">{{ setup?'未设置 PIN':'已设置 PIN' }}</span></template></span><span class="serial">{{ selected }}</span></div>
        <Button v-if="serials.length>1" class="switch-key" variant="ghost" size="sm" :disabled="busy" @click="select()">
          <ArrowRightLeft aria-hidden="true"/>切换
        </Button>
      </div>
      <template v-if="creating">
        <label>名称（可选）<Input v-model="name" label="凭据名称" maxlength="64" :disabled="busy"/></label>
        <label>账号<Input v-model="username" label="凭据账号" required maxlength="64" :disabled="busy"/></label>
      </template>
      <div v-for="field in pinFields" :key="field.key" class="pin-group">
        <div class="pin-label">
          <label :for="'fido-device-'+field.key">{{ field.label }}</label>
          <span v-if="field.key==='newPin'" class="caption">此钥匙上的 FIDO2 凭据共用此 PIN</span>
        </div>
        <div class="pin-field">
          <LockKeyhole aria-hidden="true"/>
          <Input :id="'fido-device-'+field.key" v-model="secrets[field.key]" :label="field.label"
            :type="visible[field.key]?'text':'password'" :placeholder="field.placeholder" autocomplete="off"
            required :disabled="busy" :aria-invalid="touched[field.key]&&!!errors[field.key]" @blur="touched[field.key]=true"/>
          <PasswordVisibilityButton :aria-label="visible[field.key]?'隐藏 PIN':'显示 PIN'" :aria-pressed="visible[field.key]" :disabled="busy" @click="visible[field.key]=!visible[field.key]">
            <EyeOff v-if="visible[field.key]"/><Eye v-else/>
          </PasswordVisibilityButton>
        </div>
        <span v-if="secrets[field.key]&&errors[field.key]&&(touched[field.key]||(field.key==='repeat'&&secrets.repeat.length>=secrets.newPin.length))" role="alert">{{ errors[field.key] }}</span>
      </div>
      <div v-if="steps&&setup" class="setup-note"><Info :size="15" aria-hidden="true"/>点击「下一步」即为这把钥匙设置 FIDO2 PIN。</div>
      <div class="actions">
        <Button @click="emit('cancel')">取消</Button>
        <Button variant="primary" type="submit" :disabled="busy||!valid" @click="($event.detail>1)&&$event.preventDefault()">{{ primary }}</Button>
      </div>
    </form>
  </section>
</template>

<style scoped>
.fido-panel{--muted-foreground:light-dark(#60747d,#b0b8cf);margin-top:21px;font-size:13px;line-height:1.5;--link:light-dark(#0874d2,#64b8ff)}
.steps,.steps span,.pin-label,.setup-note{display:flex;align-items:center}
.steps{gap:12px;margin-bottom:-2px;color:var(--muted-foreground);font-weight:400}
.steps span{gap:8px;white-space:nowrap}
.steps b{display:grid;place-items:center;width:21px;height:21px;border-radius:50%;background:var(--control-background);font-size:12px}
.steps i{flex:1;height:1px;background:var(--border)}
.steps [aria-current]{font-weight:600;color:var(--link)}
.steps [aria-current] b{background:var(--primary);color:white}
.steps span:first-child:not([aria-current]) b{color:light-dark(#13814a,#68ce9c);background:color-mix(in srgb,currentColor 14%,transparent)}
.pin-label{justify-content:space-between;flex-wrap:wrap;gap:6px}
.setup-note{gap:7px;color:var(--muted-foreground);font-size:12px;font-weight:400}
.setup-note svg,.steps svg{width:15px;height:15px;flex:none}
.setup-note+.actions{margin-top:0}
.serial-row .caption{margin-left:auto}
.serial-row .caption+svg:last-child{margin-left:0}
.caption .unconfigured{color:var(--link)}
.fido-form :deep(input){height:42px;font-size:13px;font-weight:400;border-radius:8px;background:var(--control-background);border-color:var(--border)}
.serial-label,.connected,.chosen-key,.actions{display:flex;align-items:center}
.serial-label{justify-content:space-between;gap:10px;margin-bottom:10px;font-weight:500}
.connected,.caption{font-size:12px;color:var(--muted-foreground);font-weight:400}
.connected{gap:7px}
.connected::before{content:"";width:7px;height:7px;border-radius:50%;background:var(--success)}
.serial-list,.chosen-key{border:1px solid var(--border);border-radius:11px;background:var(--control-background)}
.serial-list{max-height:300px;overflow:auto}
.serial-list .serial-row,.chosen-key{padding:0 15px;gap:14px;justify-content:flex-start}
.serial-list .serial-row{width:100%;height:60px;color:var(--foreground);border:0;border-radius:0;background:transparent}
.serial-list .serial-row+.serial-row{border-top:1px solid var(--border)}
.serial-list .serial-row:hover,.serial-list .serial-row:focus-visible{background:var(--primary-soft);color:var(--primary);outline-offset:-2px}
.serial-row>svg:last-child{margin-left:auto;color:var(--muted-foreground)}
.serial{font:600 16px/1.25 'SFMono-Regular',Consolas,monospace;letter-spacing:.6px}
.chosen-key{height:68px}
.caption{display:block;margin-bottom:2px}
.chosen-key .switch-key{margin-left:auto;color:var(--link);font-size:13px;padding:0 4px}
.switch-key svg{width:15px;height:15px}
.fido-form,.fido-form label,.pin-group{display:grid;gap:9px;font-weight:500;min-width:0}
.fido-form{gap:20px;grid-template-columns:minmax(0,1fr)}
.pin-field{position:relative}
.pin-field :deep(input){padding:0 44px 0 38px}
.fido-form :deep(input:focus){outline:2px solid var(--primary);outline-offset:2px;box-shadow:none}
.pin-field>svg,.pin-field>.button{position:absolute;top:50%;transform:translateY(-50%)}
.pin-field>svg{left:13px;width:16px;height:16px;color:var(--muted-foreground);pointer-events:none}
.pin-field>.button{right:4px}
.actions{justify-content:flex-end;gap:10px;margin-top:4px}
.actions .button{height:38px;padding:0 18px;font-size:13px;border-radius:8px}
.actions .button.primary:disabled{background:var(--control-background);color:var(--muted-foreground);opacity:1;border-color:transparent}
.fido-panel [role=alert]{font-size:12px;color:var(--destructive)}
.actions .primary{min-width:92px}
@media(max-width:385px){.chosen-key{gap:8px;padding:0 9px}.serial{font-size:14px}}
</style>
