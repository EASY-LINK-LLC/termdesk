<script setup lang="ts">
import {onBeforeUnmount,ref} from 'vue'
import {Copy,ShieldCheck} from '@lucide/vue'
import {notify} from '../tips'
import {securityState} from '../security'
import {reportTeamError} from '../teamView'
import Button from './ui/Button.vue'

const props=defineProps<{busy:boolean}>()
const emit=defineEmits<{working:[boolean]}>()
const api=window.termdesk!.team!
const payload=ref(''),envelope=ref('')
function clear(){
  payload.value=envelope.value=''
}
let alive=true
onBeforeUnmount(()=>{alive=false;clear()})
async function request(){
  if(props.busy||!payload.value.trim())return
  emit('working',true)
  envelope.value=''
  try{
    const bytes=payload.value.trim()
    const data=await api.sign(bytes)
    if(!alive||securityState.locked)return
    if(bytes===payload.value.trim()){
      envelope.value=JSON.stringify(data)
      notify('已完成签署，请将签名信封粘回管理端')
    }
  }catch(error){if(alive)reportTeamError(error)}
  finally{emit('working',false)}
}
async function copy(text:string){
  try{await navigator.clipboard.writeText(text);notify('已复制，请仅通过受信渠道传递')}
  catch{notify('复制失败，请手动复制','error')}
}
</script>
<template>
  <section class="team-signing">
    <h1>签署团队授权</h1>
    <p>从管理端复制成员、设备、策略、授权或复核原文。在独立窗口核对内容，按 9C 策略验证 PIN 或触摸。</p>
    <label>待签原文 · Base64<textarea class="input" v-model="payload" spellcheck="false" autocapitalize="off" maxlength="54616" :disabled="busy" @input="envelope=''"/></label>
    <div class="tools">
      <Button variant="primary" :disabled="busy||!payload.trim()" @click="request()"><ShieldCheck/>核对并签署</Button>
      <Button :disabled="busy||!(payload||envelope)" @click="clear">清空</Button>
    </div>
    <template v-if="envelope">
      <label>签名信封<textarea class="input" :value="envelope" readonly spellcheck="false"/></label>
      <div><Button @click="copy(envelope)"><Copy/>复制信封</Button></div>
    </template>
  </section>
</template>
<style scoped>
.team-signing,label{display:grid;gap:12px}
h1,p{margin:0}h1{font-size:20px}
p{line-height:1.65;color:var(--muted-foreground);overflow-wrap:anywhere}
.tools{display:flex;flex-wrap:wrap;align-items:center;gap:10px}
textarea.input{font-size:12px;height:112px;padding:10px;resize:vertical;overflow-wrap:anywhere;user-select:text}
</style>
