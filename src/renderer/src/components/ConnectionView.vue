<script setup lang="ts">
import type { GroupRow } from '../../../shared/hostGroups'
import { provide, nextTick, onMounted, onBeforeUnmount, ref, watch, computed } from 'vue'
import Firewall from './operations/Firewall.vue'
import MachinePerformance from './operations/MachinePerformance.vue'
import ForwardingDialog from './ForwardingDialog.vue'
import OperationsPanel from './operations/Panel.vue'
import type {FirewallTemplate} from '../../../shared/operations'
import { Activity, KeyRound, ShieldCheck, Wrench, Fingerprint, Usb, RotateCw, Search, History, PanelRightClose, PanelRightOpen, Braces } from '@lucide/vue'
import TerminalClipboardMenu from './TerminalClipboardMenu.vue'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { isTerminalSearchShortcut, isWindowsTerminalPaste } from '../../../shared/window'
import { createResizeScheduler } from '../../../shared/resizeScheduler'
import { observeTerminalContext, terminalPaneVisible } from '../terminalContext'
import { createTerminalActivityDetector } from '../../../shared/terminalActivity'
import { SearchAddon } from '@xterm/addon-search'
import { loadTerminalFonts, terminalPreferences, terminalThemes, terminalTypography, terminalRenderOptions, terminalSearchDecorations } from '../terminalPreferences'
import { createTerminalAddressHighlighter } from '../terminalAddressHighlighter'
import '@xterm/xterm/css/xterm.css'
import type { CredentialMeta } from '../../../shared/vault'
import type { Host } from '../../../shared/model'
import type { Credentials, ElevationStage, ForwardingState, SessionState } from '../../../shared/ssh'
import { isPresentedKeyError } from '../../../shared/security'
import { securityState } from '../security'
import { errorText } from './operations/client'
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
import TerminalSearchPanel from './TerminalSearchPanel.vue'
import TerminalHistoryPanel from './TerminalHistoryPanel.vue'
import SnippetsPanel from './SnippetsPanel.vue'
import { saveSnippet, snippetError, snippetsSupported, snippetsUnavailableReason } from '../snippets'
import { notify } from '../tips'
import { platform } from '../platform'
const props = defineProps<{ firewallTemplates?:FirewallTemplate[]; host: Host; initialCredentialId?: string; active: boolean; visible?:boolean; vaultRevision?:number; connectionTarget?:HTMLElement; sftpOnly?:boolean; saveConnection?:SaveConnection; groups?:GroupRow[] }>()
const emit = defineEmits<{ directory:[path:string]; file:[path:string]; configFile:[path:string]; initialized:[host:Host]; openAccount:[host:Host, credentialId?:string]; close: []; state: [state: SessionState,message:string]; session:[id:string]; host:[host:Host]; protocol:[host:Host]; output:[]; focus:[] }>()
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
let contextObserver:ReturnType<typeof observeTerminalContext>|undefined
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
// Each ConnectionView owns one SSH session. Changing the foreground tab
// must not restart tools, discard in-flight reads or reset sampling history.
if(!props.sftpOnly)provide(terminalPaneVisible,paneVisible)
const sessionToolsOpen=computed(()=>state.value==='connected' && toolsOpen.value && !securityState.locked)
const accountTool=ref<AccountTool|null>(null)
const loginPanels=ref<LoginTool[]>([])
const accountRecovery=ref<LinuxAccountResult>()
const forwarding=ref<ForwardingState>({available:false,enabled:false})
const switchingForwarding=ref(false)
watch([sessionId,state],([id,status],[previous])=>{
 if(id!==previous || status!=='connected'){
   forwarding.value={available:false,enabled:false}
   switchingForwarding.value=false
 }
},{flush:'sync'})
async function setForwarding(enabled:boolean){
 const id=sessionId.value
 if(!api || !id || switchingForwarding.value || !forwarding.value.available || (enabled && restricted.value))return
 switchingForwarding.value=true
 try{
   await api.setHardwareForwarding(id,enabled)
   if(!disposed && id===sessionId.value && !securityState.locked && forwarding.value.enabled===enabled)
     notify(enabled?'已为当前会话开启硬件钥匙转发':'已关闭硬件钥匙转发')
 }catch(error){if(!disposed && id===sessionId.value)notify(errorText(error),'error')}
 finally{if(id===sessionId.value)switchingForwarding.value=false}
}
const inputLocked=ref(false)
const terminalContext=ref<'restricted'|'user'|'root'>('restricted')
const shellRoot=computed(()=>terminalContext.value==='root')
const restricted=computed(()=>terminalContext.value==='restricted')
watch(sessionId,()=>{accountRecovery.value=undefined;terminalContext.value='restricted';inputLocked.value=false})
watch(inputLocked,locked=>{if(term)term.options.disableStdin=locked},{flush:'sync'})
watch(accountTool,id=>{
 if(id && id!=='cleanup' && !loginPanels.value.includes(id))loginPanels.value.push(id)
})
const initializedHost = ref<Host>()
function rememberInitializedLogin(username:string,port:number,finished:boolean) {
 const previous=connectionHost.value
 initializedHost.value = {...previous,id:previous.id.replace(/^quick-/,''),username,port,auth:'key'}
 if (finished && previous.port!==port) connectionHost.value={...previous,port}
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
const selectedTheme=computed(()=>terminalThemes.find(t=>t.id===terminalPreferences.value.theme)||terminalThemes[0])
const searchField=ref<InstanceType<typeof TerminalSearchPanel>>()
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
function fillCommand(){if(inputLocked.value||state.value!=='connected'||!draft.value)return;term.paste(draft.value);term.focus()}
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
const managementTab=(id:string)=>id==='ops'||id==='firewall'
let requestTargetCheck=(_delay=0)=>{}
let firstPrompt=()=>{}
// Keep the same context across tab switches. Only a new session, unlock,
// observed transition or explicit refresh needs a status read.
watch([sessionId,state,()=>securityState.locked],([id,status,locked],_,cleanup)=>{
 if(status!=='connected'||locked)terminalContext.value='restricted'
 if(!api||!id||status!=='connected'||locked||props.sftpOnly)return
 let stopped=false,running=false,pending=false,timer:ReturnType<typeof setTimeout>|undefined
 let initial=true,promptSeen=false
 // Login scripts can still be in the foreground on connection. Retry only
 // if the initial read was inconclusive and the first prompt has arrived.
 firstPrompt=()=>{
   promptSeen=true
   if(!initial && restricted.value)requestTargetCheck()
 }
 async function check(){
   if(stopped||inputLocked.value)return
   running=true
   let next:typeof terminalContext.value='restricted'
   try{
     const result=await api!.operation(id,'terminalStatus')
     if(result?.restricted===false){
       // A foreground program (e.g. the su password prompt) grants no new privileges.
       next=result.root===undefined ? terminalContext.value : result.root?'root':'user'
     }
   }catch{/* An unverified target cannot accept management requests. */}
   running=false
   if(stopped)return
   if(initial && promptSeen && next==='restricted')pending=true
   initial=false
   if(pending){pending=false;requestTargetCheck(0);return}
   if(inputLocked.value)return
   terminalContext.value=next
   if(next==='restricted'){
     accountTool.value=null
     loginPanels.value=[]
     if(managementTab(tool.value))tool.value=defaultTool
   }
 }
 requestTargetCheck=(delay=40)=>{
   if(running){pending=true;return}
   clearTimeout(timer)
   timer=setTimeout(check,delay)
 }
 cleanup(()=>{stopped=true;clearTimeout(timer);requestTargetCheck=()=>{};firstPrompt=()=>{}})
 void check()
},{immediate:true})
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
 if(value!=='connected')inputLocked.value=false
 state.value=value;message.value=text
 if(value==='idle'||value==='closed'||value==='error'){elevation.value='closed';sudoPin.value='';accountTool.value=null;resetHistory()}
 if(value==='connected' && previous!=='connected' && !props.sftpOnly){
   accountTool.value=null
   tool.value=defaultTool
   toolsOpen.value=true
   focusSearchPending=false
   void refreshHistory()
 }
 emit('state',value,text);log.value=[...log.value.slice(-49),text]
}
const resizeScheduler=createResizeScheduler(fitTerminal)
function fitTerminal(){
 if(!screenVisible||windowBlocked||disposed||!terminalReady.value||!paneVisible.value||document.visibilityState!=='visible'||!terminalElement.value?.clientWidth||!terminalElement.value?.clientHeight)return
 try{const dimensions=fit.proposeDimensions();if(dimensions&&Number.isFinite(dimensions.cols)&&Number.isFinite(dimensions.rows)&&(term.cols!==dimensions.cols||term.rows!==dimensions.rows))term.resize(dimensions.cols,dimensions.rows)}catch{/* Hidden windows will fit when visible. */}
}
async function send(data:string){if(inputLocked.value||!api||!sessionId.value||state.value!=='connected')return;const id=sessionId.value,revision=connectRevision;try{for(let i=0;i<data.length;i+=16384){if(inputLocked.value||disposed||id!==sessionId.value||state.value!=='connected')return;await api.write(id,data.slice(i,i+16384))}}catch{if(!inputLocked.value&&!disposed&&id===sessionId.value&&revision===connectRevision&&state.value==='connected')message.value=operationError.value='终端输入发送失败，请稍后重试'}}
let preparingLogin=false
let pendingLogin:ConnectionSetupRequest|undefined
function clearLogin(request?: Credentials) {
 if (request) { request.password=undefined; request.passphrase=undefined; request.keyToken=undefined }
}
watch(()=>securityState.locked,locked=>{
 if(!locked)return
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
  const id=await api.create(JSON.parse(JSON.stringify(host)),props.sftpOnly?'sftp':'terminal')
  if(!current()){await api.close(id);return}
  sessionId.value=id;emit('session',id)
  activity.reset();contextObserver?.reset();if(!props.sftpOnly)term.reset();addressHighlights?.refresh()
  if(!props.sftpOnly)await api.resize(id,term.cols,term.rows)
  if(!current())return
  const authentication:Credentials=useSaved?{useSaved:true}:attempt?.credentialId?{credentialId:attempt.credentialId}:{...(host.auth==='password'?{password:attempt?.password}:{keyToken:attempt?.keyToken,passphrase:attempt?.passphrase}),remember:Boolean(attempt?.save&&secure.value)}
  clearLogin(attempt)
  preparingLogin=false
  const connecting=api.connect(id,authentication)
  clearLogin(authentication)
  await connecting
  if(current()&&secure.value){const value=await window.termdesk!.vault.forHost(JSON.parse(JSON.stringify(host)));if(current())saved.value=value}
 }catch(error){if(current())setState('error',error instanceof Error?errorText(error):'连接启动失败')}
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
   else if(saved.value){autoAttempted=true;await connect()}
  }
 }catch{if(current()){secure.value=false;saved.value=null;credentials.value=[];credentialError.value='无法读取加密凭据，请检查凭据库；可使用本次输入连接'}}
 finally{if(current())credentialsLoading.value=false}
}
async function submitFidoPin(pin:string){
 const id=sessionId.value
 if(!needsFidoPin.value||!api||!id)return
 needsFidoPin.value=false
 message.value=''
 try{await api.submitPin(id,pin)}catch(error){
  if(id===sessionId.value && state.value==='authenticating' && !message.value){
   needsFidoPin.value=true
   notify(error instanceof Error?error.message:'PIN 提交失败','error')
  }
 }
}
function restartSetup(){if(disposed||connecting.value)return;autoAttempted=true;opened.value=false;setState('idle','');void loadSaved()}
function reconnect(){restartSetup();if(saved.value)void connect()}
function reconnectOnEnter(event:KeyboardEvent){
 if(event.type!=='keydown'||event.key!=='Enter'||event.repeat||event.isComposing||event.ctrlKey||event.altKey||event.metaKey||event.shiftKey||disposed||!props.active||!paneVisible.value||!opened.value||connecting.value||!['closed','error'].includes(state.value))return false
 event.preventDefault();event.stopPropagation();reconnect();return true
}
function pasteText(text: string) {
 if(inputLocked.value || disposed || !props.active || !paneVisible.value || securityState.locked || state.value!=='connected')return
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
 await loadTerminalFonts()
 if(disposed)return
 term=new Terminal({...terminalTypography,...terminalRenderOptions(selectedTheme.value),fontSize:terminalPreferences.value.fontSize,rightClickSelectsWord:false,cursorBlink:true,scrollback:5000,allowProposedApi:true,allowTransparency:false})
 fit=new FitAddon();search=new SearchAddon({highlightLimit:1000});term.loadAddon(fit);term.loadAddon(search);term.open(terminalElement.value!);search.onDidChangeResults(value=>{searchResult.value=value});document.addEventListener('keydown',shortcut)
 addressHighlights=createTerminalAddressHighlighter(term,selectedTheme.value.addressColor,paneVisible.value&&!windowBlocked&&document.visibilityState==='visible')
 document.addEventListener('visibilitychange',syncWindowVisibility)
 terminalElement.value!.addEventListener('paste',paste,true)
 contextObserver=observeTerminalContext(term,()=>requestTargetCheck())
 // Forward all terminal data unchanged. Only the remote screen can signal a switch.
 term.onData(data=>{if(!disposed&&!securityState.locked)void send(data)})
 term.onResize(({cols,rows})=>{if(api&&sessionId.value)void api.resize(sessionId.value,cols,rows).catch(()=>{})})
 term.attachCustomKeyEventHandler(e=>{
  if(reconnectOnEnter(e))return false
  // RDP sends Ctrl+V for both Mac paste shortcuts. Let Chromium dispatch
  // the native paste event once, before xterm can send ^V to the shell.
  if(isWindowsTerminalPaste(platform,e)){
   if(e.repeat)e.preventDefault()
   return false
  }
  if((e.metaKey&&!e.ctrlKey&&e.key.toLowerCase()==='j')||(e.ctrlKey&&e.key==='Tab'))return false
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
  if(event.type==='hardware-forwarding'){
    if(state.value==='connected'){
      forwarding.value=event.state
      if(event.error)notify(event.error,'error')
    }
    return
  }
  if(event.type==='terminal-input-lock'){
    inputLocked.value=event.locked
    return
  }
  if(event.type==='elevation-error'){notify(event.message,'error');return}
  if(event.type==='elevation-unavailable'){notify('未能开启 SSH 代理转发，本次终端无法请求 Mac 授权 su 或 sudo。请检查服务器是否允许转发。','error');return}
  if(event.type==='state'){setState(event.state,event.message);if(event.state==='connected')void nextTick(()=>{if(!disposed&&paneVisible.value&&event.id===sessionId.value){fitTerminal();const element=document.activeElement;const ownsFocus=!element||element===document.body||Boolean(terminalElement.value?.contains(element))||Boolean(workspaceElement.value?.querySelector('.connection-setup')?.contains(element));if(props.active&&ownsFocus)term.focus()}})}
  else if(event.type==='software-elevation'){signingHost.value=event.target?{...connectionHost.value,...event.target}:undefined;elevationRequest.value=event.requestId}
  else if(event.type==='elevation'){sudoPin.value='';portLoginTarget.value=event.login??'';remoteLoginMessage.value=event.remoteMessage??'';elevation.value=event.stage}
  else if(event.type==='fido-pin'){opened.value=false;needsFidoPin.value=true}
  else if(event.type==='data'){
    const bytes=Uint8Array.from(atob(event.data),c=>c.charCodeAt(0)),visible=activity.write(bytes)
    term.write(bytes,()=>{
      api?.ack(event.id,event.bytes)
      if(disposed||event.id!==sessionId.value)return
      if(event.prompt&&!inputLocked.value&&contextObserver?.prompt())firstPrompt()
      if(visible)emit('output')
    })
  }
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
function focusTerminal(){if(!forwarding.value.request && !elevationRequest.value && !disposed&&props.active&&paneVisible.value&&opened.value){term.focus();return true}return false}
function restoreTerminalFocus(event:Event){if(focusTerminal())event.preventDefault()}
function closeFromDetails(){detailsOpen.value=false;emit('close')}
defineExpose({showConnectionDetails,showSftpConnection,focusTerminal})
</script>
<template>
<section ref="workspaceElement" class="live-session" aria-label="SSH 连接工作区" @pointerdown.capture="requestFocus" @focusin="requestFocus">
 <Teleport :to="connectionTarget" :disabled="!connectionTarget"><ConnectionSetup v-show="!opened" v-model:credential-id="selectedCredentialId" :needs-fido-pin="needsFidoPin" @pin="submitFidoPin" :host="connectionHost" :state="state" :busy="connecting" :message="message" :logs="log" :credentials="credentials" :credentials-loading="credentialsLoading" :secure="secure" :can-save="Boolean(saveConnection)" :initial-credential-id="saved?.id" :sftp-only="sftpOnly" :groups="groups" @connect="connect" @protocol="!sftpOnly&&!connecting&&emit('protocol',$event)" @restart="restartSetup" @retry-credentials="loadSaved()" @close="$emit('close')"/></Teleport>
 <div v-if="!sftpOnly" v-show="opened" class="live-terminal" :style="{background:selectedTheme.colors.background}">
  <Teleport to="#terminal-title-actions"><div v-show="active&&opened" class="terminal-title-buttons">
   <Button v-if="forwarding.enabled" variant="ghost" size="icon" aria-label="关闭硬件钥匙转发" title="硬件钥匙转发已开启，点击关闭" :disabled="switchingForwarding" @click="setForwarding(false)"><KeyRound/></Button>
   <Button v-if="state!=='connected'" variant="ghost" size="icon" aria-label="重新连接" title="重新连接" @click="reconnect"><RotateCw/></Button><Button variant="ghost" size="icon" :aria-label="toolsOpen?'收起终端工具':'展开终端工具'" :title="toolsOpen?'收起终端工具':'展开终端工具'" :aria-expanded="toolsOpen" @click="toolsOpen=!toolsOpen"><PanelRightClose v-if="toolsOpen"/><PanelRightOpen v-else/></Button></div></Teleport>
  <div class="terminal-workspace">
   <div ref="canvas" class="terminal-canvas" style="position:relative"><TerminalClipboardMenu :active="active && paneVisible && opened" :connected-session="!inputLocked && state==='connected'?sessionId:''" :get-selection="() => term?.getSelection() || ''" @paste="pasteText" @focus="focusTerminal"><div ref="terminalElement" class="xterm-container"/></TerminalClipboardMenu><p v-if="inputLocked" class="terminal-ended" role="status">运维操作正在使用当前终端，输入已暂停</p><p v-else-if="state==='closed'||state==='error'" class="terminal-ended">连接已结束，终端内容已保留。按回车重新连接。</p></div>
   <Transition name="terminal-drawer" @after-enter="focusSearch"><ResizableSidebar v-show="toolsOpen" side="right" aria-label="终端工具">
    <nav :style="{'--tool-index':toolTabs.findIndex(item=>item.id===tool)}" class="terminal-tool-tabs" aria-label="终端工具切换"><Button v-for="item in toolTabs" :key="item.id" variant="ghost" size="icon" :aria-label="item.name" :disabled="restricted && managementTab(item.id)" :title="restricted && managementTab(item.id)?'返回原 SSH 主机后可用':item.name" :aria-pressed="tool===item.id" :class="{selected:tool===item.id}" @click="accountTool=null;tool=item.id"><component :is="item.icon"/></Button></nav>
    <LinuxUserCleanup v-if="!restricted && state==='connected' && accountTool==='cleanup'" :key="sessionId" :session-id="sessionId" :shell-root="shellRoot" @check-shell="requestTargetCheck(0)" :address="connectionHost.address" :port="connectionHost.port" @back="accountTool=null"/>
    <template v-if="state==='connected'">
     <LinuxAccountPanel v-for="id in (restricted?[]:loginPanels)" v-show="accountTool===id" :recovery="accountRecovery?.recoveryTool===id?accountRecovery:undefined" @recovery="accountRecovery=$event" :tool="id" :key="sessionId+id" :shell-root="shellRoot" @check-shell="requestTargetCheck(0)" :host="connectionHost" :session-id="sessionId" :visible="accountTool===id && sessionToolsOpen" :vault-revision="vaultRevision" @back="accountTool=null" @port-saved="rememberSshPort" @login-saved="rememberInitializedLogin" @open-account="openAccountSession"/>
    </template>
    <Transition v-if="!accountTool" name="terminal-panel" mode="out-in" @after-enter="focusSearch">
      <section v-if="!restricted && tool==='firewall' && state==='connected'" :key="'firewall-'+sessionId" class="ops-panel firewall-panel" aria-label="防火墙快捷设置">
        <Firewall :shell-root="shellRoot" :visible="sessionToolsOpen" :session="sessionId" :host="connectionHost.address" :templates="firewallTemplates??[]"/>
      </section>
      <MachinePerformance v-else-if="tool==='performance' && state==='connected'" :key="'performance-'+sessionId"
        @file="emit('file',$event)" @directory="emit('directory',$event)"
        :session="sessionId" :host="connectionHost.address" :visible="sessionToolsOpen"/>
      <OperationsPanel :forwarding="forwarding" :switching="switchingForwarding" @toggle-forwarding="setForwarding" :recovery-tool="accountRecovery?.recoveryTool" v-else-if="!restricted&&tool==='ops'&&state==='connected'" :key="sessionId" :shell-root="shellRoot" :session="sessionId" :visible="sessionToolsOpen" @config-file="emit('configFile',$event)" @account="accountTool=$event"/><p v-else-if="tool==='ops' || tool==='firewall' || tool==='performance'" class="terminal-tool-hint">请先连接 SSH 终端</p><SnippetsPanel v-else-if="tool==='snippets'" key="snippets" :connected="state==='connected'" :selected-id="selectedSnippetId" @paste="pasteCommand"/>
      <TerminalSearchPanel v-else-if="tool==='search'" ref="searchField" v-model="query" v-model:case-sensitive="caseSensitive"
        :search-result="searchResult" @find="find" @close="toolsOpen=false;term.focus()"/>
      <TerminalHistoryPanel v-else-if="tool==='history'" v-model:filter="historyFilter" v-model:expanded="expandedHistory"
        :history="history" :connected="state==='connected'" :history-loading="historyLoading" :history-loaded="historyLoaded"
        :history-save-busy="historySaveBusy" @refresh="refreshHistory" @paste="pasteCommand" @save="saveHistorySnippet"/>
   </Transition></ResizableSidebar></Transition>
  </div>
 </div>
 <ForwardingDialog v-if="active && forwarding.request && !securityState.locked" :key="forwarding.request.requestId"
   :request="forwarding.request" :session="sessionId" :source="connectionHost" :container="canvas"
   :switching="switchingForwarding" @disable="setForwarding(false)" @close-auto-focus="restoreTerminalFocus"/>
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
