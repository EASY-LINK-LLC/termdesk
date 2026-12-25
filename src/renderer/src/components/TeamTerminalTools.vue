<script setup lang="ts">
import {computed,nextTick,onBeforeUnmount,ref,watch} from 'vue'
import type {Terminal} from '@xterm/xterm'
import {SearchAddon} from '@xterm/addon-search'
import {Activity,Braces,History,PanelRightClose,PanelRightOpen,Search} from '@lucide/vue'
import {isTerminalSearchShortcut} from '../../../shared/window'
import {terminalPreferences,terminalThemes,terminalSearchDecorations} from '../terminalPreferences'
import {securityState} from '../security'
import {saveSnippet,snippetError} from '../snippets'
import {reportTeamError} from '../teamView'
import {notify} from '../tips'
import MachinePerformance from './operations/MachinePerformance.vue'
import ResizableSidebar from './ResizableSidebar.vue'
import SnippetsPanel from './SnippetsPanel.vue'
import TerminalHistoryPanel from './TerminalHistoryPanel.vue'
import TerminalSearchPanel from './TerminalSearchPanel.vue'
import Button from './ui/Button.vue'

const props=defineProps<{terminal:Terminal;session:string;active:boolean;host:string;outputOnly:boolean}>()
const tabs=[
  {id:'snippets',name:'命令片段',icon:Braces},
  {id:'search',name:'终端搜索',icon:Search},
  {id:'history',name:'命令历史',icon:History},
  {id:'performance',name:'机器性能',icon:Activity},
] as const
type Tool=typeof tabs[number]['id']
const available=computed(()=>props.outputOnly?tabs.filter(item=>item.id==='search'):tabs)
const tool=ref<Tool>(props.outputOnly?'search':'performance')
const open=ref(!props.outputOnly)
const active=computed(()=>props.active&&!securityState.locked)
const visible=computed(()=>active.value&&open.value)
const connected=computed(()=>!!props.session&&!props.outputOnly)
const term=props.terminal
const search=new SearchAddon({highlightLimit:1000})
term.loadAddon(search)
const query=ref(''),caseSensitive=ref(false),searchField=ref<InstanceType<typeof TerminalSearchPanel>>()
const result=ref({resultIndex:-1,resultCount:0})
search.onDidChangeResults(value=>{result.value=value})
function find(previous=false,incremental=false){
  if(!query.value){search.clearDecorations();result.value={resultIndex:-1,resultCount:0};return}
  const theme=terminalThemes.find(t=>t.id===terminalPreferences.value.theme)||terminalThemes[0]
  const options={caseSensitive:caseSensitive.value,incremental,decorations:terminalSearchDecorations(theme)}
  if(previous)search.findPrevious(query.value,options)
  else search.findNext(query.value,options)
}
watch([query,caseSensitive,()=>terminalPreferences.value.theme],()=>{search.clearDecorations();find(false,true)})
function focusSearch(){if(visible.value&&tool.value==='search')searchField.value?.focus()}
function choose(id:Tool){
  open.value=true
  tool.value=id
  if(id==='search')void nextTick(focusSearch)
}
function shortcut(event:KeyboardEvent){
  if(!active.value||!isTerminalSearchShortcut(event)||document.querySelector('[role="dialog"][data-state="open"]'))return
  event.preventDefault()
  choose('search')
}
term.attachCustomKeyEventHandler(event=>{
  if(!isTerminalSearchShortcut(event))return true
  if(event.type==='keydown')shortcut(event)
  return false
})
document.addEventListener('keydown',shortcut)
let disposed=false
onBeforeUnmount(()=>{disposed=true;document.removeEventListener('keydown',shortcut)})

