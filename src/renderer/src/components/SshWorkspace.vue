<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import type { Host } from '../../../shared/model'
import type { SessionState } from '../../../shared/ssh'
import { jumpName, type JumpTarget } from '../../../shared/sshJump'
import type { FirewallTemplate } from '../../../shared/operations'
import type { GroupRow } from '../../../shared/hostGroups'
import type { SaveConnection } from '../connectionSetup'
import { notify } from '../tips'
import ConnectionView from './ConnectionView.vue'

const props=defineProps<{
 host:Host; hosts:Host[]; active:boolean; visible:boolean; vaultRevision:number
 firewallTemplates:FirewallTemplate[]; groups:GroupRow[]; initialCredentialId?:string; saveConnection?:SaveConnection
}>()
const emit=defineEmits<{
 state:[state:SessionState]; session:[id:string]; route:[host?:Host]; close:[]; focus:[]; output:[]
 host:[host:Host]; protocol:[host:Host]; initialized:[host:Host]; openAccount:[host:Host,credentialId?:string]
 directory:[path:string]; file:[path:string]; configFile:[path:string]
}>()
interface Frame {
 key:string; host:Host; session:string; state:SessionState; via?:string; route?:string
 initialCredentialId?:string; manual?:boolean
}
const frames=ref<Frame[]>([{key:'root',host:props.host,session:'',state:'idle',initialCredentialId:props.initialCredentialId}])
const current=computed(()=>frames.value[frames.value.length-1])
const views=new Map<string,InstanceType<typeof ConnectionView>>()
function register(key:string,instance:unknown){
 if(instance)views.set(key,instance as InstanceType<typeof ConnectionView>)
 else views.delete(key)
}
watch(()=>props.host,host=>{frames.value[0].host=host})
function focusTerminal(){return views.get(current.value.key)?.focusTerminal()??false}
function showConnectionDetails(){views.get(current.value.key)?.showConnectionDetails()}
defineExpose({focusTerminal,showConnectionDetails,showSftpConnection:()=>views.get(current.value.key)?.showSftpConnection()})
const path=computed(()=>frames.value.map(f=>f.via?jumpName(f.host):f.host.name).join(' → '))
let retryManually=''
function activate(){
 const f=current.value
 emit('route',f.via?f.host:undefined)
 emit('session',f.session)
 emit('state',f.state)
 void nextTick(focusTerminal)
}
function back(frame:Frame){
 const index=frames.value.indexOf(frame)
 if(index===0){emit('close');return}
 if(index<0)return
 frames.value.splice(index)
 activate()
}
function stateChanged(frame:Frame,state:SessionState,message:string){
 const i=frames.value.indexOf(frame)
 if(i<0)return
 frame.state=state
 if(state==='closed'||state==='error'){
   if(i===0){frames.value.splice(1);emit('route');emit('session',frame.session);emit('state',state);return}
   if(state==='error'){
     retryManually=frame.route+':'+jumpName(frame.host)
     notify(jumpName(frame.host)+' · '+message,'error')
   }
   back(frame)
   return
 }
 if(frame!==current.value)return
 if(state==='connected')activate()
 else if(!frame.via)emit('state',state)
}
function sessionChanged(frame:Frame,id:string){
 frame.session=id
 if(!frame.via&&frame===current.value)emit('session',id)
}
function hostChanged(frame:Frame,host:Host){
 frame.host=frame.via&&host.id.startsWith('quick-')?{...host,name:jumpName(host)}:host
 if(!frame.via)emit('host',host)
 else if(frame===current.value&&frame.state==='connected')emit('route',frame.host)
}
function push(frame:Frame,target:JumpTarget,route:string,via=frame.session,credentialId?:string){
 if(frame!==current.value||frame.state!=='connected'||!via)return
 const prefix='jump-'+route+'-'
 const saved=props.hosts.find(h=>h.id.startsWith(prefix)&&h.address.toLowerCase()===target.address.toLowerCase()&&h.port===target.port&&h.username===target.username)
 const key=crypto.randomUUID()
 const host:Host=saved&&!credentialId?{...saved}:{...target,id:'quick-'+prefix+key,name:jumpName(target),auth:credentialId?'key':'password',group:'',tags:[],favorite:false,note:'',protocol:'ssh'}
 const manual=retryManually===route+':'+jumpName(target)
 retryManually=''
 frames.value.push({key,via,route,host,manual,initialCredentialId:credentialId,session:'',state:'idle'})
}
function openAccount(frame:Frame,host:Host,id?:string){
 if(!frame.via)emit('openAccount',host,id)
 else push(frame,host,frame.route!,frame.via,id)
}
</script>
<template>
 <section class="live-session ssh-stack" aria-label="SSH 会话">
  <div class="jump-path" v-if="current.via">
   <span :title="path" dir="rtl"><bdi>{{path}}</bdi></span>
   <button type="button" @click="back(current)">返回上一台</button>
  </div>
  <ConnectionView v-for="frame in frames" :key="frame.key" v-show="frame===current" :ref="view=>register(frame.key,view)"
   :active="active && frame===current" :visible="visible && frame===current" :via="frame.via" :manual-jump="frame.manual"
   :initial-credential-id="frame.initialCredentialId" :host="frame.host" :groups="groups" :firewall-templates="firewallTemplates"
   :save-connection="frame.via?undefined:saveConnection" :vault-revision="vaultRevision"
   @jump="(target,route)=>push(frame,target,route)" @state="(state,msg)=>stateChanged(frame,state,msg)" @session="sessionChanged(frame,$event)"
   @host="hostChanged(frame,$event)" @initialized="!frame.via && emit('initialized',$event)" @protocol="!frame.via && emit('protocol',$event)"
   @open-account="(host,id)=>openAccount(frame,host,id)" @focus="frame===current&&emit('focus')" @close="back(frame)"
   @output="frame===current&&emit('output')" @file="frame===current&&emit('file',$event)" @directory="frame===current&&emit('directory',$event)"
   @config-file="frame===current&&emit('configFile',$event)"/>
 </section>
</template>
<style scoped>
.ssh-stack{display:flex;flex-direction:column;min-height:0}
.ssh-stack>.live-session{flex:1;min-height:0;width:100%}
.jump-path{display:flex;align-items:center;gap:14px;min-height:30px;padding:0 12px;font-size:12px;color:var(--muted-foreground);background:var(--surface);border-bottom:1px solid var(--border)}
.jump-path span{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;text-align:left}
.jump-path button{background:none;border:0;color:var(--primary);cursor:pointer;font:inherit}
</style>
