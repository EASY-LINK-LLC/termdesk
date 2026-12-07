<script setup lang="ts">
import { computed, nextTick, ref, onBeforeUnmount, watch } from 'vue'
import { DatabaseArrowDown, Eye, EyeOff, File as FileIcon, TriangleExclamationPoint } from '@lucide/vue'
import Button from './ui/Button.vue'
import PasswordVisibilityButton from './ui/PasswordVisibilityButton.vue'
import Input from './ui/Input.vue'
import Dialog from './ui/Dialog.vue'
import { securityState, useSecurityTask } from '../security'
import { notify } from '../tips'
import { isPresentedKeyError, taskLabels, type LockMinutes } from '../../../shared/security'

const props=defineProps<{initial?:boolean;minutes?:LockMinutes}>()
const emit=defineEmits<{editing:[boolean];error:[string]}>()
const task=ref<''|'pair'|'import'>(''), busy=ref(false)
const waitingForKey = ref(false)
const showBusy = computed(() => busy.value && !waitingForKey.value)
const primary=ref(0), backup=ref(0), password=ref('')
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
const title = computed(() => task.value === 'pair' ? '配对主备 YubiKey' : '导入数据库')
const form = ref<HTMLFormElement>()
function focusImportForm(event: Event) {
 if (task.value !== 'import' || !form.value) return
 event.preventDefault()
 form.value.focus({ preventScroll: true })
}
function restoreFocus() {
 const target = opener
 if (!props.initial && !securityState.locked && target?.isConnected) target.focus({preventScroll:true})
}
const needsPassword=computed(()=>task.value==='import'?source.value?.mode==='password':!props.initial&&securityState.mode!=='yubikey')
const canSubmit = computed(() => (task.value !== 'pair' || !!backup.value) &&
 (task.value !== 'import' || !!source.value) && (!needsPassword.value || !!password.value))
