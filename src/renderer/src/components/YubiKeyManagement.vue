<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { KeyRound, ShieldCheck } from '@lucide/vue'
import { isPresentedKeyError, maxWorkspaceKeys, validKeyName, type KeyTarget } from '../../../shared/security'
import { securityState, useSecurityTask } from '../security'
import { notify } from '../tips'
import Button from './ui/Button.vue'
import { keyRequirements, keySafety } from '../yubikey-copy'
import YubiKeyEnrollment from './YubiKeyEnrollment.vue'
import Dialog from './ui/Dialog.vue'
import Input from './ui/Input.vue'

const keys=computed(()=>securityState.pairedKeys??[])
const task=useSecurityTask()
const busy=ref(false)
const offset=computed(()=>securityState.primaryVacant?1:0)
const managing=ref(false)
const filter=ref('')
const keyTable=ref<InstanceType<typeof YubiKeyEnrollment>>()
async function closeManager(){
  if(!securityState.locked && !await keyTable.value?.flushNames())return
  managing.value=false
  filter.value=''
}
async function rename(serial:number,label:string){
  if(!managing.value || securityState.locked)return
  if(!validKeyName(label))throw new Error('请输入有效的钥匙名称')
  if(!await task.begin('manage'))throw new Error('无法保存钥匙名称，请重试')
  try{
    await window.termdesk!.security!.renameKey(serial,label,task.token)
  }finally{task.end()}
}
function report(error:unknown){
  if(!isPresentedKeyError(error))notify(error instanceof Error?error.message.replace(/^Error invoking remote method '[^']+': Error: /,''):'操作失败，请重试','error')
}
async function removeKey(serial:number){
  if(busy.value || keys.value.length<2)return
  busy.value=true
  try{
    if(!await keyTable.value?.flushNames() || !managing.value || securityState.locked)return
    if(!await task.begin('manage'))return
    const token=task.token
    await window.termdesk!.security!.removeKey(serial,token)
    if(token!==task.token)return
    filter.value=''
    notify('钥匙已移除，请重新备份数据库')
  }catch(error){report(error)}
  finally{task.end();busy.value=false}
}
async function addKey(target:KeyTarget){
  if(busy.value || keys.value.length>=maxWorkspaceKeys || (target==='addPrimary' && !offset.value))return
  const name=target==='addPrimary'?'主钥匙':'备用钥匙 '+(keys.value.length+offset.value)
  busy.value=true
  try{
    if(!await keyTable.value?.flushNames() || !managing.value || securityState.locked)return
    if(!await task.begin('manage'))return
    const api=window.termdesk!.security!,token=task.token
    await api.prepareKeyChange(target,token)
    if(token!==task.token)return
    await api.registerNewKey(token)
    if(token!==task.token)return
    await api.confirmKeyChange(name,token)
    if(token!==task.token)return
    filter.value=''
    notify('已添加'+name+'，请重新备份数据库')
  }catch(error){report(error)}
  finally{task.end();busy.value=false}
}
watch(()=>securityState.locked,locked=>{if(locked){task.end();closeManager()}})
onBeforeUnmount(task.end)
</script>
<template>
  <section class="setting-card key-settings" aria-label="YubiKey 管理">
    <div class="key-heading">
      <div class="key-info">
        <div class="key-caption">
          <h2>YubiKey 管理</h2>
          <span>钥匙总数 {{keys.length}} / {{maxWorkspaceKeys}}</span>
        </div>
        <div class="key-summary" aria-label="已配对钥匙和序列号">
          <span v-if="offset"><KeyRound/><b>主钥匙</b><span>空缺</span></span>
          <span v-for="(key,i) in keys" :key="key.serial">
            <KeyRound role="img" :aria-label="i+offset ? '备用钥匙 '+(i+offset) : '主钥匙'"/>
            <b :title="key.name">{{key.name}}</b><span>序列号 {{key.serial}}</span>
          </span>
        </div>
      </div>
      <Button aria-haspopup="dialog" :disabled="busy || !!securityState.otherTask" @click="managing=true">管理钥匙</Button>
    </div>
    <Dialog v-if="managing" :open="true" title="管理钥匙" :busy="busy" @update:open="!$event && closeManager()"
      :description="keyRequirements">
      <div class="enrollment-form key-manager">
        <Input v-if="keys.length>5" v-model="filter" class="key-filter" label="查找钥匙" placeholder="按名称或序列号查找" />
        <YubiKeyEnrollment ref="keyTable" :keys="keys" :busy="busy" :filter="filter" :vacant="!!offset" :rename="rename" @rename-error="report">
          <template #vacancy>
            <Button size="sm" :disabled="busy || !!securityState.otherTask || keys.length>=maxWorkspaceKeys" @click="addKey('addPrimary')">添加主钥匙</Button>
          </template>
          <template #actions="{item}">
            <Button v-if="keys.length>1" size="sm" variant="ghost" class="remove-key" :disabled="busy || !!securityState.otherTask" @click="removeKey(item.serial)">移除</Button>
          </template>
        </YubiKeyEnrollment>
        <div class="key-actions db-footer">
          <p class="enrollment-safety"><ShieldCheck/>{{keySafety}}</p>
          <Button :disabled="busy" @click="closeManager">关闭</Button>
          <Button v-if="keys.length<maxWorkspaceKeys" variant="primary" :disabled="busy || !!securityState.otherTask" @click="addKey('add')">添加备用钥匙</Button>
        </div>
      </div>
    </Dialog>
  </section>
</template>
<style scoped>
.setting-card.key-settings{display:block;padding:16px 20px}
.key-heading,.key-caption{display:flex;align-items:center;gap:10px}
.key-info{flex:1;display:grid;grid-template-columns:minmax(0,1fr);gap:8px;min-width:0}
.key-heading h2{margin:0}
.key-heading .button{margin-left:auto;flex:none}
.key-heading span{color:var(--muted-foreground);font-size:12px;font-variant-numeric:tabular-nums}
.key-summary{display:grid; grid-template-columns:repeat(auto-fill, minmax(min(100%, 222px), 1fr)); max-width:564px; gap:8px 20px;}
.key-summary>span{display:flex; align-items:center; gap:8px; min-width:0; white-space:nowrap; font-variant-numeric:tabular-nums;}
.key-summary svg{flex:none;width:16px;height:16px}
.key-summary>span:first-child svg{color:var(--primary)}
.key-summary b{font-weight:500;color:var(--foreground);overflow:hidden;text-overflow:ellipsis}
.key-summary>span>span{flex:none}
.key-manager{display:grid;gap:var(--enroll-gap);grid-template-columns:minmax(0,1fr)}
.key-filter{width:100%}
.key-actions{display:flex;align-items:center;flex-wrap:wrap;gap:8px;justify-content:flex-end}
.remove-key{color:var(--destructive)}
</style>
