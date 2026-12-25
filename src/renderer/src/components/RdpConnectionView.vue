<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { Host } from '../../../shared/model'
import type { SaveConnection } from '../connectionSetup'
import { securityState } from '../security'
import { prepareRdpHost, suggestRdpPort } from '../rdpConnection'
import type { RdpPrototypeApi } from '../../../../prototypes/rdp/renderer/model'
import RdpSurface from '../../../../prototypes/rdp/renderer/App.vue'
import '../../../../prototypes/rdp/renderer/styles.css'
import Input from './ui/Input.vue'
import PasswordVisibilityButton from './ui/PasswordVisibilityButton.vue'
import Button from './ui/Button.vue'
import Dialog from './ui/Dialog.vue'
import { Eye, EyeOff, Settings2, ArrowRight } from '@lucide/vue'
import { isMac } from '../platform'
import { isPresentedKeyError } from '../../../shared/security'
import { notify } from '../tips'
const props=defineProps<{host:Host;setupTarget:HTMLElement|null;active:boolean;visible:boolean;saveConnection?:SaveConnection}>()
const emit=defineEmits<{state:[state:import('../../../shared/ssh').SessionState];session:[id:string];close:[]}>()
const surface=ref<InstanceType<typeof RdpSurface>>(),saved=ref(false),useSaved=ref(false),remember=ref(false),reveal=ref(false),loading=ref(true)
const saveToLibrary=ref(props.host.id.startsWith('quick-'))
const api=window.termdesk?.rdp
const owned=new Set<string>()
const setupOpen=ref(false), newPort=ref(''), working=ref(false)
const sessionId=ref(''), connected=ref(false)
const canAuthorizeRdp=isMac&&Boolean(window.termdesk?.fido)
function afterKeyPrompt(id:string){
 const restore=surface.value?.captureInputFocus()
 const revision=lockRevision
 return async()=>{
  working.value=false
  await nextTick()
  if(!disposed&&revision===lockRevision&&!securityState.locked&&props.visible&&connected.value&&
     !working.value&&!setupOpen.value&&id===sessionId.value)restore?.()
 }
}
async function approveLogin(id:string){
 if(!canAuthorizeRdp||id!==sessionId.value||!connected.value||!props.visible||working.value||securityState.locked||disposed)return
 const finish=afterKeyPrompt(id)
 working.value=true
 try{await window.termdesk!.fido!.approveLogin(id)}
 catch(error){
  if(!disposed&&!securityState.locked&&!isPresentedKeyError(error))notify(error instanceof Error?error.message:'远程登录授权失败','error')
 }finally{await finish()}
}
async function respondToPublicKeyRequest(id:string){
 if(!canAuthorizeRdp||!id||id!==sessionId.value||!connected.value||!props.visible||working.value||securityState.locked||disposed||!window.termdesk?.fido)return
 const finish=afterKeyPrompt(id)
 working.value=true
 try{
  await window.termdesk.fido.manage('read',id)
  if(!disposed&&!securityState.locked&&sessionId.value===id)notify('SSH 公钥已提交，请在 Windows 中查看')
 }catch(error){
  if(!disposed&&!securityState.locked&&!isPresentedKeyError(error))notify(error instanceof Error?error.message:'无法发送 SSH 公钥','error')
 }finally{await finish()}
}
const portError=computed(()=>{
 const port=Number(newPort.value)
 if(!/^\d+$/.test(newPort.value)||!Number.isInteger(port)||port<1||port>65535)return '请输入 1 到 65535 之间的整数'
 return port===props.host.port?'新端口与当前连接端口相同':''
})
function openSetup(){
 if(!connected.value||!props.visible)return
 newPort.value=String(suggestRdpPort(props.host.port))
 setupOpen.value=true
}
function session(id:string){sessionId.value=id;emit('session',id)}
watch([sessionId,connected,()=>props.visible],()=>{setupOpen.value=false})
async function changePassword(){
 const id=sessionId.value
 setupOpen.value=false
 await nextTick()
 if(id===sessionId.value && connected.value && props.visible && !securityState.locked)
  await surface.value?.windowsSecurity(id)
}
async function submitPort(delivery:'send'|'save'){
 if(!api||!connected.value||!props.visible||working.value||portError.value)return
 const id=sessionId.value
 working.value=true
 try{
  if(await api.portScript(id,Number(newPort.value),delivery) && id===sessionId.value){
   setupOpen.value=false
   notify(delivery==='save'?'端口脚本已保存，请在远程 Windows 上以管理员身份运行。':'已请求在远端粘贴端口脚本。收到后请以管理员身份运行。')
  }
 }catch(error){notify(error instanceof Error?error.message:'无法生成或发送端口脚本','error')}
 finally{working.value=false}
}

