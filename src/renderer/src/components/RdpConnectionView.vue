<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { Host } from '../../../shared/model'
import type { SaveConnection } from '../connectionSetup'
import { securityState } from '../security'
import { prepareRdpHost } from '../rdpConnection'
import type { RdpPrototypeApi } from '../../../../prototypes/rdp/renderer/model'
import RdpSurface from '../../../../prototypes/rdp/renderer/App.vue'
import '../../../../prototypes/rdp/renderer/styles.css'
import Input from './ui/Input.vue'
import PasswordVisibilityButton from './ui/PasswordVisibilityButton.vue'
import { Eye, EyeOff } from '@lucide/vue'
import { notify } from '../tips'
const props=defineProps<{host:Host;setupTarget:HTMLElement|null;active:boolean;visible:boolean;saveConnection?:SaveConnection}>()
const emit=defineEmits<{state:[state:import('../../../shared/ssh').SessionState];session:[id:string];close:[]}>()
const surface=ref<InstanceType<typeof RdpSurface>>(),saved=ref(false),useSaved=ref(false),remember=ref(false),reveal=ref(false),loading=ref(true)
const saveToLibrary=ref(props.host.id.startsWith('quick-'))
const api=window.termdesk?.rdp
const owned=new Set<string>()
let disposed=false, lockRevision=0
watch(()=>securityState.locked, locked=>{if(locked){lockRevision++;reveal.value=false}}, {flush:'sync'})
const bridge:RdpPrototypeApi|undefined=api?{
 ...api,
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
 bounds:input=>api.bounds({...input,visible:input.visible&&props.visible,focused:input.focused&&props.visible}),
 suspend:async()=>{},
}:undefined
const target=computed(()=>({...props.host}))
function state(value:string){reveal.value=false;emit('state',value==='certificate-required'?'error':value as import('../../../shared/ssh').SessionState)}
watch(()=>props.setupTarget,target=>{if(!target&&!props.visible)reveal.value=false})
watch(()=>props.visible,value=>{
 if(!value){
  reveal.value=false
  // Hide owned HWNDs immediately; do not wait for the surface's next RAF or
  // deactivate another RDP component's selected session.
  for(const id of owned){void api?.releaseInput(id).catch(()=>{});void api?.bounds({id,rect:{x:0,y:0,width:1,height:1},visible:false,focused:false}).catch(()=>{})}
 }
},{flush:'sync'})
onMounted(async()=>{
 try{saved.value=Boolean(await window.termdesk?.vault.forHost(JSON.parse(JSON.stringify(props.host))));useSaved.value=saved.value}
 catch(error){notify(error instanceof Error?error.message:'无法读取已保存凭据','error')}
 finally{if(!disposed){loading.value=false;if(saved.value&&(props.visible||props.setupTarget)&&!props.host.id.startsWith('quick-'))await surface.value?.connect()}}
})
onBeforeUnmount(()=>{disposed=true;for(const id of owned)void api?.close(id).catch(()=>{});owned.clear()})
defineExpose({showConnectionDetails:()=>surface.value?.showConnectionDetails(),showSftpConnection:()=>{},focusTerminal:()=>surface.value?.focusTerminal()||false})
</script>
<template>
<RdpSurface ref="surface" embedded :setup-target="setupTarget" :target="target" :bridge="bridge" :visible="visible" @state="state" @session="emit('session',$event)" @close="emit('close')">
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
</template>
<style scoped>
.rdp-choice{flex-direction:row!important;align-items:center;gap:8px!important}.rdp-choice input{accent-color:var(--primary)}
.rdp-password{position:relative;display:flex;align-items:center}.rdp-password>.input{padding-right:44px}.rdp-password>.button{position:absolute;right:1px;width:38px;height:38px;min-height:38px;padding:0}.rdp-password svg{width:16px;height:16px}
</style>
