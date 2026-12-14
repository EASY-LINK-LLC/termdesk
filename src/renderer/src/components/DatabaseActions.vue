<script setup lang="ts">
import { computed, nextTick, ref, onBeforeUnmount, watch } from 'vue'
import { DatabaseArrowDown, Eye, EyeOff, File as FileIcon, ShieldCheck, X } from '@lucide/vue'
import Button from './ui/Button.vue'
import PasswordVisibilityButton from './ui/PasswordVisibilityButton.vue'
import Input from './ui/Input.vue'
import Dialog from './ui/Dialog.vue'
import { keyRequirements, keySafety } from '../yubikey-copy'
import YubiKeyEnrollment from './YubiKeyEnrollment.vue'
import { securityState, useSecurityTask } from '../security'
import { notify } from '../tips'
import { isPresentedKeyError, maxWorkspaceKeys, type MergeConflict, type PairedKey, validKeyName, taskLabels, type LockMinutes } from '../../../shared/security'

const props=defineProps<{initial?:boolean;minutes?:LockMinutes}>()
const emit=defineEmits<{editing:[boolean];error:[string]}>()
const task=ref<''|'pair'|'import'>(''), busy=ref(false)
const waitingForKey = ref(false)
const showBusy = computed(() => busy.value && !waitingForKey.value)
const password = ref('')
const keys = ref<PairedKey[]>([])
const pendingName = ref('主钥匙')
const showPassword = ref(false)
const source=ref<{name:string;mode:'password'|'yubikey'}>()
function api(){
 const bridge=window.termdesk?.security
 if(!bridge)throw new Error('请在 TermDesk 桌面版操作')
 return bridge
}
const reservation=useSecurityTask()
let sequence=0
let opener: HTMLElement | null = null
const title = computed(() => task.value === 'pair' ? (props.initial ? '使用 YubiKey 创建工作区' : '配对 YubiKey') : '导入数据库')
const form = ref<HTMLFormElement>()
const conflictRows=ref<MergeConflict[]>([])
const showConflicts=ref(false)
function clearReport(){
 showConflicts.value=false
 conflictRows.value=[]
}
function focusImportForm(event: Event) {
 if (task.value !== 'import' || !form.value) return
 event.preventDefault()
 form.value.focus({ preventScroll: true })
}
function restoreFocus() {
 const target = opener
 if (!props.initial && !securityState.locked && target?.isConnected) target.focus({preventScroll:true})
}
const verifying=ref(false)
const enrolling = computed(() => task.value === 'pair')
const needsPassword=computed(()=>task.value==='import'&&source.value?.mode==='password')
const canSubmit = computed(() => (task.value !== 'pair' || keys.value.length > 0) &&
 (task.value !== 'import' || !!source.value) && (!needsPassword.value || !!password.value))
