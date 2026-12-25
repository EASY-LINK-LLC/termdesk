<script setup lang="ts">
import {computed,onBeforeUnmount,onDeactivated,onMounted,ref,watch} from 'vue'
import type {TeamGrant,TeamLocalInput} from '../../../shared/team'
import {credentialMethod,type CredentialMeta} from '../../../shared/vault'
import {reportTeamError} from '../teamView'
import {securityState} from '../security'
import Input from './ui/Input.vue'
import Select from './ui/Select.vue'

const props=defineProps<{grant:TeamGrant;disabled?:boolean}>()
const selected=ref('password'),secret=ref(''),passphrase=ref('')
const entries=ref<CredentialMeta[]>([])
const options=computed(()=>[
  {value:'password',label:'临时输入密码'},
  ...(props.grant.action==='rdp.connect'?[]:[{value:'key',label:'临时输入 SSH 私钥'}]),
  ...entries.value.map(c=>({value:c.id,label:c.name+' · '+(credentialMethod(c)==='fido'?'YubiKey FIDO2':c.kind==='key'?'SSH 密钥':'密码')}))
])
let live=true
onMounted(async()=>{
  try{
    const items=await window.termdesk!.vault.list(props.grant.action!=='rdp.connect')
    if(live)entries.value=items.filter(c=>c.username===props.grant.username&&
      (props.grant.action!=='rdp.connect'||c.kind==='password'))
  }catch(e){if(live)reportTeamError(e)}
})
function clear(){secret.value='';passphrase.value=''}
watch([selected,()=>securityState.locked],clear,{flush:'sync'})
onDeactivated(clear)
onBeforeUnmount(()=>{live=false;clear()})
function take():TeamLocalInput|undefined{
  const item=entries.value.find(c=>c.id===selected.value)
  if(item)return {method:'vault',id:item.id,revision:item.revision??0}
  if(!secret.value)return
  const result:TeamLocalInput=selected.value==='key'?{method:'key',privateKey:secret.value,passphrase:passphrase.value}:
    {method:'password',password:secret.value}
  clear()
  return result
}
defineExpose({take})
</script>
<template>
  <div class="local-login">
    <div class="team-field">
      <span>本地凭据</span>
      <Select v-model="selected" label="本地凭据" :options="options" :disabled="disabled" wide-menu/>
    </div>
    <label v-if="selected==='password'" class="team-field">
      <span>账号密码</span>
      <Input v-model="secret" type="password" label="目标账号密码" placeholder="输入本次登录密码" autocomplete="off" :disabled="disabled"/>
    </label>
    <template v-if="selected==='key'">
      <label class="team-field">
        <span>SSH 私钥</span>
        <textarea v-model="secret" rows="3" spellcheck="false" autocomplete="off" aria-label="SSH 私钥" placeholder="粘贴本次使用的 SSH 私钥" :disabled="disabled"/>
      </label>
      <label class="team-field">
        <span>私钥口令</span>
        <Input v-model="passphrase" type="password" label="私钥口令" placeholder="可选" autocomplete="off" :disabled="disabled"/>
      </label>
    </template>
  </div>
</template>
<style scoped>
.local-login{display:grid;gap:14px;min-width:0}
.local-login textarea{width:100%;min-width:0;resize:vertical;padding:9px 12px;border:1px solid var(--border);border-radius:8px;background:var(--surface);color:inherit;-webkit-text-security:disc}
</style>
