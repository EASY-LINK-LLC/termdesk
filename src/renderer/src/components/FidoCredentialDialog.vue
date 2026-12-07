<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue'
import { Eye, EyeOff } from '@lucide/vue'
import { isPresentedKeyError } from '../../../shared/security'
import { securityState } from '../security'
import { notify } from '../tips'
import Dialog from './ui/Dialog.vue'
import Button from './ui/Button.vue'
import Input from './ui/Input.vue'
import PasswordVisibilityButton from './ui/PasswordVisibilityButton.vue'

const props=defineProps<{action:'read'|'create'}>()
const emit=defineEmits<{close:[]; saved:[]}>()
const pin=ref(''), visible=ref(false), name=ref(''), username=ref('devops'), busy=ref(false)
let active=true
onBeforeUnmount(()=>{active=false;pin.value=''})
watch(()=>securityState.locked,locked=>{if(locked)emit('close')})
async function submit(){
  if(busy.value||!pin.value||!window.termdesk?.fido)return
  busy.value=true
  try{
    const input=props.action==='read'?{action:'read' as const,pin:pin.value}:
      {action:'create' as const,pin:pin.value,name:name.value.trim(),username:username.value.trim()}
    pin.value='';visible.value=false
    await window.termdesk.fido.manage(input)
    if(active&&!securityState.locked){emit('saved');emit('close')}
  }catch(error){
    if(active&&!securityState.locked&&!isPresentedKeyError(error))notify(error instanceof Error?error.message:'无法访问 YubiKey','error')
  }finally{busy.value=false}
}
</script>
<template>
  <Dialog :open="true" :busy="busy" :title="action==='create'?'新增 FIDO2 SSH 密钥':'读取 YubiKey 凭据'" @update:open="!$event && emit('close')">
    <form id="fido-credential-form" class="host-form" @submit.prevent="submit">
      <template v-if="action==='create'">
        <label>名称（可选）<Input v-model="name" label="凭据名称" maxlength="64" :disabled="busy"/></label>
        <label>账号<Input v-model="username" label="凭据账号" required maxlength="64" :disabled="busy"/></label>
      </template>
      <label>FIDO2 PIN
        <span class="pin-field">
          <Input v-model="pin" label="FIDO2 PIN" :type="visible?'text':'password'" autocomplete="off" maxlength="63" required :disabled="busy"/>
          <PasswordVisibilityButton :aria-label="visible?'隐藏 PIN':'显示 PIN'" :aria-pressed="visible" :disabled="busy" @click="visible=!visible"><EyeOff v-if="visible"/><Eye v-else/></PasswordVisibilityButton>
        </span>
      </label>
    </form>
    <template #footer>
      <Button :disabled="busy" @click="emit('close')">取消</Button>
      <Button variant="primary" type="submit" form="fido-credential-form" :disabled="busy||!pin||(action==='create'&&!username.trim())">{{action==='create'?'创建密钥':'读取凭据'}}</Button>
    </template>
  </Dialog>
</template>
<style scoped>
.pin-field{position:relative;display:block}.pin-field :deep(input){padding-right:40px}.pin-field>.button{position:absolute;right:4px;top:50%;transform:translateY(-50%)}
</style>