function clearPassword(){
 password.value=''
 showPassword.value=false
}
function reset(){
 reservation.end();sequence++;task.value='';busy.value=false;waitingForKey.value=false;clearPassword();keys.value=[];source.value=undefined
 pendingName.value='主钥匙';verifying.value=false
 emit('editing',false)
}
function cancel(){
 if (!task.value) return
 reset()
 void nextTick(restoreFocus)
}
function reportError(error: unknown, fallback: string) {
 const text = error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': Error: /,'') : fallback
 if (props.initial) emit('error', text)
 else notify(text, 'error')
}
async function run(fn:()=>Promise<void>, usesKey=false){
 if(busy.value)return
 const current=sequence;waitingForKey.value=usesKey;busy.value=true
 try{await fn()}catch(e){
  if(current!==sequence)return
  if(!isPresentedKeyError(e))reportError(e,'操作失败')
 }
 finally{if(current===sequence){busy.value=false;waitingForKey.value=false}}
}
async function exportDatabase(){
 await run(async()=>{
  if(!await reservation.begin('export'))return
  const token=reservation.token
  try{
   if(await api().exportDatabase(token) && reservation.token===token)notify('数据库已备份')
  }finally{
   if(reservation.token===token)reservation.end()
  }
 })
}
async function start(value:'pair'|'import', event: MouseEvent){
 opener = event.currentTarget instanceof HTMLElement ? event.currentTarget : null
 try{if(!await reservation.begin(value))return}catch(e){reportError(e,'无法开始操作');return}
 task.value=value;emit('editing',true)
}
async function choose(){
 source.value=undefined;clearPassword()
 const current=sequence
 await run(async()=>{const selected=await api().selectBackup(reservation.token);if(current===sequence)source.value=selected??undefined})
}
async function pairKey(){
 const name = pendingName.value.trim()
 if(!enrolling.value || keys.value.length >= maxWorkspaceKeys || !validKeyName(pendingName.value))return
 const current=sequence
 await run(async()=>{
  const serial=await api().pair(keys.value.length ? 'backup' : 'primary',name,reservation.token)
  if(current!==sequence)return
  keys.value.push({name,serial})
  pendingName.value='备用钥匙 '+keys.value.length
 },true)
}
function closeVerification(){
 verifying.value=false
 clearPassword()
 void nextTick(()=>form.value?.querySelector<HTMLButtonElement>('button[type=submit]')?.focus({preventScroll:true}))
}
function focusPassword(event:Event){
 event.preventDefault()
 document.getElementById('hardware-current')?.focus({preventScroll:true})
}
async function finish(){
 if (busy.value || !canSubmit.value) return
 if(enrolling.value&&!props.initial&&!verifying.value){
  verifying.value=true
  return
 }
 if(verifying.value&&!password.value)return
 const current=sequence
 await run(async()=>{
  let message='已启用 YubiKey', conflicts=false
  if(task.value==='pair'){
   const request=api().useHardware(props.minutes??5,password.value,reservation.token)
   clearPassword()
   await request
  }
  else if(task.value==='import'){
   const result=await api().importBackup(password.value,reservation.token)
   if(current!==sequence)return
   clearReport()
   message='数据库合并完成'
   if(result!==true){
    message+=`。登录、root 与网关关联新增 ${result.added}，跳过 ${result.skipped}，清理失效关联 ${result.removed}`
    conflicts=result.conflicts>0
    if(conflicts){
     conflictRows.value=result.details
     message+=`。${result.conflicts} 项冲突，请查看合并详情`
    }
   }
  }
  if(current===sequence){
   if(!props.initial)notify(message,conflicts?'warning':'success')
   reset()
  }
 },task.value==='import' && source.value?.mode==='yubikey')
 if(current===sequence){
  if(verifying.value)closeVerification()
  else clearPassword()
 }
}
watch(()=>securityState.lockEpoch,()=>{clearReport();reset()})
watch(()=>securityState.locked,locked=>{if(locked&&!props.initial){clearReport();reset()}})
onBeforeUnmount(()=>{sequence++;reservation.end()})
</script>
<template>
 <div class="db-actions" :class="{initial}">
  <div v-if="!initial || !task" class="db-buttons">
   <slot/>
   <Button v-if="initial || securityState.mode!=='yubikey'" :disabled="!!securityState.otherTask" @click="start('pair',$event)">{{initial?'使用 YubiKey 创建':'切换到 YubiKey'}}</Button>
   <Button v-if="!initial" :disabled="busy || !!securityState.otherTask" @click="exportDatabase">{{ taskLabels.export }}</Button>
   <Button :disabled="!!securityState.otherTask" @click="start('import',$event)">{{initial?'导入已有数据库':'导入数据库'}}</Button>
   <Button v-if="!initial" :disabled="showBusy" @click="run(() => api().openDatabaseDirectory())">打开数据库目录</Button>
  </div>
  <div v-if="!initial && conflictRows.length" class="merge-feedback">
   <span>上次合并有 {{conflictRows.length}} 项冲突</span>
   <Button variant="ghost" @click="showConflicts=true">查看详情</Button>
  </div>
  <Dialog v-if="showConflicts" :open="showConflicts" title="数据库合并详情" wide
    description="本地有效关联已保留。请核对下列主机，按需重新选择登录凭据。"
    @update:open="showConflicts=$event">
   <table class="merge-details">
    <thead><tr><th>主机名称</th><th>关联类型</th><th>原因</th><th>处理结果</th></tr></thead>
    <tbody><tr v-for="(item,i) in conflictRows" :key="i">
     <td>{{item.host}}</td><td>{{item.type}}</td><td>{{item.reason}}</td><td>{{item.action}}</td>
    </tr></tbody>
   </table>
   <template #footer><Button @click="showConflicts=false">关闭</Button></template>
  </Dialog>
  <div v-if="initial && securityState.otherTask" class="db-buttons" role="status"><span>另一窗口正在{{taskLabels[securityState.otherTask]}}</span><Button @click="api().focusTask()">前往该窗口</Button></div>
  <component v-if="task" :is="initial ? 'section' : Dialog"
    v-bind="initial ? {} : {open:true,title,busy,description:enrolling ? keyRequirements : undefined,titleIcon:task==='import' ? DatabaseArrowDown : undefined}"
    @open-auto-focus="focusImportForm" @update:open="!$event && cancel()">
   <form ref="form" class="host-form db-form" :class="{ 'import-form': task==='import', 'enrollment-form': enrolling }"
     :tabindex="task==='import' && !initial ? -1 : undefined" :inert="waitingForKey" @submit.prevent="finish">
    <strong v-if="initial && !enrolling">{{title}}</strong>
    <template v-if="enrolling">
     <header v-if="initial" class="enrollment-header">
      <div><h2>{{title}}</h2><p>{{keyRequirements}}</p></div>
      <Button class="dialog-close" size="icon" variant="ghost" aria-label="关闭弹窗" :disabled="busy" @click="cancel"><X/></Button>
     </header>
     <YubiKeyEnrollment v-model="pendingName" :keys="keys" :busy="busy" @read="pairKey"/>
     <slot v-if="initial" name="pair-options" :disabled="busy"/>
    </template>
    <template v-if="task==='import'">
     <div class="import-file">
      <FileIcon aria-hidden="true" />
      <div class="import-file-details">
       <strong>备份文件</strong>
       <span role="status" :title="source?.name">{{ source?.name || '尚未选择文件' }}</span>
      </div>
      <Button :disabled="showBusy" @click="choose">{{ source ? '重新选择…' : '选择文件…' }}</Button>
     </div>
     <p v-if="!initial">合并时优先保留本地有效记录，清理失效关联，跳过有冲突的凭据关联。</p>
    </template>
    <label v-if="needsPassword">备份的主密码
     <span class="security-secret-field">
      <Input v-model="password" label="主密码" :type="showPassword ? 'text' : 'password'" autocomplete="current-password" spellcheck="false" :disabled="showBusy"/>
      <PasswordVisibilityButton class="security-secret-toggle" :aria-label="showPassword ? '隐藏主密码' : '显示主密码'" :aria-pressed="showPassword" :disabled="showBusy" @click="showPassword = !showPassword">
       <EyeOff v-if="showPassword" aria-hidden="true"/><Eye v-else aria-hidden="true"/>
      </PasswordVisibilityButton>
     </span>
    </label>
    <div class="db-buttons db-footer">
     <p v-if="enrolling" class="enrollment-safety"><ShieldCheck aria-hidden="true"/>{{keySafety}}</p>
     <Button :disabled="busy" @click="cancel">取消</Button>
     <Button type="submit" variant="primary" :disabled="showBusy || !canSubmit">{{showBusy?'处理中…':task==='pair'?(initial?'创建并进入':'启用 YubiKey'):initial?'导入并进入':'验证并合并'}}</Button>
    </div>
   </form>
  </component>
  <Dialog v-if="verifying" :open="true" :busy="busy" title="验证主密码" description="请输入当前主密码以启用 YubiKey。"
    @open-auto-focus="focusPassword" @update:open="!$event && closeVerification()">
   <form id="hardware-verify" class="host-form db-form" @submit.prevent="finish">
    <label>当前主密码
     <span class="security-secret-field">
      <Input id="hardware-current" v-model="password" label="当前主密码" required maxlength="2048" :type="showPassword ? 'text' : 'password'" autocomplete="current-password" spellcheck="false" :disabled="busy"/>
      <PasswordVisibilityButton class="security-secret-toggle" :aria-label="showPassword ? '隐藏主密码' : '显示主密码'" :aria-pressed="showPassword" :disabled="busy" @click="showPassword = !showPassword">
       <EyeOff v-if="showPassword" aria-hidden="true"/><Eye v-else aria-hidden="true"/>
      </PasswordVisibilityButton>
     </span>
    </label>
   </form>
   <template #footer>
    <Button :disabled="busy" @click="closeVerification">取消</Button>
    <Button type="submit" form="hardware-verify" variant="primary" :disabled="busy || !password">确认验证</Button>
   </template>
  </Dialog>
 </div>
