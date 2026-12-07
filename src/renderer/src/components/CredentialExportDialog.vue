<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { Copy, KeyRound } from '@lucide/vue'
import { isPresentedKeyError } from '../../../shared/security'
import type { CredentialMeta } from '../../../shared/vault'
import { securityState } from '../security'
import { notify } from '../tips'
import Button from './ui/Button.vue'
import Dialog from './ui/Dialog.vue'
import CredentialSecretField from './CredentialSecretField.vue'
import Input from './ui/Input.vue'

const props=defineProps<{item:CredentialMeta}>()
const emit=defineEmits<{close:[];closeAutoFocus:[event:Event]}>()
const kind=computed(()=>props.item.kind==='key'?'私钥':'密码')
const hardware=computed(()=>securityState.mode==='yubikey')
const credentialName=computed(()=>props.item.name || props.item.username || '未命名凭据')
const master=ref(''), secret=ref(''), pending=ref(false), error=ref('')
let active=true
function clear() {
 active=false
 master.value=''
 secret.value=''
}
function close() {clear();emit('close')}
onBeforeUnmount(clear)
watch(()=>securityState.locked,locked=>{if(locked)close()},{flush:'sync'})
async function verify() {
 if(!active || pending.value || securityState.locked || secret.value)return
 pending.value=true
 error.value=''
 try {
  const request=window.termdesk!.vault.exportCredential(props.item.id,props.item.revision??0,master.value)
  master.value=''
  const value=await request
  if(active && !securityState.locked)secret.value=value
 }catch(e){
  if (!active) return
  const message=e instanceof Error?e.message.replace(/^Error invoking remote method '[^']+': Error: /,''):'验证失败，请重试'
  if (hardware.value) {
   close()
   if (!isPresentedKeyError(e)) notify(message,'error')
  } else error.value=message
 }finally{pending.value=false}
}
onMounted(()=>{ if(hardware.value) void verify() })

function closeVerificationFocus(event:Event) {
 if(secret.value) event.preventDefault()
 else emit('closeAutoFocus',event)
}
async function copy() {
 if(!active || securityState.locked || !secret.value)return
 try{await navigator.clipboard.writeText(secret.value);notify(kind.value+'已复制','success')}
 catch{notify('复制失败，可显示明文后手动复制','error')}
}
</script>

<template>
 <Dialog v-if="secret" key="result" :open="true" appearance="credential" :title-icon="KeyRound" :title="'导出'+kind" :description="credentialName" @update:open="!$event && close()" @close-auto-focus="emit('closeAutoFocus',$event)">
  <CredentialSecretField :value="secret" :kind="kind"/>
  <template #footer>
   <Button variant="primary" @click="copy"><Copy/>复制{{kind}}</Button>
  </template>
 </Dialog>
 <Dialog v-else-if="!hardware" key="verify" :open="true" title="验证主密码" :description="'导出'+kind+' · '+credentialName" @update:open="!$event && close()" @close-auto-focus="closeVerificationFocus">
  <form id="credential-export-verify" class="host-form" @submit.prevent="verify">
   <label>主密码<Input v-model="master" label="主密码" type="password" autocomplete="current-password" required maxlength="2048" :disabled="pending"/></label>
   <p v-if="error" role="alert">{{error}}</p>
  </form>
  <template #footer>
   <Button @click="close">取消</Button>
   <Button variant="primary" type="submit" form="credential-export-verify" :disabled="pending || !master">{{pending?'正在验证…':'验证主密码'}}</Button>
  </template>
 </Dialog>
</template>

<style scoped>
[role=alert]{color:var(--destructive)}
</style>
