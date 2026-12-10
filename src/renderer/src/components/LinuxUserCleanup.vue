<script setup lang="ts">
import { notify } from '../tips'
import { computed, onMounted, ref, watch } from 'vue'
import ToolHeader from './operations/ToolHeader.vue'
import { accountToolNames } from './operations/accountToolNames'
import type { LinuxUser } from '../../../shared/linuxAccount'
import { securityState } from '../security'
import RootSessionNotice from './RootSessionNotice.vue'
import Dialog from './ui/Dialog.vue'
import Button from './ui/Button.vue'
import Select from './ui/Select.vue'

const props=defineProps<{sessionId:string;address:string;port:number;shellRevision:number}>()
defineEmits<{back:[]}>()
const users=ref<LinuxUser[]>([]),choice=ref(''),busy=ref(false),readError=ref('')
const selected=computed(()=>users.value.find(user=>user.username===choice.value))
const isRoot=ref<boolean>()
const shellRoot=ref(false)
const confirmation=ref<LinuxUser>()
const refreshing=ref(false), snapshotValid=ref(false)
const canRemove=computed(()=>(isRoot.value===true || shellRoot.value) && snapshotValid.value && !securityState.locked && !busy.value && selected.value?.status==='ok')
watch(()=>securityState.locked, locked=>{ if(locked) {shellRoot.value=false;confirmation.value=undefined} },{flush:'sync'})
watch(()=>props.shellRevision,()=>{shellRoot.value=false;confirmation.value=undefined})
const reasons={ok:'',login:'当前 SSH 登录账号',system:'系统账号',external:'非本地账号',shared:'共享 UID',path:'特殊账号或目录'}
const options=computed(()=>users.value.map(user=>({
  value:user.username,label:user.username+' · '+(reasons[user.status]||user.home),disabled:user.status!=='ok'
})))
function message(e:unknown){return e instanceof Error?e.message.replace(/^Error invoking remote method '[^']+': Error: /,''):'用户操作失败'}
async function read(){
  const revision=props.shellRevision
  const snapshot=await window.termdesk!.ssh.listLinuxUsers(props.sessionId)
  const elevated=!snapshot.isRoot && await window.termdesk!.ssh.terminalAccountRoot(props.sessionId)
  const previous=selected.value
  const keepChoice=previous && snapshot.users.some(user=>user.status==='ok' &&
    user.username===previous.username && user.uid===previous.uid && user.home===previous.home)
  if (!keepChoice) choice.value=''
  readError.value=''
  snapshotValid.value=true
  users.value=snapshot.users
  isRoot.value=snapshot.isRoot
  shellRoot.value=elevated && revision===props.shellRevision && !securityState.locked
  confirmation.value=undefined
}
async function refresh(showResult=false){
  if (refreshing.value || busy.value) return
  refreshing.value=true
  try{
    await read()
    if(showResult && (isRoot.value || shellRoot.value)) notify('已确认 root 权限')
  }catch(e){
    snapshotValid.value=false
    confirmation.value=undefined
    readError.value=message(e)
  }finally{refreshing.value=false}
}
function confirmRemoval(){
  if (!refreshing.value && canRemove.value) confirmation.value=selected.value
}
async function remove(){
  const user=confirmation.value
  if(refreshing.value || !canRemove.value || !user || user.username!==choice.value)return
  confirmation.value=undefined
  busy.value=true
  try{
    if(await window.termdesk!.ssh.removeLinuxUser(props.sessionId,{...user})){
      notify('已清理用户 '+user.username)
    }
  }catch(e){
    notify(message(e),'error')
  }finally{
    try{await read()}
    catch(e){snapshotValid.value=false;readError.value=message(e)}
    finally{busy.value=false}
  }
}
onMounted(()=>refresh())
</script>

<template>
  <section class="terminal-tool-panel user-cleanup" :aria-label="accountToolNames.cleanup">
    <ToolHeader :title="accountToolNames.cleanup" refresh-label="刷新用户列表" :busy="busy" :refreshing="refreshing" @back="$emit('back')" @refresh="refresh(true)"/>
    <p>{{ address }}:{{ port }}</p>
    <RootSessionNotice v-if="isRoot===false && !shellRoot"/>
    <label>服务器用户<Select v-model="choice" :options="options" :disabled="busy || !options.length" :placeholder="busy?'正在处理…':snapshotValid && !options.length?'没有可清理的用户':'选择要清理的用户'" label="服务器用户"/></label>
    <p v-if="selected">主目录 · {{ selected.home }}</p>
    <Button variant="destructive" :disabled="!canRemove" :aria-disabled="refreshing || !canRemove" @click="confirmRemoval">删除用户和主目录…</Button>
    <p v-if="readError" role="alert">{{ readError }}</p>
    <Dialog :open="!!confirmation" :title="'清理用户 '+(confirmation?.username ?? '')+'？'"
      description="此操作会永久删除账号、主目录及其中的文件和 SSH 公钥，并清理该账号的本地邮箱。"
      @update:open="!$event && (confirmation=undefined)">
      <dl v-if="confirmation" class="cleanup-target">
        <dt>主机</dt><dd>{{ address }}:{{ port }}</dd>
        <dt>UID</dt><dd>{{ confirmation.uid }}</dd>
        <dt>主目录</dt><dd>{{ confirmation.home }}</dd>
      </dl>
      <template #footer>
        <Button @click="confirmation=undefined">取消</Button>
        <Button variant="destructive" :disabled="!canRemove" @click="remove">删除用户和主目录</Button>
      </template>
    </Dialog>
  </section>
</template>

<style scoped>
.user-cleanup,.user-cleanup label{display:flex;flex-direction:column;gap:10px}
.user-cleanup p{margin:0;color:var(--muted-foreground);overflow-wrap:anywhere}
.cleanup-target{display:grid;grid-template-columns:auto minmax(0,1fr);gap:8px 16px;margin:0}
.cleanup-target dt{color:var(--muted-foreground)}
.cleanup-target dd{margin:0;overflow-wrap:anywhere}
</style>