const history=ref<string[]>([]),loading=ref(false),loaded=ref(false),saving=ref(false)
const filter=ref(''),expanded=ref(''),selectedSnippetId=ref('')
watch(()=>props.session,()=>{
  history.value=[];filter.value='';expanded.value='';selectedSnippetId.value=''
  loaded.value=false;loading.value=false;saving.value=false;query.value=''
})
async function refresh(){
  if(!connected.value||!visible.value||loading.value)return
  const session=props.session
  loading.value=true
  try{
    const items=await window.termdesk!.team!.history(session)
    if(disposed||session!==props.session)return
    history.value=items
    loaded.value=true
  }catch(error){
    if(!disposed&&session===props.session&&visible.value&&tool.value==='history')reportTeamError(error)
  }finally{if(session===props.session)loading.value=false}
}
watch([visible,tool,()=>props.session],()=>{
  if(tool.value==='history'&&!loaded.value)void refresh()
})
function paste(command:string){
  if(!connected.value||!visible.value||!command)return
  if(/[\r\n]/.test(command)&&!term.modes.bracketedPasteMode){
    notify('当前终端未开启括号粘贴，请逐行填入多行命令','error')
    return
  }
  const buffer=term.buffer.active
  const before=buffer.getLine(buffer.baseY+buffer.cursorY)?.translateToString(false,0,buffer.cursorX)
  term.paste(before&&!/\s$/.test(before)&&!/^\s/.test(command)?' '+command:command)
  term.focus()
}
async function save(command:string){
  if(!connected.value||!visible.value||saving.value)return
  const session=props.session
  saving.value=true
  try{
    const entry=await saveSnippet({name:command.trim().replace(/\s+/g,' ').slice(0,128)||'命令片段',command})
    if(!disposed&&session===props.session&&tool.value==='history'){
      selectedSnippetId.value=entry.id
      tool.value='snippets'
    }
  }catch(error){
    if(!disposed&&session===props.session&&visible.value)notify(snippetError(error),'error')
  }finally{if(session===props.session)saving.value=false}
}
</script>

<template>
  <Teleport to="#terminal-title-actions">
    <div v-show="active" class="terminal-title-buttons">
      <Button variant="ghost" size="icon" :aria-label="open?'收起终端工具':'展开终端工具'"
        :title="open?'收起终端工具':'展开终端工具'" :aria-expanded="open" @click="open=!open">
        <PanelRightClose v-if="open"/><PanelRightOpen v-else/>
      </Button>
    </div>
  </Teleport>
  <Transition name="terminal-drawer" @after-enter="focusSearch">
    <ResizableSidebar v-show="open" side="right" aria-label="终端工具">
      <nav class="terminal-tool-tabs" aria-label="终端工具切换" :style="{'--tool-index':available.findIndex(t=>t.id===tool)}">
        <Button v-for="item in available" :key="item.id" variant="ghost" size="icon" :aria-label="item.name"
          :title="item.name" :aria-pressed="tool===item.id" :class="{selected:tool===item.id}" @click="choose(item.id)">
          <component :is="item.icon"/>
        </Button>
      </nav>
      <Transition name="terminal-panel" mode="out-in" @after-enter="focusSearch">
        <TerminalSearchPanel v-if="tool==='search'" ref="searchField" v-model="query" v-model:case-sensitive="caseSensitive"
          :search-result="result" @find="find" @close="open=false;term.focus()"/>
        <p v-else-if="!connected" class="terminal-tool-hint">请先连接团队 SSH 终端</p>
        <SnippetsPanel v-else-if="tool==='snippets'" :connected="connected" :selected-id="selectedSnippetId" @paste="paste"/>
        <TerminalHistoryPanel v-else-if="tool==='history'" v-model:filter="filter" v-model:expanded="expanded"
          :history="history" :connected="connected" :history-loaded="loaded" :history-loading="loading"
          :history-save-busy="saving" @refresh="refresh" @paste="paste" @save="save"/>
        <MachinePerformance v-else :key="session" team :session="session" :visible="visible" :host="host"/>
      </Transition>
    </ResizableSidebar>
  </Transition>
</template>