</template>
<style scoped>
.merge-feedback{display:flex;align-items:center;flex-wrap:wrap;gap:8px;font-size:13px}
.merge-feedback .button{color:var(--primary)}
.merge-details{width:100%;table-layout:fixed;border-collapse:collapse;font-size:13px;line-height:1.5}
.merge-details :is(th,td){text-align:left;padding:10px 8px;border-bottom:1px solid var(--border);overflow-wrap:anywhere;vertical-align:top}
.merge-details th{position:sticky;top:0;background:var(--surface);color:var(--muted-foreground)}
.initial > .db-buttons{display:grid;grid-template-columns:minmax(0,1fr);gap:10px}
.db-actions,.db-form{display:grid;gap:12px;min-width:0}.db-buttons{display:flex;gap:8px;align-items:center;flex-wrap:wrap}.db-actions p,.db-form p{color:var(--muted-foreground);font-size:12px;line-height:1.5}.db-buttons span{overflow-wrap:anywhere}
.db-footer{justify-content:flex-end;padding-top:8px}
.import-form{gap:14px;outline:none}
.import-file{display:grid;grid-template-columns:auto minmax(0,1fr) auto;align-items:center;gap:14px;padding:10px 14px;border:1px solid var(--border);border-radius:9px;background:var(--surface)}
.import-file>svg{width:20px;height:20px;color:var(--muted-foreground)}
.import-file-details{display:grid;gap:2px;min-width:0;font-size:13px}
.import-file-details span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--muted-foreground);font-size:12px}
.import-form .button{height:30px;border-radius:7px;padding-inline:13px}
.import-file .button{height:26px;background:var(--control-background)}
.import-file .button:hover:enabled{background:var(--control-hover)}
.import-form .db-footer{padding-top:3px;gap:10px}
.import-form .primary:disabled{background:var(--control-background);color:var(--muted-foreground);border-color:var(--border);opacity:1;filter:none}
</style>
<style>
.security-gate .security-card:has(.enrollment-form), .dialog-content:has(.enrollment-form) {
 width:min(826px,calc(100vw - 48px));
 border-radius:17px;
 --enroll-inset:28px;
 --enroll-gap:22px;
 --enroll-art:78px;
}
.security-gate .security-card:has(.enrollment-form) {padding:24px var(--enroll-inset)}
.security-gate .security-card:has(.enrollment-form) > :is(.security-symbol,h1) {display:none}
.security-gate .security-card:has(.enrollment-form) .setup-database {margin-top:0}
.dialog-content:has(.enrollment-form) .dialog-body {padding:0 var(--enroll-inset) 24px}
.dialog-content:has(.enrollment-form) .dialog-header {padding:24px var(--enroll-inset) var(--enroll-gap);background:transparent;border:none}
.dialog-content:has(.enrollment-form) .dialog-header,.enrollment-form .enrollment-header {
 position:relative;display:flex;align-items:center;justify-content:flex-start;gap:18px;padding-right:62px;
}
.enrollment-form .enrollment-header::before,.dialog-content:has(.enrollment-form) .dialog-header::before {
 content:'';flex:none;width:var(--enroll-art);height:var(--enroll-art);background:url('../assets/yubikey.svg') center/contain no-repeat
}
.enrollment-form .enrollment-header h2,.dialog-content:has(.enrollment-form) .dialog-title {font-size:21px;font-weight:650;line-height:1.4;margin:0}
.enrollment-form .enrollment-header p,.dialog-content:has(.enrollment-form) .dialog-description {font-size:13px;margin:8px 0 0;color:var(--muted-foreground)}
.enrollment-form .dialog-close {position:absolute;right:0;top:-8px}
.dialog-content:has(.enrollment-form) .dialog-close {position:absolute;right:20px;top:16px}
.db-form.enrollment-form {gap:var(--enroll-gap)}
.enrollment-form .db-footer {padding:0;gap:10px}
.enrollment-form .db-footer .button {height:38px;min-width:66px;padding-inline:18px}
.enrollment-form .enrollment-safety {display:flex;align-items:center;gap:7px;margin:0 auto 0 0;font-size:13px}
.enrollment-safety svg {color:var(--primary);width:17px;height:17px}
.enrollment-form fieldset {display:flex;align-items:center}
.enrollment-form fieldset legend {float:left;margin:0 18px 0 0;line-height:36px;font-size:13px}
.enrollment-form .security-time-options {flex:1}
@media(max-height:720px) {
 .security-gate .security-card:has(.enrollment-form), .dialog-content:has(.enrollment-form) {--enroll-inset:22px;--enroll-gap:15px;--enroll-art:60px}
 .security-gate .security-card:has(.enrollment-form) {padding-block:18px}
}

.dialog-content:has(.import-form){
 width:min(506px,calc(100vw - 32px));
 border-radius:12px;
 background:linear-gradient(155deg,var(--card),var(--dialog-background));
}
.dialog-content:has(.import-form) .dialog-header{align-items:center;background:transparent;padding:20px 24px}
.dialog-content:has(.import-form) .dialog-body{padding-bottom:20px}
</style>
