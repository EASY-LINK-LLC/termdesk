<script setup lang="ts">
import {nextTick,onActivated,onBeforeUnmount,onDeactivated,onMounted,ref,watch} from 'vue'
import {Terminal} from '@xterm/xterm'
import {CircleStop,KeyRound,LoaderCircle,RefreshCw,SquareTerminal} from '@lucide/vue'
import {FitAddon} from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import {teamCommands,type TeamCommand} from '../../../shared/team'
import {loadTerminalFonts,terminalPreferences,terminalRenderOptions,terminalThemes,terminalTypography} from '../terminalPreferences'
import {securityState} from '../security'
import Button from './ui/Button.vue'
import TeamTerminalTools from './TeamTerminalTools.vue'

import type {TakeLocalInput} from '../../../shared/team'
const props=defineProps<{takeLocal?:TakeLocalInput;active:boolean;host:string;grantId:string;command?:TeamCommand}>()
const emit=defineEmits<{renew:[];online:[value:boolean];output:[]}>()
const api=window.termdesk!.team!
const screen=ref<HTMLDivElement>(),state=ref<'connecting'|'connected'|'closed'>('connecting')
const reason=ref('')
const fit=new FitAddon()
const options=()=>({...terminalTypography,fontSize:terminalPreferences.value.fontSize,
  ...terminalRenderOptions(terminalThemes.find(t=>t.id===terminalPreferences.value.theme)||terminalThemes[0])})
let terminal:Terminal, observer:ResizeObserver, stop=()=>{}, id=''
const visible=ref(true),ready=ref(false)
function focus(){
  if(terminal&&visible.value&&props.active&&screen.value?.clientWidth&&screen.value.clientHeight){
    fit.fit()
    terminal.focus()
  }
}
defineExpose({focus})
watch(state,value=>emit('online',value==='connected'))
function close(){
  const closing=id
  id=''
  state.value='closed'
  if(closing)void api.close(closing).catch(()=>{})
}
function fail(attempt:string,error:unknown){
  if(attempt!==id)return
  close()
  reason.value=error instanceof Error?error.message.replace(/^Error invoking remote method '[^']+': Error: /,''):'团队连接失败'
}
async function connect(){
  if(id||securityState.locked)return
  state.value='connecting'
  reason.value=''
  const attempt=id=crypto.randomUUID()
  await nextTick()
  if(attempt!==id)return
  terminal.reset()
  terminal.clear()
  focus()
  try{
    await api.connect(attempt,props.grantId,terminal.cols,terminal.rows,props.takeLocal?.())
    if(attempt!==id)return
    state.value='connected'
    await api.resize(attempt,terminal.cols,terminal.rows)
    focus()
  }catch(error){fail(attempt,error)}
}
onMounted(async()=>{
  await loadTerminalFonts()
  if(!screen.value)return
  terminal=new Terminal({...options(),cursorBlink:!props.command,disableStdin:!!props.command,scrollback:5000})
  terminal.loadAddon(fit)
  terminal.open(screen.value!)
  ready.value=true
  observer=new ResizeObserver(()=>{if(visible.value&&props.active&&screen.value?.clientWidth)fit.fit()})
  observer.observe(screen.value!)
  terminal.onResize(({cols,rows})=>{
    const attempt=id
    if(state.value==='connected')void api.resize(attempt,cols,rows).catch(error=>fail(attempt,error))
  })
  terminal.onData(data=>{
    if(props.command||!visible.value||!props.active||securityState.locked||state.value!=='connected')return
    const attempt=id
    void api.write(attempt,data).catch(error=>fail(attempt,error))
  })
  stop=api.onEvent(event=>{
    if(event.type==='logout'||event.id!==id)return
    if(event.type==='data'){terminal.write(new Uint8Array(event.data));emit('output')}
    else if(event.type==='closed'){
      close()
      reason.value=props.command?'指定命令通道已关闭。请核对输出和会话记录。':
        '连接已关闭。'
    }
  })
  void connect()
})
onDeactivated(()=>visible.value=false)
onActivated(()=>{visible.value=true;void nextTick(focus)})
watch(()=>props.active,()=>void nextTick(focus))
watch(terminalPreferences,()=>{if(terminal){terminal.options=options();focus()}},{deep:true})
onBeforeUnmount(()=>{stop();close();observer?.disconnect();terminal?.dispose()})
</script>
<template>
  <section class="team-console">
    <div class="terminal-workspace">
      <div class="terminal-canvas">
        <div class="xterm-container" ref="screen"/>
      </div>
      <TeamTerminalTools v-if="ready" :terminal="terminal" :host="host" :active="active&&visible"
        :output-only="!!command" :session="state==='connected'?id:''"/>
    </div>
    <footer v-if="command||state!=='connected'" class="team-state">
      <div class="connection-status" role="status">
        <LoaderCircle v-if="state==='connecting'" class="spinner"/>
        <CircleStop v-else-if="state==='closed'"/>
        <SquareTerminal v-else/>
        <span v-if="command">{{teamCommands[command]}} · 仅显示输出</span>
        <span v-if="state==='connecting'">正在连接…</span>
        <span v-else-if="state==='closed'">{{reason}}</span>
      </div>
      <template v-if="state==='closed'">
        <Button v-if="takeLocal" size="sm" @click="emit('renew')"><KeyRound/>重新选择凭据</Button>
        <Button v-else size="sm" @click="connect"><RefreshCw/>{{command?'重新执行':'重新连接'}}</Button>
      </template>
    </footer>
  </section>
</template>
<style scoped>
.team-console{display:flex;flex-direction:column;flex:1;min-width:0;min-height:0;background:var(--terminal)}
.team-state,.connection-status{display:flex;align-items:center;gap:8px}
.team-state{padding:6px 14px;min-height:36px;max-height:40%;overflow:auto;justify-content:space-between;flex-wrap:wrap;border-top:1px solid var(--border);background:var(--surface);font-size:12px}
.connection-status{min-width:0;flex:1 1 210px;color:color-mix(in srgb,var(--foreground) 72%,var(--surface));overflow-wrap:anywhere;user-select:text}
.connection-status svg{flex:none;width:15px;height:15px}
.team-state .button{height:28px;gap:6px;padding:0 10px;margin-left:auto}
.team-state .button svg{width:14px;height:14px}
@media (prefers-reduced-motion:no-preference){
  .spinner{animation:rotate 1s linear infinite}
  @keyframes rotate{to{transform:rotate(360deg)}}
}
</style>