let disposed=false, lockRevision=0
watch(()=>securityState.locked, locked=>{if(locked){lockRevision++;reveal.value=false}}, {flush:'sync'})
const bridge:RdpPrototypeApi|undefined=api?{
 ...api,
 onEvent:listener=>api.onEvent(event=>{
  if(event.type==='login-request'){
   if(!setupOpen.value)void approveLogin(event.id)
   return
  }
  if(event.type==='public-key-request'){
   if(!setupOpen.value)void respondToPublicKeyRequest(event.id)
   return
  }
  listener(event)
 }),
 async connect(request){
  if(loading.value)throw new Error('正在读取凭据，请稍后连接')
  if(!(props.visible||props.setupTarget)||disposed)throw new Error('连接视图已关闭')
  const revision=lockRevision
  const host=await prepareRdpHost(props.host,saveToLibrary.value,props.saveConnection)
  if(!(props.visible||props.setupTarget)||disposed)throw new Error('连接视图已关闭')
  if(securityState.locked||revision!==lockRevision)throw new Error('工作区已锁定，请重新连接')
  const pending=api.connect({host:JSON.parse(JSON.stringify(host)),width:request.width,height:request.height,...(useSaved.value?{useSaved:true}:{password:request.password,remember:remember.value})})
  request.password=''
  const result=await pending
  if(disposed){await api.close(result.id);throw new Error('连接视图已关闭')}
  owned.add(result.id);return result
 },
 // Hidden surfaces must never deactivate a different surface's selected session.
 // Authentication also selects the session for its certificate prompt. Bounds
 // below still require the independent desktop tab to be visible.
 activate:id=>id&&(props.visible||props.setupTarget)?api.activate(id):Promise.resolve(),
 close:id=>{owned.delete(id);return api.close(id)},
 bounds:input=>api.bounds({...input,visible:input.visible&&props.visible,focused:input.focused&&props.visible}),
 suspend:async()=>{},
}:undefined
const target=computed(()=>({...props.host}))
function state(value:string){
 if(value==='closed'||value==='error'||value==='certificate-required')owned.delete(sessionId.value)
 connected.value=value==='connected';reveal.value=false
 emit('state',value==='certificate-required'?'error':value as import('../../../shared/ssh').SessionState)
}
watch(()=>props.setupTarget,target=>{if(!target&&!props.visible)reveal.value=false})
watch(()=>props.visible,value=>{
 if(!value){
  reveal.value=false
  // Hide owned HWNDs immediately; do not wait for the surface's next RAF or
  // deactivate another RDP component's selected session.
  for(const id of owned){void api?.releaseInput(id).catch(()=>{});void api?.bounds({id,rect:{x:0,y:0,width:1,height:1},visible:false,focused:false}).catch(()=>{})}
 }
},{flush:'sync'})
async function connectWithSavedPassword(reconnect:boolean){
 if(reconnect&&(loading.value||connected.value||securityState.locked||disposed))return
 const revision=lockRevision, host=props.host
 loading.value=true
 try{
  // A password may have been saved, changed or unbound since this tab opened.
  const credential=await window.termdesk?.vault.forHost(JSON.parse(JSON.stringify(host)))
  if(disposed||securityState.locked||revision!==lockRevision||props.host!==host)return
  saved.value=credential?.kind==='password'
  useSaved.value=saved.value
  if(!(props.visible||props.setupTarget))return
  if(!saved.value){
   if(reconnect){remember.value=false;surface.value?.openForm()}
   return
  }
  if(!reconnect&&host.id.startsWith('quick-'))return
  loading.value=false
  await surface.value?.connect()
 }
 catch(error){if(!disposed&&revision===lockRevision)notify(error instanceof Error?error.message:'无法读取已保存凭据','error')}
 finally{loading.value=false}
}
onMounted(()=>connectWithSavedPassword(false))
onBeforeUnmount(()=>{disposed=true;for(const id of owned)void api?.close(id).catch(()=>{});owned.clear()})
defineExpose({showConnectionDetails:()=>surface.value?.showConnectionDetails(),showSftpConnection:()=>{},focusTerminal:()=>surface.value?.focusTerminal()||false})
</script>
<template>
<RdpSurface ref="surface" embedded :setup-target="setupTarget" :target="target" :bridge="bridge" :visible="visible" :covered="setupOpen" @toolbar-hidden="setupOpen=false" @state="state" @session="session" @reconnect="connectWithSavedPassword(true)" @close="emit('close')">
 <template #access-tools="{ready}">
  <Button variant="ghost" :disabled="!ready||working" @click="openSetup"><Settings2/>登录设置</Button>
 </template>
 <template #authentication="{form}">
  <p v-if="loading" role="status">正在读取凭据…</p>
  <label v-if="saveConnection&&host.id.startsWith('quick-')" class="rdp-choice"><input v-model="saveToLibrary" type="checkbox" :disabled="loading"/>保存主机到主机库</label>
  <label v-if="saved" class="rdp-choice"><input v-model="useSaved" type="checkbox"/>使用已保存密码</label>
  <template v-if="!useSaved">
   <label>密码<div class="rdp-password"><Input v-model="form.password" label="RDP 密码" :type="reveal?'text':'password'" maxlength="4096" autocomplete="off" :disabled="loading"/><PasswordVisibilityButton :aria-label="reveal?'隐藏密码':'显示密码'" @click="reveal=!reveal"><EyeOff v-if="reveal"/><Eye v-else/></PasswordVisibilityButton></div></label>
   <label class="rdp-choice"><input v-model="remember" type="checkbox" :disabled="loading"/>保存密码</label>
  </template>
 </template>
