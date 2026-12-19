<script setup lang="ts">
import type { GroupRow } from '../../../shared/hostGroups'
import { nextTick, onMounted, onBeforeUnmount, ref, watch, computed } from 'vue'
import Firewall from './operations/Firewall.vue'
import MachinePerformance from './operations/MachinePerformance.vue'
import OperationsPanel from './operations/Panel.vue'
import type {FirewallTemplate} from '../../../shared/operations'
import { Activity, ShieldCheck, Wrench, Fingerprint, Usb, ChevronDown, ChevronUp, RotateCw, Search, History, PanelRightClose, PanelRightOpen, CaseSensitive, Braces } from '@lucide/vue'
import TerminalClipboardMenu from './TerminalClipboardMenu.vue'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { isTerminalSearchShortcut, isWindowsTerminalPaste } from '../../../shared/window'
import { createResizeScheduler } from '../../../shared/resizeScheduler'
import { createTerminalActivityDetector } from '../../../shared/terminalActivity'
import { SearchAddon } from '@xterm/addon-search'
import { terminalPreferences, terminalThemes, terminalTypography, terminalRenderOptions, terminalSearchDecorations } from '../terminalPreferences'
import { createTerminalAddressHighlighter } from '../terminalAddressHighlighter'
import '@xterm/xterm/css/xterm.css'
import type { CredentialMeta } from '../../../shared/vault'
import type { Host } from '../../../shared/model'
import type { Credentials, ElevationStage, SessionState } from '../../../shared/ssh'
import { isPresentedKeyError } from '../../../shared/security'
import { securityState } from '../security'
import type { ConnectionSetupRequest, SaveConnection } from '../connectionSetup'
import ConnectionProgress from './ConnectionProgress.vue'
import ConnectionSetup from './ConnectionSetup.vue'
import ResizableSidebar from './ResizableSidebar.vue'
import Button from './ui/Button.vue'
import Dialog from './ui/Dialog.vue'
import SshSigningDialog from './SshSigningDialog.vue'
import LinuxUserCleanup from './LinuxUserCleanup.vue'
import type { LinuxAccountResult } from '../../../shared/linuxAccount'
import type { AccountTool, LoginTool } from './operations/accountToolNames'
import LinuxAccountPanel from './LinuxAccountPanel.vue'
import SnippetsPanel from './SnippetsPanel.vue'
import { saveSnippet, snippetError, snippetsSupported, snippetsUnavailableReason } from '../snippets'
import { notify } from '../tips'
import {jumpCredential,jumpInput,type JumpTarget} from '../../../shared/sshJump'
import { platform, shortcutLabel } from '../platform'
const props = defineProps<{ via?:string; manualJump?:boolean; firewallTemplates?:FirewallTemplate[]; host: Host; initialCredentialId?: string; active: boolean; visible?:boolean; vaultRevision?:number; connectionTarget?:HTMLElement; sftpOnly?:boolean; saveConnection?:SaveConnection; groups?:GroupRow[] }>()
const emit = defineEmits<{ jump:[target:JumpTarget,route:string]; directory:[path:string]; file:[path:string]; configFile:[path:string]; initialized:[host:Host]; openAccount:[host:Host, credentialId?:string]; close: []; state: [state: SessionState,message:string]; session:[id:string]; host:[host:Host]; protocol:[host:Host]; output:[]; focus:[] }>()
const connectionHost=ref<Host>({...props.host,tags:[...props.host.tags]})
const paneVisible=computed(()=>props.visible??props.active)
const activity=createTerminalActivityDetector()
const saved=ref<CredentialMeta|null>(null),secure=ref(false),credentialError=ref(''),credentials=ref<CredentialMeta[]>([]),credentialsLoading=ref(false)
const selectedCredentialId = ref('')
let autoAttempted=false
let connectRevision=0,savedLoadRevision=0
const portLoginTarget=ref(''), remoteLoginMessage=ref('')
const signingHost=ref<Host>()
const needsFidoPin=ref(false), elevation=ref<ElevationStage>('closed'), canvas=ref<HTMLElement>(), pinField=ref<HTMLInputElement>(), sudoPin=ref('')
const elevationRequest=ref<string|null>(null), confirmingRequest=ref<string|null>(null)
const visibleElevation=computed(()=>props.active && paneVisible.value && !securityState.locked ? elevationRequest.value : null)
watch([visibleElevation,()=>securityState.mode],([request,mode])=>{
 if(request && mode==='yubikey')void answerElevation()
})
async function answerElevation(cancel=false,password='') {
 const request=elevationRequest.value, id=sessionId.value
 if(!request || !api || confirmingRequest.value===request)return
 confirmingRequest.value=request
 try {
   if(cancel) await api.cancelElevation(id,request)
   else return (await api.confirmElevation(id,request,password))?.passwordError
 } catch(error) {
   if(!cancel && request===elevationRequest.value)await api.cancelElevation(id,request).catch(()=>{})
   if(!disposed && id===sessionId.value && !securityState.locked && !isPresentedKeyError(error))notify(error instanceof Error?error.message:'提权验证失败','error')
 } finally { if(confirmingRequest.value===request)confirmingRequest.value=null }
}
watch(elevation, async stage => { if(stage==='pin'){await nextTick();pinField.value?.focus()} })
async function answerSudoPin(cancel=false) {
 const pin=cancel?'':sudoPin.value
 sudoPin.value=''
 if(!cancel&&!pin)return
 try{await api?.submitPin(sessionId.value,pin)}
 catch(error){notify(error instanceof Error?error.message:'无法提交 PIN','error')}
}
const opened=ref(false),terminalReady=ref(false)
const detailsOpen=ref(false), state=ref<SessionState>('idle'), message=ref(''), submitting=ref(false)
const log=ref<string[]>([]), workspaceElement=ref<HTMLElement>(),terminalElement=ref<HTMLDivElement>(), sessionId=ref('')
let windowBlocked=false,stopGeometry=()=>{}
let term:Terminal, fit:FitAddon, observer:ResizeObserver, unsubscribe=()=>{}, disposed=false
let screenObserver: IntersectionObserver | undefined
let screenVisible = false
let addressHighlights:ReturnType<typeof createTerminalAddressHighlighter>|undefined
function syncAddressHighlighting(){addressHighlights?.setActive(paneVisible.value&&!windowBlocked&&document.visibilityState==='visible')}
function syncWindowVisibility(){syncAddressHighlighting();if(document.visibilityState==='visible'&&paneVisible.value&&!windowBlocked)resizeScheduler.schedule();else resizeScheduler.cancel()}
function requestFocus(){if(!disposed&&paneVisible.value&&!props.active)emit('focus')}
const toolTabs = [
  { id:'snippets', name:'命令片段', icon:Braces },
  { id:'search', name:'终端搜索', icon:Search },
  { id:'history', name:'命令历史', icon:History },
  { id:'firewall', name:'防火墙快捷设置', icon:ShieldCheck },
  { id:'performance', name:'机器性能', icon:Activity },
  { id:'ops', name:'运维工具', icon:Wrench },
] as const
const defaultTool='performance'
const toolsOpen=ref(true), tool=ref<(typeof toolTabs)[number]['id']>(defaultTool),query=ref(''),caseSensitive=ref(false),searchResult=ref({resultIndex:-1,resultCount:0})
const accountTool=ref<AccountTool|null>(null)
const loginPanels=ref<LoginTool[]>([])
const accountRecovery=ref<LinuxAccountResult>()
watch(sessionId,()=>{accountRecovery.value=undefined})
watch(accountTool,id=>{
 if(id && id!=='cleanup' && !loginPanels.value.includes(id))loginPanels.value.push(id)
})
const initializedHost = ref<Host>()
function rememberInitializedLogin(username:string,port:number,finished:boolean) {
 const previous=connectionHost.value
 initializedHost.value = {...previous,id:previous.id.replace(/^quick-/,''),username,port,auth:'key'}
 if (finished && previous.port!==port) {connectionHost.value={...previous,port};if(props.via)emit('host',connectionHost.value)}
 emit('initialized',initializedHost.value)
}
function rememberSshPort(port:number,finished:boolean) {
 const updated={...connectionHost.value,port}
 if (finished) {
  connectionHost.value=updated
  initializedHost.value=undefined
  emit('host',updated)
 } else initializedHost.value=updated
 emit('initialized',updated)
}
function openAccountSession(username:string,port:number,credentialId?:string) {
 const host = {...(initializedHost.value ?? connectionHost.value), username, port, auth:'key' as const}
 if (credentialId) host.id='quick-'+crypto.randomUUID()
 emit('openAccount',host,credentialId)
}
const history=ref<string[]>([]),expandedHistory=ref(''),historyFilter=ref(''),historyError=ref(''),historyLoading=ref(false),historyLoaded=ref(false),draft=ref('')
const historySaveBusy=ref(false),historyActionError=ref(''),operationError=ref(''),selectedSnippetId=ref('')
let historyRevision=0
const visibleHistory=computed(()=>history.value.filter(command=>command.toLowerCase().includes(historyFilter.value.toLowerCase())))
const selectedTheme=computed(()=>terminalThemes.find(t=>t.id===terminalPreferences.value.theme)||terminalThemes[0])
const searchField=ref<HTMLInputElement>()
let search:SearchAddon
function find(previous=false,incremental=false){if(!search)return;if(!query.value){search.clearDecorations();searchResult.value={resultIndex:-1,resultCount:0};return}const options={caseSensitive:caseSensitive.value,incremental,decorations:terminalSearchDecorations(selectedTheme.value)};if(previous)search.findPrevious(query.value,options);else search.findNext(query.value,options)}
let focusSearchPending=false
function focusSearch(){if(!disposed&&props.active&&paneVisible.value&&focusSearchPending&&searchField.value){searchField.value.focus();focusSearchPending=false}}
async function openSearch(){if(disposed||!props.active||!paneVisible.value)return;focusSearchPending=true;accountTool.value=null;toolsOpen.value=true;tool.value='search';await nextTick();focusSearch()}
function shortcut(event:KeyboardEvent){if(event.target instanceof Element&&event.target.closest('[role="dialog"]'))return;if(props.active&&paneVisible.value&&opened.value&&event.type==='keydown'&&isTerminalSearchShortcut(event)){event.preventDefault();void openSearch()}}
function resetHistory(){historyRevision++;historyActionError.value='';operationError.value='';history.value=[];expandedHistory.value='';historyFilter.value='';historyError.value='';historyLoading.value=false;historyLoaded.value=false;draft.value=''}
async function refreshHistory(){
 if(!api||disposed||props.sftpOnly||!sessionId.value||historyLoading.value||state.value!=='connected')return
 const id=sessionId.value,revision=++historyRevision,connection=connectRevision
 const current=()=>!disposed&&revision===historyRevision&&connection===connectRevision&&id===sessionId.value&&state.value==='connected'
 historyLoading.value=true;historyError.value=''
 try{const commands=await api.history(id);if(current()){history.value=commands;historyLoaded.value=true}}
 catch{if(current())historyError.value='无法读取历史，请检查连接、SFTP 服务和文件权限'}
 finally{if(current())historyLoading.value=false}
}
function fillCommand(){if(state.value!=='connected'||!draft.value)return;term.paste(draft.value);term.focus()}
function pasteCommand(command:string){
 if(state.value!=='connected'||!command)return
 const buffer=term.buffer.active,lineIndex=buffer.baseY+buffer.cursorY,line=buffer.getLine(lineIndex)
 let before=line?.translateToString(false,0,buffer.cursorX)||''
 if(!before&&line?.isWrapped)before=buffer.getLine(lineIndex-1)?.translateToString(true)||''
 draft.value=before&&!/\s$/.test(before)&&!/^\s/.test(command)?` ${command}`:command
 fillCommand()
}
async function saveHistorySnippet(command:string){
 if(historySaveBusy.value)return
 if(!snippetsSupported){historyActionError.value=snippetsUnavailableReason;return}
 historySaveBusy.value=true;historyActionError.value=''
 const connection=connectRevision,id=sessionId.value,current=()=>!disposed&&connection===connectRevision&&id===sessionId.value
 try{const item=await saveSnippet({name:command.split(/\r?\n/)[0].trim().replace(/\s+/g,' ').slice(0,128)||'命令片段',command});if(current()){selectedSnippetId.value=item.id;if(tool.value==='history'){focusSearchPending=false;toolsOpen.value=true;tool.value='snippets'}}}
 catch(error){if(current())historyActionError.value=snippetError(error)}
 finally{if(!disposed)historySaveBusy.value=false}
}
watch([paneVisible,toolsOpen,tool,historyError,historyActionError,operationError],()=>{
 if(disposed||props.sftpOnly||!paneVisible.value||state.value!=='connected')return
 const historyVisible=toolsOpen.value&&tool.value==='history',errors=[operationError.value,...(historyVisible?[historyError.value,historyActionError.value]:[])].filter(Boolean)
 if(!errors.length)return
 operationError.value='';if(historyVisible){historyError.value='';historyActionError.value=''}
 notify([...new Set(errors)].join('；'),'error')
})
watch([paneVisible,credentialError],()=>{if(!disposed&&paneVisible.value&&credentialError.value){notify(credentialError.value,'error');credentialError.value=''}})
watch([query,caseSensitive],()=>{search?.clearDecorations();find(false,true)})
watch(toolsOpen,async()=>{await nextTick();fitTerminal()})
watch(terminalPreferences,async()=>{if(term){term.options=terminalRenderOptions(selectedTheme.value);addressHighlights?.setColor(selectedTheme.value.addressColor);search?.clearDecorations();term.options.fontSize=terminalPreferences.value.fontSize;await nextTick();fitTerminal();if(query.value)find(false,true)}},{deep:true})
const api=window.termdesk?.ssh
const busy=()=>['connecting','verifying','authenticating'].includes(state.value)
const connecting=computed(()=>submitting.value||busy())
function setState(value:SessionState,text:string){
 if(disposed)return
 if ((value==='closed'||value==='error') && initializedHost.value) {
  connectionHost.value=initializedHost.value
  initializedHost.value=undefined
  saved.value=null
  void loadSaved()
 }
 needsFidoPin.value=false
 const previous=state.value
 if(value==='connected')opened.value=true
 if(value==='idle')opened.value=false
 state.value=value;message.value=text
 if(value==='idle'||value==='closed'||value==='error'){elevation.value='closed';sudoPin.value='';accountTool.value=null;resetHistory()}
 if(value==='connected' && previous!=='connected' && !props.sftpOnly){
   accountTool.value=null
   tool.value=defaultTool
   toolsOpen.value=true
   focusSearchPending=false
   void refreshHistory()
 }
 command.reset();emit('state',value,text);log.value=[...log.value.slice(-49),text]
}
const resizeScheduler=createResizeScheduler(fitTerminal)
function fitTerminal(){
 if(!screenVisible||windowBlocked||disposed||!terminalReady.value||!paneVisible.value||document.visibilityState!=='visible'||!terminalElement.value?.clientWidth||!terminalElement.value?.clientHeight)return
 try{const dimensions=fit.proposeDimensions();if(dimensions&&Number.isFinite(dimensions.cols)&&Number.isFinite(dimensions.rows)&&(term.cols!==dimensions.cols||term.rows!==dimensions.rows))term.resize(dimensions.cols,dimensions.rows)}catch{/* Hidden windows will fit when visible. */}
}
async function send(data:string){if(!api||!sessionId.value||state.value!=='connected')return;const id=sessionId.value,revision=connectRevision;try{for(let i=0;i<data.length;i+=16384){if(disposed||id!==sessionId.value||state.value!=='connected')return;await api.write(id,data.slice(i,i+16384))}}catch{if(!disposed&&id===sessionId.value&&revision===connectRevision&&state.value==='connected')message.value=operationError.value='终端输入发送失败，请稍后重试'}}
const command=jumpInput()
let jumping=false
async function terminalInput(data:string){
 if(disposed || state.value!=='connected' || jumping || securityState.locked)return
 if(!api?.prepareJump || !props.active || !paneVisible.value || term.buffer.active.type!=='normal'){
   command.reset()
   return send(data)
 }
 const buffer=term.buffer.active
 const line=buffer.getLine(buffer.baseY+buffer.cursorY)?.translateToString(true,Math.max(0,buffer.cursorX-16),buffer.cursorX)??''
 const target=command.read(data,/[#$%❯➜>]\s*$/.test(line),connectionHost.value.username)
 if(!target)return send(data)
 const id=sessionId.value
 jumping=true
 try{
   const route=await api.prepareJump(id)
   if(disposed||sessionId.value!==id||state.value!=='connected'||securityState.locked)return
   if(!route)return await send(data)
   emit('jump',target,route)
 }catch(error){
   if(!disposed&&sessionId.value===id&&!securityState.locked)notify(error instanceof Error?error.message:'无法准备 SSH 跳转','error')
 }finally{jumping=false}
}
let preparingLogin=false
let pendingLogin:ConnectionSetupRequest|undefined
function clearLogin(request?: Credentials) {
 if (request) { request.password=undefined; request.passphrase=undefined; request.keyToken=undefined }
}
watch(()=>securityState.locked,locked=>{
 if(!locked)return
 command.reset()
 sudoPin.value=''
 elevationRequest.value=null
 clearLogin(pendingLogin)
 if(preparingLogin){preparingLogin=false;connectRevision++;submitting.value=false;setState('error','连接尚未提交，请解锁后重试')}
},{flush:'sync'})
async function connect(request?:ConnectionSetupRequest){
 if(disposed||securityState.locked||submitting.value||busy()||!terminalReady.value)return
 const attempt=request?{...request,host:{...request.host,id:props.host.id,tags:[...request.host.tags]}}:undefined
 clearLogin(request)
 const useSaved=Boolean(!attempt&&saved.value)
 if(!api){notify('真实 SSH 连接请使用桌面应用','error');return}
 if((attempt?.host||connectionHost.value).id.startsWith('demo-')){notify('这是演示主机，请新建真实主机后连接','error');return}
 if(!attempt&&!useSaved)return
 selectedCredentialId.value = attempt ? attempt.credentialId ?? '' : saved.value!.id
 credentialError.value=''
 preparingLogin=true
 pendingLogin=attempt
 submitting.value=true
 const revision=++connectRevision
 savedLoadRevision++;credentialsLoading.value=false
 resetHistory()
 log.value=[];setState('connecting','正在准备 SSH 连接')
 const current=()=>!disposed&&revision===connectRevision
 try{
  const previousId=sessionId.value;sessionId.value=''
  if(previousId)await api.close(previousId)
  if(!current())return
  let host=attempt?.host||connectionHost.value
  if(attempt?.save){
   if(!props.saveConnection||!secure.value)throw new Error('当前不能保存连接，请选择仅连接')
   host=await props.saveConnection(host,attempt.credentialId,attempt.keys)
   if(!current())return
  }
  connectionHost.value={...host,tags:[...host.tags]};emit('host',connectionHost.value)
  const id=await api.create(JSON.parse(JSON.stringify(host)),props.sftpOnly?'sftp':'terminal',props.via)
  if(!current()){await api.close(id);return}
  sessionId.value=id;emit('session',id)
  activity.reset();if(!props.sftpOnly)term.reset();addressHighlights?.refresh()
  if(!props.sftpOnly)await api.resize(id,term.cols,term.rows)
  if(!current())return
  const authentication:Credentials=useSaved?{useSaved:true}:attempt?.credentialId?{credentialId:attempt.credentialId}:{...(host.auth==='password'?{password:attempt?.password}:{keyToken:attempt?.keyToken,passphrase:attempt?.passphrase}),remember:Boolean(attempt?.save&&secure.value)}
  clearLogin(attempt)
  preparingLogin=false
  const connecting=api.connect(id,authentication)
  clearLogin(authentication)
  await connecting
  if(current()&&secure.value){const value=await window.termdesk!.vault.forHost(JSON.parse(JSON.stringify(host)));if(current())saved.value=value}
 }catch(error){if(current())setState('error',error instanceof Error?error.message:'连接启动失败')}
 finally{clearLogin(attempt);if(pendingLogin===attempt)pendingLogin=undefined;if(current()){preparingLogin=false;submitting.value=false}}
}
async function loadSaved(auto=false){
 const revision=++savedLoadRevision,connection=connectRevision,host=JSON.parse(JSON.stringify(connectionHost.value)) as Host
 const current=()=>!disposed&&revision===savedLoadRevision&&connection===connectRevision
 credentialsLoading.value=true
 try{
  const available=Boolean(await window.termdesk?.vault?.available());if(!current())return
  secure.value=available
  if(available){const [value,list]=await Promise.all([window.termdesk!.vault.forHost(host),window.termdesk!.vault.list(true)]);if(!current())return;saved.value=value;credentials.value=list.map(item=>value&&item.id===value.id?value:item)}else{saved.value=null;credentials.value=[]}
  credentialError.value=''
  if(auto&&terminalReady.value&&paneVisible.value&&!autoAttempted&&!submitting.value&&state.value==='idle'){
   if(props.initialCredentialId){autoAttempted=true;await connect({host,credentialId:props.initialCredentialId,save:false})}
   else if(!props.manualJump && saved.value){autoAttempted=true;await connect()}
   else if(props.via && !props.manualJump){
    const key=jumpCredential(credentials.value,host.username)
    autoAttempted=true
    if(key)await connect({host:{...host,auth:'key'},credentialId:key,save:false})
   }
  }
 }catch{if(current()){secure.value=false;saved.value=null;credentials.value=[];credentialError.value='无法读取加密凭据，请检查凭据库；可使用本次输入连接'}}
 finally{if(current())credentialsLoading.value=false}
}
async function submitFidoPin(pin:string){
 const id=sessionId.value
 if(!needsFidoPin.value||!api||!id)return
 try{await api.submitPin(id,pin)}catch(error){if(id===sessionId.value)notify(error instanceof Error?error.message:'PIN 提交失败','error')}
}
function restartSetup(){if(disposed||connecting.value)return;autoAttempted=true;opened.value=false;setState('idle','');void loadSaved()}
function reconnect(){restartSetup();if(saved.value)void connect()}
function reconnectOnEnter(event:KeyboardEvent){
 if(event.type!=='keydown'||event.key!=='Enter'||event.repeat||event.isComposing||event.ctrlKey||event.altKey||event.metaKey||event.shiftKey||disposed||!props.active||!paneVisible.value||!opened.value||connecting.value||!['closed','error'].includes(state.value))return false
 event.preventDefault();event.stopPropagation();reconnect();return true
}
function pasteText(text: string) {
 if(disposed || !props.active || !paneVisible.value || securityState.locked || state.value!=='connected')return
 if(text.length>65536){notify('粘贴内容过大，请分批输入','error');return}
 if(text)term.paste(text)
}
function paste(event:ClipboardEvent){
 event.preventDefault();event.stopImmediatePropagation()
 pasteText(event.clipboardData?.getData('text/plain') || '')
}
onMounted(async()=>{
 if(props.sftpOnly){
  unsubscribe=api?.onEvent(event=>{
   if(disposed||event.id!==sessionId.value)return
   if(event.type==='state')setState(event.state,event.message)
   else if(event.type==='fido-pin')needsFidoPin.value=true
  })||(()=>{})
  terminalReady.value=true;void loadSaved(true);return
 }
 stopGeometry=window.termdesk?.window?.onGeometry(value=>{windowBlocked=value.transitioning||value.minimized;document.documentElement.dataset.windowTransition=windowBlocked?'true':'false';syncAddressHighlighting();if(windowBlocked)resizeScheduler.cancel();else resizeScheduler.schedule()})||(()=>{})
 // Load the bundled face before xterm measures cells; a late fallback swap changes wrapping.
 try{await Promise.all([document.fonts.load('400 14px "Source Code Pro"'),document.fonts.load('700 14px "Source Code Pro"'),document.fonts.load('italic 400 14px "Source Code Pro"')])}catch{/* The system monospace fallback remains available. */}
 if(disposed)return
 term=new Terminal({...terminalTypography,...terminalRenderOptions(selectedTheme.value),fontSize:terminalPreferences.value.fontSize,rightClickSelectsWord:false,cursorBlink:true,scrollback:5000,allowProposedApi:true,allowTransparency:false})
 fit=new FitAddon();search=new SearchAddon({highlightLimit:1000});term.loadAddon(fit);term.loadAddon(search);term.open(terminalElement.value!);search.onDidChangeResults(value=>{searchResult.value=value});document.addEventListener('keydown',shortcut)
 addressHighlights=createTerminalAddressHighlighter(term,selectedTheme.value.addressColor,paneVisible.value&&!windowBlocked&&document.visibilityState==='visible')
 document.addEventListener('visibilitychange',syncWindowVisibility)
 terminalElement.value!.addEventListener('paste',paste,true)
 term.onData(data=>{void terminalInput(data)})
 term.onResize(({cols,rows})=>{if(api&&sessionId.value)void api.resize(sessionId.value,cols,rows).catch(()=>{})})
 term.attachCustomKeyEventHandler(e=>{
  if(reconnectOnEnter(e))return false
  // RDP sends Ctrl+V for both Mac paste shortcuts. Let Chromium dispatch
  // the native paste event once, before xterm can send ^V to the shell.
  if(isWindowsTerminalPaste(platform,e)){
   if(e.repeat)e.preventDefault()
   return false
  }
  if(((e.metaKey||e.ctrlKey)&&e.key.toLowerCase()==='j')||(e.ctrlKey&&e.key==='Tab'))return false
  if(isTerminalSearchShortcut(e)){if(e.type==='keydown')void openSearch();return false}
  if(e.type==='keydown'&&(e.metaKey&&e.key.toLowerCase()==='c'||e.ctrlKey&&e.shiftKey&&e.key.toLowerCase()==='c')&&term.hasSelection()){void navigator.clipboard.writeText(term.getSelection()).catch(()=>{});return false}
  return true
 })
 // xterm pauses its renderer while the connection form hides the screen. Fitting
 // before it resumes leaves the scrollbar measured against the previous row count.
 screenObserver=new IntersectionObserver(entries=>{
  screenVisible=entries[entries.length-1].isIntersecting
  if(screenVisible)fitTerminal()
 })
 screenObserver.observe(term.element!.querySelector('.xterm-screen')!)
 observer=new ResizeObserver(()=>{if(paneVisible.value&&!windowBlocked&&document.visibilityState==='visible')resizeScheduler.schedule();else resizeScheduler.cancel()});observer.observe(terminalElement.value!)
 unsubscribe=api?.onEvent(event=>{
  if(event.id!==sessionId.value||disposed)return
  if(event.type==='account-shell-changed'){accountShellRevision.value++;return}
  if(event.type==='elevation-unavailable'){notify('未能开启 SSH 代理转发，本次终端无法请求 Mac 授权 su 或 sudo。请检查服务器是否允许转发。','error');return}
  if(event.type==='cleanup-command-ready'){focusTerminal();notify('请在当前 root 终端按回车执行已确认的用户清理','info');return}
  if(event.type==='state'){setState(event.state,event.message);if(event.state==='connected')void nextTick(()=>{if(!disposed&&paneVisible.value&&event.id===sessionId.value){fitTerminal();const element=document.activeElement;const ownsFocus=!element||element===document.body||Boolean(terminalElement.value?.contains(element))||Boolean(workspaceElement.value?.querySelector('.connection-setup')?.contains(element));if(props.active&&ownsFocus)term.focus()}})}
  else if(event.type==='software-elevation'){signingHost.value=event.target?{...connectionHost.value,...event.target}:undefined;elevationRequest.value=event.requestId}
  else if(event.type==='elevation'){sudoPin.value='';portLoginTarget.value=event.login??'';remoteLoginMessage.value=event.remoteMessage??'';elevation.value=event.stage}
  else if(event.type==='fido-pin'){opened.value=false;needsFidoPin.value=true}
  else if(event.type==='data'){const bytes=Uint8Array.from(atob(event.data),c=>c.charCodeAt(0)),visible=activity.write(bytes);term.write(bytes,()=>{api?.ack(event.id,event.bytes);if(visible&&!disposed&&event.id===sessionId.value)emit('output')})}
 })||(()=>{})
 terminalReady.value=true
 fitTerminal()
 void loadSaved(true)
})
watch(paneVisible,async value=>{syncAddressHighlighting();if(!value){resizeScheduler.cancel();focusSearchPending=false;return}await nextTick();if(disposed||!paneVisible.value)return;fitTerminal();addressHighlights?.refresh();if(props.active)focusTerminal();if(state.value==='idle')void loadSaved(true)})
watch(()=>props.active,async value=>{if(!value){focusSearchPending=false;return}await nextTick();if(!disposed&&props.active&&paneVisible.value)focusTerminal()})
watch(()=>props.vaultRevision,()=>{if(!busy()&&state.value!=='connected')void loadSaved()})
onBeforeUnmount(()=>{disposed=true;connectRevision++;savedLoadRevision++;resetHistory();stopGeometry();resizeScheduler.cancel();document.removeEventListener('keydown',shortcut);document.removeEventListener('visibilitychange',syncWindowVisibility);unsubscribe();screenObserver?.disconnect();observer?.disconnect();terminalElement.value?.removeEventListener('paste',paste,true);addressHighlights?.dispose();term?.dispose();if(api&&sessionId.value)void api.close(sessionId.value).catch(()=>{})})
function showConnectionDetails(){if(!disposed)detailsOpen.value=true}
function showSftpConnection(){if(disposed||state.value==='connected')return;detailsOpen.value=false;if(!busy()&&(state.value==='closed'||state.value==='error')){autoAttempted=false;setState('idle','');void loadSaved(true)}}
const accountShellRevision=ref(0)
function focusTerminal(){if(!elevationRequest.value && !disposed&&props.active&&paneVisible.value&&opened.value){term.focus();return true}return false}
function restoreTerminalFocus(event:Event){if(focusTerminal())event.preventDefault()}
function closeFromDetails(){detailsOpen.value=false;emit('close')}
defineExpose({showConnectionDetails,showSftpConnection,focusTerminal})
</script>
<template>
<section ref="workspaceElement" class="live-session" aria-label="SSH 连接工作区" @pointerdown.capture="requestFocus" @focusin="requestFocus">
 <Teleport :to="connectionTarget" :disabled="!connectionTarget"><ConnectionSetup v-show="!opened" :jump="!!via" v-model:credential-id="selectedCredentialId" :needs-fido-pin="needsFidoPin" @pin="submitFidoPin" :host="connectionHost" :state="state" :busy="connecting" :message="message" :logs="log" :credentials="credentials" :credentials-loading="credentialsLoading" :secure="secure" :can-save="Boolean(saveConnection)" :initial-credential-id="saved?.id" :sftp-only="sftpOnly" :groups="groups" @connect="connect" @protocol="!sftpOnly&&!connecting&&emit('protocol',$event)" @restart="restartSetup" @retry-credentials="loadSaved()" @close="$emit('close')"/></Teleport>
 <div v-if="!sftpOnly" v-show="opened" class="live-terminal" :style="{background:selectedTheme.colors.background}">
  <Teleport to="#terminal-title-actions"><div v-show="active&&opened" class="terminal-title-buttons"><Button v-if="state!=='connected'" variant="ghost" size="icon" aria-label="重新连接" title="重新连接" @click="reconnect"><RotateCw/></Button><Button variant="ghost" size="icon" :aria-label="toolsOpen?'收起终端工具':'展开终端工具'" :title="toolsOpen?'收起终端工具':'展开终端工具'" :aria-expanded="toolsOpen" @click="toolsOpen=!toolsOpen"><PanelRightClose v-if="toolsOpen"/><PanelRightOpen v-else/></Button></div></Teleport>
  <div class="terminal-workspace">
   <div ref="canvas" class="terminal-canvas" style="position:relative"><TerminalClipboardMenu :active="active && paneVisible && opened" :connected-session="state==='connected'?sessionId:''" :get-selection="() => term?.getSelection() || ''" @paste="pasteText" @focus="focusTerminal"><div ref="terminalElement" class="xterm-container"/></TerminalClipboardMenu><p v-if="state==='closed'||state==='error'" class="terminal-ended">连接已结束，终端内容已保留。按回车重新连接。</p></div>
   <Transition name="terminal-drawer" @after-enter="focusSearch"><ResizableSidebar v-show="toolsOpen" side="right" aria-label="终端工具">
    <nav :style="{'--tool-index':toolTabs.findIndex(item=>item.id===tool)}" class="terminal-tool-tabs" aria-label="终端工具切换"><Button v-for="item in toolTabs" :key="item.id" variant="ghost" size="icon" :aria-label="item.name" :title="item.name" :aria-pressed="tool===item.id" :class="{selected:tool===item.id}" @click="accountTool=null;tool=item.id"><component :is="item.icon"/></Button></nav>
    <LinuxUserCleanup v-if="state==='connected' && accountTool==='cleanup'" :key="sessionId" :session-id="sessionId" :shell-revision="accountShellRevision" :address="connectionHost.address" :port="connectionHost.port" @back="accountTool=null"/>
    <template v-if="state==='connected'">
     <LinuxAccountPanel v-for="id in loginPanels" v-show="accountTool===id" :recovery="accountRecovery?.recoveryTool===id?accountRecovery:undefined" @recovery="accountRecovery=$event" :tool="id" :key="sessionId+id" :shell-revision="accountShellRevision" :host="connectionHost" :session-id="sessionId" :visible="accountTool===id && toolsOpen && paneVisible" :vault-revision="vaultRevision" @back="accountTool=null" @port-saved="rememberSshPort" @login-saved="rememberInitializedLogin" @open-account="openAccountSession"/>
    </template>
    <Transition v-if="!accountTool" name="terminal-panel" mode="out-in" @after-enter="focusSearch">
      <section v-if="tool==='firewall' && state==='connected'" :key="'firewall-'+sessionId" class="ops-panel firewall-panel" aria-label="防火墙快捷设置">
        <Firewall :visible="paneVisible && toolsOpen" :session="sessionId" :host="connectionHost.address" :templates="firewallTemplates??[]"/>
      </section>
      <MachinePerformance v-else-if="tool==='performance' && state==='connected'" :key="'performance-'+sessionId"
        @file="emit('file',$event)" @directory="emit('directory',$event)"
        :session="sessionId" :host="connectionHost.address" :visible="paneVisible && toolsOpen && !securityState.locked"/>
      <OperationsPanel :recovery-tool="accountRecovery?.recoveryTool" @terminal="focusTerminal()" v-else-if="tool==='ops'&&state==='connected'" :key="sessionId" :session="sessionId" :visible="paneVisible&&toolsOpen" @config-file="emit('configFile',$event)" @account="accountTool=$event"/><p v-else-if="tool==='ops' || tool==='firewall' || tool==='performance'" class="terminal-tool-hint">请先连接 SSH 终端</p><SnippetsPanel v-else-if="tool==='snippets'" key="snippets" :connected="state==='connected'" :selected-id="selectedSnippetId" @paste="pasteCommand"/><section v-else-if="tool==='search'" key="search" class="terminal-tool-panel"><form class="terminal-search" @submit.prevent="find()"><Search/><input ref="searchField" v-model="query" aria-label="搜索终端输出" :placeholder="`搜索终端 · ${shortcutLabel('F')}`" maxlength="256" @keydown.escape="toolsOpen=false;term.focus()" @keydown.enter.shift.prevent="find(true)" autocorrect="off" autocapitalize="off" spellcheck="false"/><Button type="button" variant="ghost" size="icon-sm" aria-label="上一个匹配" :disabled="!query" @click="find(true)"><ChevronUp/></Button><Button type="submit" variant="ghost" size="icon-sm" aria-label="下一个匹配" :disabled="!query"><ChevronDown/></Button></form><div class="terminal-search-options"><Button variant="ghost" size="sm" :aria-pressed="caseSensitive" :class="{selected:caseSensitive}" @click="caseSensitive=!caseSensitive"><CaseSensitive/>区分大小写</Button><span role="status">{{query?(searchResult.resultCount?`${searchResult.resultIndex+1} / ${searchResult.resultCount}`:'无匹配'):''}}</span></div></section>
    <section v-else-if="tool==='history'" key="history" class="terminal-tool-panel history-panel"><div class="terminal-search"><Search/><input v-model="historyFilter" aria-label="筛选命令历史" placeholder="搜索命令历史…" maxlength="256" autocorrect="off" autocapitalize="off" spellcheck="false"/><Button variant="ghost" size="icon-sm" aria-label="刷新命令历史" title="读取远程已保存历史" :disabled="state!=='connected'||historyLoading" @click="refreshHistory"><RotateCw :class="{spinning:historyLoading}"/></Button></div><div class="terminal-history-list"><div v-for="(command,i) in visibleHistory" :key="i" class="command-row history-row" :class="{selected:expandedHistory===command,expanded:expandedHistory===command}"><button class="command-row-main history-command" :title="command" aria-description="单击展开完整命令，双击填入终端，不执行" :aria-expanded="expandedHistory===command" @click="expandedHistory=expandedHistory===command?'':command" @dblclick="pasteCommand(command)">{{command}}</button><div class="command-row-actions"><Button variant="ghost" size="sm" :aria-label="`保存命令片段 ${command}`" :title="snippetsSupported?'保存到 Snippets':snippetsUnavailableReason" :disabled="historySaveBusy||!snippetsSupported" @click.stop="$event.detail<2&&saveHistorySnippet(command)" @dblclick.stop>Save</Button><Button variant="ghost" size="sm" :aria-label="`填入历史命令 ${command}，不执行`" title="填入终端，不执行" :disabled="state!=='connected'" @click.stop="$event.detail<2&&pasteCommand(command)" @dblclick.stop>Paste</Button></div></div><p v-if="!visibleHistory.length&&(historyLoading||historyLoaded)" class="terminal-tool-hint">{{historyLoading?'正在读取…':historyFilter?'没有匹配的命令':'没有已保存的 Bash / Zsh 历史'}}</p></div></section>
   </Transition></ResizableSidebar></Transition>
  </div>
 </div>
 <SshSigningDialog :request-id="securityState.mode==='password'?visibleElevation:null" :container="canvas" :host="signingHost??connectionHost"
   :busy="confirmingRequest!==null" :confirm-password="password=>answerElevation(false,password)" @cancel="answerElevation(true)" @close-auto-focus="restoreTerminalFocus"/>
 <Dialog :open="elevation!=='closed' && active" :container="canvas" :title-icon="elevation==='insert'?Usb:Fingerprint"
   :title="remoteLoginMessage?'等待客户端确认':elevation==='insert'?'等待插入 YubiKey':elevation==='pin'?'输入 FIDO2 PIN':'等待触摸 YubiKey'"
   :description="portLoginTarget ? portLoginTarget+(remoteLoginMessage?' · SSH 登录验证':' · 登录与提权验证') : connectionHost.username+'@'+connectionHost.address+' · 提权验证'" @update:open="!$event && answerSudoPin(true)" @close-auto-focus="restoreTerminalFocus">
  <form v-if="elevation==='pin'" class="form-stack" @submit.prevent="answerSudoPin()"><label>FIDO2 PIN<input ref="pinField" class="input" v-model="sudoPin" type="password" autocomplete="off" maxlength="63" required autocorrect="off" autocapitalize="off" spellcheck="false"/></label><Button variant="primary" type="submit">验证</Button></form>
  <p v-else-if="remoteLoginMessage" role="status">{{ remoteLoginMessage }}</p>
  <p v-else role="status">{{ elevation==='insert'?(portLoginTarget?'请插入初始化时所选的一把钥匙。':'请插入本次登录使用的钥匙。'):'请触摸钥匙上的金属触点。' }}</p>
 </Dialog>
 <Dialog v-model:open="detailsOpen" title="连接详情" @close-auto-focus="restoreTerminalFocus"><ConnectionProgress :host="connectionHost" :state="state" :busy="connecting" :message="message" :logs="log" embedded close-label="关闭连接" @close="closeFromDetails"/></Dialog>
</section>
</template>
