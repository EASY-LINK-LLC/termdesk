<script setup lang="ts">
import { computed, nextTick, ref, useId, watch } from 'vue'
import { Eye, EyeOff, ShieldCheck, Terminal } from '@lucide/vue'
import type { Host } from '../../../shared/model'
import Button from './ui/Button.vue'
import Dialog from './ui/Dialog.vue'
import PasswordVisibilityButton from './ui/PasswordVisibilityButton.vue'

const props=defineProps<{
  requestId:string|null; host:Host; container?:HTMLElement; busy:boolean
  confirmPassword:(password:string)=>Promise<string|undefined>
}>()
const emit=defineEmits<{cancel:[];closeAutoFocus:[event:Event]}>()
const formId=useId(), field=ref<HTMLInputElement>(), password=ref(''), revealed=ref(false), error=ref('')
const endpoint=computed(()=>{
  const {username,address,port}=props.host
  const host=address.includes(':')&&!address.startsWith('[')?'['+address+']':address
  return username+'@'+host+':'+port
})
watch(()=>props.requestId,()=>{password.value='';revealed.value=false;error.value=''},{flush:'sync'})
function focusField(event:Event){event.preventDefault();field.value?.focus()}
async function submit(){
  const request=props.requestId
  if(!request||props.busy)return
  const length=Array.from(password.value).length
  if(length<8 || length>1024){
    error.value=length?'工作区主密码须为 8–1024 个字符':'请输入工作区主密码'
    field.value?.focus()
    return
  }
  error.value=''
  const result=props.confirmPassword(password.value)
  password.value='';revealed.value=false
  const message=await result
  if(message && props.requestId===request){
    error.value=message
    await nextTick()
    field.value?.focus()
  }
}
</script>

<template>
  <Dialog :open="!!requestId" :container="container" appearance="signing" :title-icon="ShieldCheck" title="授权 SSH 签名" :busy="busy"
    @open-auto-focus="focusField" @close-auto-focus="emit('closeAutoFocus',$event)" @update:open="!$event&&emit('cancel')">
    <div class="signing-host"><Terminal aria-hidden="true"/><bdi :id="formId+'-host'" dir="ltr">{{endpoint}}</bdi></div>
    <p :id="formId+'-context'" class="signing-context">此连接请求使用本次登录的私钥签名。</p>
    <form :id="formId" novalidate @submit.prevent="submit">
      <label class="signing-label" :for="formId+'-password'">工作区主密码</label>
      <div class="signing-field">
        <input :id="formId+'-password'" ref="field" v-model="password" class="input" :type="revealed?'text':'password'" autocomplete="off" spellcheck="false" maxlength="2048"
          :disabled="busy" required :aria-invalid="!!error" :aria-describedby="formId+'-host '+formId+'-context '+formId+'-error'" @input="error=''"/>
        <PasswordVisibilityButton class="signing-eye" tabindex="0" :disabled="busy" :aria-label="revealed?'隐藏主密码':'显示主密码'" :aria-pressed="revealed" @click="revealed=!revealed"><EyeOff v-if="revealed"/><Eye v-else/></PasswordVisibilityButton>
      </div>
      <p :id="formId+'-error'" class="signing-error" aria-live="polite">{{error}}</p>
    </form>
    <template #footer>
      <Button :disabled="busy" @click="emit('cancel')">取消</Button>
      <Button type="submit" :form="formId" variant="primary" :disabled="busy">{{busy?'正在验证…':'验证并签名'}}</Button>
    </template>
  </Dialog>
</template>

<style scoped>
.signing-host{display:flex;align-items:baseline;gap:8px;font:13px/20px ui-monospace,Menlo,Consolas,monospace}
.signing-host svg{align-self:flex-start;width:16px;height:16px;margin-top:2px;flex:none;color:var(--muted-foreground)}
.signing-host bdi{min-width:0;overflow-wrap:anywhere}
.signing-context{margin:4px 0 18px;font-size:13px;color:var(--muted-foreground)}
.signing-label{display:block;margin-bottom:6px;font-size:13px;font-weight:550}
.signing-field{position:relative}
.signing-field .input{width:100%;height:40px;padding-right:44px}
.signing-field .signing-eye{position:absolute;inset:4px 5px auto auto;width:32px;height:32px;min-height:0;color:var(--muted-foreground)}
.signing-field .signing-eye:focus-visible{outline:2px solid var(--primary)}
.signing-error{min-height:24px;margin:0;padding-top:3px;color:var(--destructive);font-size:12px;line-height:18px}
</style>
