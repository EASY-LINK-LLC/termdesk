<script setup lang="ts">
import {nextTick,onActivated,onBeforeUnmount,onDeactivated,ref,shallowRef,watch} from 'vue'
import Guacamole from 'guacamole-common-js'
import {ClipboardCopy,ClipboardPaste,Download,PlugZap,Upload,X} from '@lucide/vue'
import type {TeamRdpPolicy} from '../../../shared/team'
import {securityState} from '../security'
import {teamConnection} from '../teamConnection'
import {uploadToDrive} from '../../../shared/teamUpload'
import {reportTeamError,teamBytes} from '../teamView'
import {notify} from '../tips'
import Button from './ui/Button.vue'

import type {TakeLocalInput} from '../../../shared/team'
const props=defineProps<{takeLocal?:TakeLocalInput;grantId:string;active:boolean}>()
const emit=defineEmits<{renew:[]}>()
const api=window.termdesk!.team!
const viewport=ref<HTMLDivElement>(),chooser=ref<HTMLInputElement>(),policy=ref<TeamRdpPolicy>()
const clip=shallowRef<string>(),pending=shallowRef<{name:string;mime:string;data:Uint8Array}>()
const sending=ref(false),saving=ref(false),ready=ref(false),progress=ref(0)
const maxFile=32*1024*1024,maxText=64*1024
let client:Guacamole.Client|undefined,keyboard:Guacamole.Keyboard|undefined,mouse:Guacamole.Mouse|undefined
let observer:ResizeObserver|undefined,parser:Guacamole.Parser|undefined,decoder:TextDecoder|undefined
let visible=true,releasing=false,receivingFile=false,receivingText=false,uploadTimer:ReturnType<typeof setTimeout>
let frameTimer:ReturnType<typeof setTimeout>
let closingUpload:string|undefined
const {id,state,reason,connect,close,fail}=teamConnection(props,{
  prepare:setup,reset,interrupted:()=>saving.value||sending.value,
  receive(e){
    if(e.type==='rdp-policy')policy.value=e.policy
    if(e.type==='rdp'){
      if(!policy.value||!parser||!decoder)throw Error('未能确认桌面授权')
      try{parser.receive(decoder.decode(e.data,{stream:true}))}
      catch{throw Error('无法解码桌面数据，连接已关闭')}
    }
  }
})
function active(){return visible&&props.active&&!securityState.locked&&!!id.value}
function scale(){
  const display=client?.getDisplay(),box=viewport.value
  if(!display||!box?.clientWidth||!box.clientHeight||!display.getWidth()||!display.getHeight())return
  display.scale(Math.min(box.clientWidth/display.getWidth(),box.clientHeight/display.getHeight(),1))
}
function release(){
  keyboard?.reset()
  // Guacamole fires synchronous mouseup events on reset. Release held
  // buttons even if the old tab has already lost focus.
  releasing=true
  try{mouse?.reset()}finally{releasing=false}
}
function reset(){
  clearTimeout(uploadTimer)
  closingUpload=undefined
  clearTimeout(frameTimer)
  observer?.disconnect()
  if(pending.value)pending.value.data.fill(0)
  pending.value=clip.value=policy.value=undefined
  receivingFile=receivingText=ready.value=sending.value=saving.value=false
  progress.value=0
  const previous=client
  client=parser=decoder=keyboard=mouse=undefined
  previous?.disconnect()
  viewport.value?.replaceChildren()
}
function rejectStream(stream:Guacamole.InputStream){
  stream.sendAck('Denied',Guacamole.Status.Code.CLIENT_FORBIDDEN)
}
function inbound(attempt:string,stream:Guacamole.InputStream,mime:string,name?:string){
  const file=name!==undefined
  if(file){
    if(!name||receivingFile||pending.value||!(policy.value?.files||policy.value?.devices&&mime==='application/pdf'))return rejectStream(stream)
    receivingFile=true
  }else{
    if(!policy.value?.clipboard||mime!=='text/plain'||receivingText)return rejectStream(stream)
    receivingText=true
    clip.value=undefined
  }
  const chunks:Uint8Array[]=[]
  let bytes=0
  stream.onblob=data=>{
    if(attempt!==id.value)return
    const raw=atob(data)
    bytes+=raw.length
    if(bytes>(file?maxFile:maxText))throw Error('桌面传输超出限制')
    chunks.push(Uint8Array.from(raw,c=>c.charCodeAt(0)))
    stream.sendAck('OK',Guacamole.Status.Code.SUCCESS)
  }
  stream.onend=()=>{
    if(attempt!==id.value)return
    const data=new Uint8Array(bytes)
    let offset=0
    for(const chunk of chunks){data.set(chunk,offset);offset+=chunk.length;chunk.fill(0)}
    if(file){
      receivingFile=false
      pending.value={name,mime,data}
    }else{
      receivingText=false
      clip.value=new TextDecoder('utf-8',{fatal:true}).decode(data)
      data.fill(0)
    }
  }
}
function setup(){
  const attempt=id.value
  const box=viewport.value!
  // The gateway has already negotiated RDP and guacd. Only decoded display
  // instructions and whitelisted input cross the ticket-bound SSH subsystem.
  class GatewayTunnel extends Guacamole.Tunnel {}
  const tunnel=new GatewayTunnel()
  tunnel.connect=()=>{tunnel.state=Guacamole.Tunnel.State.OPEN}
  tunnel.disconnect=()=>{tunnel.state=Guacamole.Tunnel.State.CLOSED}
  tunnel.sendMessage=(opcode:string,...args:unknown[])=>{
    if(id.value!==attempt||opcode==='nop')return
    void api.rdp(attempt,[opcode,...args.map(String)]).catch(error=>fail(attempt,error))
  }
  const guac=client=new Guacamole.Client(tunnel)
  decoder=new TextDecoder('utf-8',{fatal:true})
  parser=new Guacamole.Parser()
  parser.oninstruction=(opcode,args)=>{
    if(id.value!==attempt)return
    // Guacamole releases the output stream index immediately on sendEnd.
    // Reserve it locally until guacd confirms that the file was closed.
    if(opcode==='ack'&&closingUpload!==undefined&&args[0]===closingUpload){
      closingUpload=undefined
      if(args[2]!=='0'){fail(attempt,Error('桌面上传中断，请核对远端文件'));return}
      clearTimeout(uploadTimer)
      sending.value=false
      notify('已提交桌面文件，请在远端驱动器核对')
      return
    }
    if(opcode==='size'){
      const width=Number(args[1]),height=Number(args[2])
      if(!Number.isInteger(width)||!Number.isInteger(height)||width<0||height<0||width>8192||height>8192||width*height>16800000)throw Error()
    }
    tunnel.oninstruction?.(opcode,args)
  }
  const display=guac.getDisplay()
  const node=display.getElement()
  box.replaceChildren(node)
  node.tabIndex=0
  node.setAttribute('aria-label','远程桌面输入区域')
  node.addEventListener('blur',release)
  display.onresize=scale
  observer=new ResizeObserver(scale)
  observer.observe(box)
  const keys=keyboard=new Guacamole.Keyboard(node)
  keys.onkeydown=sym=>{
    if(!active()||!ready.value||document.activeElement!==node)return true
    guac.sendKeyEvent(1,sym)
    return false
  }
  keys.onkeyup=sym=>{if(id.value===attempt)guac.sendKeyEvent(0,sym)}
  const pointer=mouse=new Guacamole.Mouse(node)
  pointer.onEach(['mousemove','mousedown','mouseup'],event=>{
    if(id.value!==attempt||!ready.value||!active()&&!(releasing&&event.type==='mouseup'))return
    const input=event as Guacamole.Mouse.Event
    input.preventDefault()
    if(event.type==='mousedown')node.focus({preventScroll:true})
    const m=input.state
    const s=display.getScale()
    const x=Math.min(display.getWidth()-1,Math.max(0,Math.floor(m.x/s)))
    const y=Math.min(display.getHeight()-1,Math.max(0,Math.floor(m.y/s)))
    if(x>=0&&y>=0)guac.sendMouseState(new Guacamole.Mouse.State(x,y,m.left,m.middle,m.right,m.up,m.down))
  })
  guac.onclipboard=(stream,mime)=>inbound(attempt,stream,mime)
  guac.onfile=(stream,mime,name)=>inbound(attempt,stream,mime,name)
  guac.onerror=()=>fail(attempt,Error('远程桌面服务拒绝请求，请核对会话记录'))
  guac.onstatechange=s=>{
    if(id.value!==attempt)return
    if(s===Guacamole.Client.State.DISCONNECTED)close()
    if(s===Guacamole.Client.State.CONNECTED){ready.value=true;clearTimeout(frameTimer);scale()}
  }
  frameTimer=setTimeout(()=>fail(attempt,Error('远程桌面首帧超时，请核对目标身份和会话记录')),45000)
  guac.connect('')
}
async function transferText(toRemote:boolean){
  const attempt=id.value
  if(!attempt||!policy.value?.clipboard||!ready.value||!active())return
  try{
    if(toRemote){
      const text=await navigator.clipboard.readText()
      if(id.value!==attempt||!active()||!client||sending.value)return
      if(!text||new TextEncoder().encode(text).length>maxText){notify('剪贴板应为 1 至 65536 字节的纯文本','error');return}
      const writer=new Guacamole.StringWriter(client.createClipboardStream('text/plain'))
      writer.sendText(text)
      writer.sendEnd()
      notify('已提交剪贴板文本')
    }else if(clip.value!==undefined){
      await navigator.clipboard.writeText(clip.value)
      if(id.value===attempt)notify('远端文本已复制到本机')
    }
  }catch{notify('无法使用剪贴板，请检查系统权限和连接状态','error')}
}
function upload(){
  const file=chooser.value?.files?.[0],attempt=id.value
  if(chooser.value)chooser.value.value=''
  if(!file||!active()||sending.value||!policy.value?.files||!ready.value||!client)return
  if(!file.size||file.size>maxFile||new TextEncoder().encode(file.name).length>255||/[\/\\\p{Cc}\p{Cf}<>:"|?*]|[. ]$/u.test(file.name)){
    notify('请选择名称有效且大小在 1 字节至 32 MiB 的文件','error')
    return
  }
  sending.value=true
  progress.value=0
  const stream=client.createFileStream('application/octet-stream',file.name)
  const abort=()=>fail(attempt,Error('桌面上传中断，请核对远端文件'))
  function timeout(){clearTimeout(uploadTimer);uploadTimer=setTimeout(abort,30000)}
  timeout()
  uploadToDrive(new Guacamole.ArrayBufferWriter(stream),file,{
    active:()=>attempt===id.value&&sending.value,
    progress:bytes=>{progress.value=bytes/file.size;timeout()},
    fail:abort,
    complete(){closingUpload=String(stream.index)}
  })
}
async function save(){
  const attempt=id.value,file=pending.value
  if(!active()||saving.value||!file)return
  saving.value=true
  try{
    const saved=await api.saveDesktopFile(attempt,file.name,file.mime,file.data)
    if(saved&&id.value===attempt){discard();notify('已保存桌面文件')}
  }catch(error){if(id.value===attempt)reportTeamError(error)}
  finally{if(id.value===attempt)saving.value=false}
}
function discard(){pending.value?.data.fill(0);pending.value=undefined}
watch(()=>props.active,v=>{if(!v)release();else void nextTick(scale)})
onDeactivated(()=>{release();visible=false})
onActivated(()=>{visible=true;void nextTick(scale)})
window.addEventListener('blur',release)
onBeforeUnmount(()=>window.removeEventListener('blur',release))
</script>
<template>
  <section class="team-rdp" aria-label="团队远程桌面">
    <div v-if="state==='closed'" class="bar">
      <span>{{reason}}</span>
      <Button v-if="takeLocal" size="sm" @click="emit('renew')"><PlugZap/>重新选择凭据</Button>
      <Button v-else size="sm" @click="connect"><PlugZap/>重新连接</Button>
    </div>
    <div v-else class="bar">
      <strong>RDP</strong>
      <span v-if="!ready">{{state==='connecting'?'正在核对桌面策略…':'等待远程桌面首帧…'}}</span>
      <template v-if="ready&&policy">
        <template v-if="policy.clipboard">
          <Button size="sm" :disabled="sending" @click="transferText(true)"><ClipboardPaste/>发送本机文本</Button>
          <Button size="sm" :disabled="clip===undefined" @click="transferText(false)"><ClipboardCopy/>复制远端文本</Button>
        </template>
        <span v-else>剪贴板已禁用</span>
        <template v-if="policy.files">
          <input type="file" hidden ref="chooser" @change="upload"/>
          <Button size="sm" :disabled="sending" @click="chooser?.click()"><Upload/>上传文件</Button>
          <progress v-if="sending" :value="progress" max="1" aria-label="桌面上传进度"/>
        </template>
        <span v-else>文件已禁用</span>
        <span>{{policy.devices?'PDF 打印已启用':'设备已禁用'}}</span>
      </template>
      <Button size="sm" @click="close()"><X/>断开连接</Button>
    </div>
    <div v-if="pending" class="bar">
      <span>收到 {{pending.name}} · {{teamBytes(pending.data.length)}}</span>
      <Button size="sm" :disabled="saving" @click="save"><Download/>另存为</Button>
      <Button size="sm" :disabled="saving" @click="discard">丢弃</Button>
    </div>
    <div ref="viewport" class="viewport" @contextmenu.prevent/>
  </section>
</template>
<style scoped>
.team-rdp{display:flex;flex-direction:column;min-height:0;flex:1}
.bar{display:flex;gap:10px;align-items:center;flex-wrap:wrap;padding:10px 16px;border-bottom:1px solid var(--border)}
.bar span{color:var(--muted-foreground);overflow-wrap:anywhere}
.bar button:last-child{margin-left:auto}
.viewport{flex:1;min-height:0;overflow:hidden;display:flex;align-items:center;justify-content:center;background:#101317}
.viewport :deep(> div){flex-shrink:0}
</style>