function clearPassword(){
 password.value=''
 showPassword.value=false
}
function reset(){
 reservation.end();sequence++;task.value='';busy.value=false;waitingForKey.value=false;clearPassword();primary.value=0;backup.value=0;source.value=undefined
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
 try{await fn()}catch(e){if(current===sequence&&!isPresentedKeyError(e))reportError(e,'操作失败')}
 finally{if(current===sequence){busy.value=false;waitingForKey.value=false}}
}
async function exportDatabase(){
 await run(async()=>{
  if(!await reservation.begin('export'))return
  const token=reservation.token
  try{
   if(await api().exportDatabase(token) && reservation.token===token)notify('数据库已导出')
  }finally{
   if(reservation.token===token)reservation.end()
  }
 })
}
async function start(value:'pair'|'import', event: MouseEvent){
 opener = event.currentTarget instanceof HTMLElement ? event.currentTarget : null
 try{if(!await reservation.begin(value))return}catch(e){reportError(e,'无法开始操作');return}
 task.value=value;emit('editing',true)
 if(props.initial && value==='import')void choose()
}
async function choose(){
 source.value=undefined;clearPassword()
 const current=sequence
 await run(async()=>{const selected=await api().selectBackup(reservation.token);if(current===sequence)source.value=selected??undefined})
}
async function pairKey(role:'primary'|'backup'){
 const current=sequence
 await run(async()=>{
  const serial=await api().pair(role,reservation.token)
  if(current===sequence)(role==='primary'?primary:backup).value=serial
 },true)
}
async function finish(){
 if (busy.value || !canSubmit.value) return
 const current=sequence
 await run(async()=>{
  let done=true
  if(task.value==='pair')await api().useHardware(password.value,props.minutes??5,reservation.token)
  else if(task.value==='import')done=await api().importBackup(password.value,reservation.token)
  if(current===sequence&&done)reset()
 },task.value==='import' && source.value?.mode==='yubikey')
 if(current===sequence)clearPassword()
}
watch(()=>securityState.locked,locked=>{if(locked&&!props.initial)reset()})
onBeforeUnmount(()=>{sequence++;reservation.end()})
</script>
<template>
 <div class="db-actions" :inert="waitingForKey">
  <div v-if="!initial || !task" class="db-buttons">
   <slot/>
   <Button v-if="initial || securityState.mode!=='yubikey'" :disabled="!!securityState.otherTask" @click="start('pair',$event)">{{initial?'使用 YubiKey':'切换到 YubiKey'}}</Button>
   <Button v-if="!initial" :disabled="busy || !!securityState.otherTask" @click="exportDatabase">导出数据库</Button>
   <Button :disabled="!!securityState.otherTask" @click="start('import',$event)">导入数据库</Button>
   <Button v-if="!initial" :disabled="showBusy" @click="run(() => api().openDatabaseDirectory())">打开数据库目录</Button>
  </div>
  <div v-if="initial && securityState.otherTask" class="db-buttons" role="status"><span>另一窗口正在{{taskLabels[securityState.otherTask]}}</span><Button @click="api().focusTask()">前往该窗口</Button></div>
  <component v-if="task" :is="initial ? 'section' : Dialog"
    v-bind="initial ? {} : {open:true,title,titleIcon:task==='import' ? DatabaseArrowDown : undefined}"
    @open-auto-focus="focusImportForm" @update:open="!$event && cancel()">
   <form ref="form" class="host-form db-form" :class="{ 'import-form': task==='import' }"
     :tabindex="task==='import' && !initial ? -1 : undefined" :inert="waitingForKey" @submit.prevent="finish">
    <strong v-if="initial">{{title}}</strong>
    <template v-if="task==='pair'">
     <p>每次只插入一把 YubiKey，使用 PIV 84 槽，依次登记主钥匙和备用钥匙。</p>
     <div class="db-buttons">
      <Button :disabled="showBusy||!!primary" @click="pairKey('primary')"><span aria-live="polite">{{primary?'主钥匙 · '+primary:'登记主钥匙'}}</span></Button>
      <Button :disabled="showBusy||!primary||!!backup" @click="pairKey('backup')"><span aria-live="polite">{{backup?'备用钥匙 · '+backup:'登记备用钥匙'}}</span></Button>
     </div>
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
     <p class="import-warning"><TriangleExclamationPoint aria-hidden="true" />导入将替换当前工作区，关闭所有连接并重启 TermDesk。</p>
    </template>
    <label v-if="needsPassword && (task!=='pair' || backup)">{{task==='import'?'备份的主密码':'当前主密码'}}
     <span class="security-secret-field">
      <Input v-model="password" label="主密码" :type="showPassword ? 'text' : 'password'" autocomplete="current-password" spellcheck="false" :disabled="showBusy"/>
      <PasswordVisibilityButton class="security-secret-toggle" :aria-label="showPassword ? '隐藏主密码' : '显示主密码'" :aria-pressed="showPassword" :disabled="showBusy" @click="showPassword = !showPassword">
       <EyeOff v-if="showPassword" aria-hidden="true"/><Eye v-else aria-hidden="true"/>
      </PasswordVisibilityButton>
     </span>
    </label>
    <div class="db-buttons db-footer">
     <Button @click="cancel">取消</Button>
     <Button type="submit" variant="primary" :disabled="showBusy || !canSubmit">{{showBusy?'处理中…':task==='pair'?'启用 YubiKey':'验证并导入'}}</Button>
    </div>
   </form>
  </component>
 </div>
</template>
<style scoped>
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
.import-form .import-warning{display:flex;align-items:baseline;gap:9px;color:var(--dialog-foreground);font-size:12px}
.import-warning svg{align-self:flex-start;width:16px;height:16px;margin-top:1px;color:var(--warning)}
.import-form .db-footer{padding-top:3px;gap:10px}
.import-form .primary:disabled{background:var(--control-background);color:var(--muted-foreground);border-color:var(--border);opacity:1;filter:none}
</style>
<style>
.dialog-content:has(.import-form){
 width:min(506px,calc(100vw - 32px));
 border-radius:12px;
 background:linear-gradient(155deg,var(--card),var(--dialog-background));
}
.dialog-content:has(.import-form) .dialog-header{align-items:center;background:transparent;padding:20px 24px}
.dialog-content:has(.import-form) .dialog-body{padding-bottom:20px}
</style>