</RdpSurface>
<Dialog v-model:open="setupOpen" title="修改登录设置" :busy="working">
 <div class="rdp-settings">
  <section>
   <h3>当前账户密码</h3>
   <p>{{host.domain ? host.domain+'\\' : ''}}{{host.username}} · 在 Windows 安全界面选择「更改密码」。如已保存密码，改完后请更新 TermDesk 中的凭据。</p>
   <Button :disabled="working" @click="changePassword">修改当前账户密码</Button>
  </section>
  <section>
   <h3>远程桌面端口</h3>
   <div class="rdp-ports">
    <label>当前连接端口<Input :model-value="String(host.port)" label="当前连接端口" readonly/></label>
    <ArrowRight aria-hidden="true"/>
    <label>新监听端口<Input v-model="newPort" type="number" min="1" max="65535" label="新监听端口" :aria-invalid="!!portError" :disabled="working"/></label>
   </div>
   <small v-if="portError" role="alert">{{portError}}</small>
   <p>先在防火墙和云安全组放行新端口，再在远端以管理员身份运行脚本。重启 Windows 生效后，请更新主机库中的连接端口。</p>
  </section>
 </div>
 <template #footer>
  <Button :disabled="working" @click="setupOpen=false">关闭</Button>
  <Button :disabled="working||!!portError" @click="submitPort('save')">保存端口脚本</Button>
  <Button variant="primary" :disabled="working||!!portError" @click="submitPort('send')">发送端口脚本</Button>
 </template>
</Dialog>
</template>
<style scoped>
.rdp-settings,.rdp-settings section,.rdp-ports label{display:grid;gap:8px}.rdp-settings{gap:20px}.rdp-settings section+section{border-top:1px solid var(--border);padding-top:16px}
.rdp-settings h3,.rdp-settings p{margin:0}.rdp-settings h3{font-size:14px}.rdp-settings p{color:var(--muted-foreground);font-size:12px;line-height:1.5}.rdp-settings section>.button{justify-self:start}.rdp-settings small{color:var(--destructive)}
.rdp-ports{display:grid;grid-template-columns:minmax(0,1fr) auto minmax(0,1fr);align-items:end;gap:12px}.rdp-ports>svg{width:16px;margin-bottom:12px;color:var(--muted-foreground)}
.rdp-choice{flex-direction:row!important;align-items:center;gap:8px!important}.rdp-choice input{accent-color:var(--primary)}
.rdp-password{position:relative;display:flex;align-items:center}.rdp-password>.input{padding-right:44px}.rdp-password>.button{position:absolute;right:1px;width:38px;height:38px;min-height:38px;padding:0}.rdp-password svg{width:16px;height:16px}
</style>
