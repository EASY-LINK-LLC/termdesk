import { matchingEndpoint } from './sshSessionBinding'
import { TeamProfiles } from './team/profiles'
import { TeamWorkspace } from './team/workspace'
import {pinLabels,touchLabels,policyWarning,certificateYears} from '../shared/pivCard'
import { refreshLoginCard } from './pivRefresh'
import { sshRoutePrefix } from '../shared/hostSystem'
import { existsSync } from 'node:fs'
import { configureWindowsStorage, clearWindowsTemp, terminalSettingsFile } from './windowsStorage'
import { configureWindowsDisplay, installLockRepaint } from './windowsDisplay'
import {backupCommand,parseBackupCommand} from './vmrackBackup'
import {withVmrackLogin,type WebFetch} from './vmrackWebSession'
import type {BackupResult} from '../shared/vmrackBackup'
import {enablePrivateIp} from './vmrackPrivateIp'
import {confirmMetalPurchase} from './vmrackMetalConfirm'
import {confirmVmrack} from './vmrackConfirmation'
import rollbackPage from './vmrackRollbackConfirm.html?asset'
import {createRecharge} from './vmrackRecharge'
import {PurchaseSession,purchaseCatalog,lookupOrder,listOrders} from './vmrackPurchase'
import {purchaseNames,purchaseFields,fixedSettings} from '../shared/vmrackPurchase'
import {formatVmrackBalance,vmrackRegionLabel} from '../shared/vmrack'
import {metalDetail,metalIps,metalUrl,metalWebAction,metalId,metalLimits,parseMetalAction} from './vmrackMetal'
import {serverDetail,serverRows,serverCommand,serverWebUrl,reinstallServer} from './vmrackDetail'
import {snapshotCommand,diskCommand,listResources,editResource,createResource,firewallDetail,firewallBindings,firewallCommand} from './vmrackResources'
import {vmrackSites,newAccountCache,accountInfo,connectionInfo,saveAccount,savedProfile,renameAccount,removeAccount,getVmrackUserInfo,listVmrack,makeProfile,readVmrackRecord,vmrackDocument} from './vmrack'
import { app, BrowserWindow, ipcMain, dialog, shell, powerMonitor, safeStorage } from 'electron'
import { execFile } from 'node:child_process'
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { mkdir, readFile, writeFile, rename, stat, realpath } from 'node:fs/promises'
import { mergeWorkspace } from '../shared/workspaceMerge'
import { createEmptyWorkspace, isSshHost, parseWorkspace, type Host } from '../shared/model'
import type { WindowBootstrap } from '../shared/window'
import { RdpPortSettings } from './rdpPortSettings'
import { createRdpService, type RdpRuntime } from './rdp'
import { validateAccountInput } from './linuxAccount'
import type { LinuxAccountInput, LinuxAccountResult } from '../shared/linuxAccount'
import { RdpElevation,verifyLogin,pinRetryPayload,type LoginRequest } from './rdpLogin'
import { fidoDisplayName, accountLoginHardware, listFidoCredentials, rememberRemoteKeys, type StoredResidentCredential } from './fidoCredentials'
import { outgoingPublicKeys, publicKeyPacket } from './rdpPublicKeys'
import { accountLoginKeys, isFidoReference } from '../shared/vault'
import { FidoAgent, type HardwareIdentity } from './fidoAgent'
import { approveMacLogin, fidoMode, windowsSelectLogin, windowsLogin, windowsElevation, matchFido, manageFido, signCard, signFido, waitForFido, type SubmitFidoPin, type LoginReference } from './fido'
import { Vault } from './vault'
import { takeVaultPrivateKey } from './vaultInput'
import { SecureNative, workspaceChanged, validPair, type HardwareKey, type PivPrompt } from './secureNative'
import { WorkspaceDatabase } from './workspaceDatabase'
import { ApiSession } from './apiClient'
import { ToolSession } from './toolbox'
import { DataSources } from './dataSources'
import { SecurityManager } from './security'
import { maxWorkspaceKeys, validKeyName, taskLabels, YUBIKEY_ERROR_PRESENTED, type YubiKeyPromptEvent, type YubiKeyRole, type SecurityTask, type SecurityState } from '../shared/security'
import { Snippets } from './snippets'
import { FileService, localHomeDirectory, localFileName } from './files'
import { FinderDragController, loadFinderDragBridge, type FinderDragBridge } from './finderDrag'
import { readHistory } from './history'
import { SerialSessions } from './serial'
import { HostSystems } from './hostSystems'
import { HostTrust, SshSessions } from './ssh'
import type { Credentials } from '../shared/ssh'
import { createDebugLog, failureDetails } from './debugLog'
import { isOpsKind } from './operations'
function fidoRoot(){return app.isPackaged?join(process.resourcesPath,'fido2'):join(app.getAppPath(),'native/fido2')}
app.setName('TermDesk')
if(process.platform==='win32')configureWindowsDisplay(app,process.env.SESSIONNAME)
const MAX_WINDOWS=8,MAX_PROCESS_SESSIONS=128
interface WindowContext {
 apiClient:ApiSession
 toolbox:ToolSession
 dataSources:DataSources
 window:BrowserWindow; team:TeamWorkspace; rdp:RdpRuntime; rdpPorts:RdpPortSettings; serial:SerialSessions; selectionEpoch:number; rendererObstructed:boolean; modalDepth:number; sessions:SshSessions; files:FileService; finderDrag?:FinderDragController; keyFiles:Map<string,Buffer>; sessionIds:Set<string>; revision:number; windowTransitioning:boolean; bootstrap:WindowBootstrap
}
const signedSessions=new Set<string>()
const remoteElevation=new RdpElevation()
const contexts=new Map<number,WindowContext>()
const cleanupTasks=new Set<Promise<void>>()
const trustOwner=new AsyncLocalStorage<{context:WindowContext;revision:number;accessRevision:number}>()
let queue:Promise<void>=Promise.resolve()
let trust:HostTrust
let vault:Vault
let snippets:Snippets
let security:WorkspaceDatabase
const imports=new Map<number,ReturnType<WorkspaceDatabase['inspectBackup']>>()
let workspaceRevision=0
interface SecurityFlow {
 owner:WindowContext
 kind:SecurityTask
 token:string
 abort:AbortController
 registrations?:{key:HardwareKey;name:string}[]
 keyChange?:Awaited<ReturnType<WorkspaceDatabase['prepareKeyChange']>>
 passwordSwitch?:Awaited<ReturnType<WorkspaceDatabase['preparePasswordSwitch']>>
}
let flow:SecurityFlow|undefined
interface SecurityRequest { context:WindowContext; revision:number; role:YubiKeyRole; removalSerial?:number; elevationTarget?:string; promptId?:string; selectDevice?:(serial:number)=>void; fidoAbort?:AbortController; submitFidoPin?:SubmitFidoPin; submitLoginPin?:(pin:string)=>void; cancelled?:boolean }
let securityOwner:SecurityRequest|undefined
// All TermDesk windows share the same physical reader.
let keyReadyAt = 0
function startKeyCooldown() {
 if (Date.now() >= keyReadyAt) keyReadyAt = Date.now() + 15_000
}
function keyCoolingDown(context:WindowContext,revision:number) {
 if (Date.now() >= keyReadyAt) return false
 if (current(context,revision)) context.window.webContents.send('security:yubikey-prompt',{stage:'cooldown',until:keyReadyAt})
 return true
}
function sendKeyPrompt(request:SecurityRequest, event:YubiKeyPromptEvent) {
 if(current(request.context,request.revision))request.context.window.webContents.send('security:yubikey-prompt',event)
}
function beginKeyPrompt():PivPrompt {
 const request=securityOwner
 if(!request || request.cancelled)throw new Error('没有正在进行的安全操作')
 if(keyCoolingDown(request.context,request.revision))throw new Error(YUBIKEY_ERROR_PRESENTED)
 const id=randomUUID()
 request.promptId=id
 sendKeyPrompt(request,{id,stage:'insert',role:request.role,removalSerial:request.removalSerial,elevationTarget:request.elevationTarget})
 return {
  touch:()=>{if(securityOwner===request&&!request.cancelled)sendKeyPrompt(request,{id,stage:'touch'})},
  devices:(choices,selected,select)=>{
   if(securityOwner!==request||request.cancelled)return
   request.selectDevice=choices.length>1?select:undefined
   sendKeyPrompt(request,{id,stage:'devices',choices,selected})
  }
 }
}
let hostSystems:HostSystems
let platformAccess=new AbortController()
// Public-only credentials need a PIN to discover the handle once per unlocked window.
let cardReferences=new WeakMap<WindowContext,Map<string,LoginReference>>()
let securityRevision=0
let idleTimer:ReturnType<typeof setInterval>|undefined
const unlockWaiters=new Set<()=>void>()
const confirmations=new Map<AbortController,WindowContext>()
let finderDragBridge:FinderDragBridge|null=null
function traceNativeDrag(stage:string,_token:string,detail=''){debugLog?.write('finder-drag',{stage,detail})}
function validHost(host:unknown):Host { return parseWorkspace({version:1,hosts:[host],groups:(host as {group?:string})?.group?[(host as {group:string}).group]:[],theme:'dark',demo:false}).hosts[0] }
function alive(context:WindowContext){return !context.window.isDestroyed()&&!context.window.webContents.isDestroyed()&&contexts.get(context.window.webContents.id)===context}
function current(context:WindowContext,revision:number){return alive(context)&&context.revision===revision}
function requireCurrent(context:WindowContext,revision:number,accessRevision=securityRevision){if(!current(context,revision))throw new Error('窗口已关闭或页面已重新载入');security.assertUnlocked();if(accessRevision!==securityRevision)throw new Error('应用已锁定，请解锁后重新操作')}
function check(event:Electron.IpcMainInvokeEvent|Electron.IpcMainEvent,allowLocked=false):WindowContext {
 const context=contexts.get(event.sender.id)
 if(!context||!alive(context)||event.sender!==context.window.webContents||event.senderFrame!==context.window.webContents.mainFrame)throw new Error('不允许的调用来源')
 if(!allowLocked){if(!security)throw new Error('安全存储尚未就绪');security.assertUnlocked()}
 return context
}
function windowSecurity(context:WindowContext,state=security.status()):SecurityState{
 return {...state,lockEpoch:securityRevision,otherTask:flow&&flow.owner!==context?flow.kind:undefined}
}
function broadcastSecurity(state=security.status()){
 for(const context of contexts.values())if(alive(context))context.window.webContents.send('security:state',windowSecurity(context,state))
}
function stopTeam(context:WindowContext){
 const exit=context.team.logout().catch(()=>false).then(()=>{})
 cleanupTasks.add(exit)
 void exit.finally(()=>cleanupTasks.delete(exit))
}
function cancelSecurityRequests(){
 for(const context of contexts.values()){context.apiClient.dispose();context.toolbox.dispose();context.dataSources.disconnect();stopTeam(context)}
 cardReferences=new WeakMap()
 platformAccess.abort();platformAccess=new AbortController()
 securityOwner?.fidoAbort?.abort();securityOwner=undefined
 flow?.abort.abort();flow=undefined;imports.clear()
 securityRevision++
 for(const controller of confirmations.keys())controller.abort()
}
function securityChanged(state:SecurityState){
 for(const context of contexts.values()){context.rdp.setSuspended(state.locked)}
 if(state.locked){
  cancelSecurityRequests()
  for(const context of contexts.values()){context.sessions.lock();for(const key of context.keyFiles.values())key.fill(0);context.keyFiles.clear()}
 }
 broadcastSecurity(state)
 if(!state.locked)wakeUnlockWaiters()
}
function wakeUnlockWaiters(){for(const wake of unlockWaiters)wake();unlockWaiters.clear()}
async function waitForUnlock(context:WindowContext,revision:number,signal?:AbortSignal) {
 while(current(context,revision)&&security.status().locked&&!signal?.aborted){
  await new Promise<void>(resolve=>{
   const wake=()=>{unlockWaiters.delete(wake);signal?.removeEventListener('abort',wake);resolve()}
   unlockWaiters.add(wake);signal?.addEventListener('abort',wake,{once:true})
  })
 }
 return current(context,revision)&&!signal?.aborted
}
async function confirmUnlocked(context:WindowContext,revision:number,options:Electron.MessageBoxOptions|((signal:AbortSignal)=>Promise<boolean>),resume=true):Promise<Electron.MessageBoxReturnValue>{
 while(await waitForUnlock(context,revision)){
  const controller=new AbortController(),accessRevision=securityRevision
  confirmations.set(controller,context)
  let result:Electron.MessageBoxReturnValue|undefined
  context.modalDepth++;context.rdp.setObstructed(true)
  try{result=typeof options==='function'?{response:await options(controller.signal)?1:0,checkboxChecked:false}:await dialog.showMessageBox(context.window,{...options,signal:controller.signal})}
  catch(error){if(accessRevision===securityRevision&&current(context,revision))throw error}
  finally{confirmations.delete(controller);context.modalDepth--;context.rdp.setObstructed(context.rendererObstructed||context.modalDepth>0)}
  if(!current(context,revision))break
  if(accessRevision!==securityRevision){if(!resume)throw new Error('应用已锁定，请解锁后重新确认');continue}
  if(result)return result
 }
 return{response:typeof options==='function'?0:options.cancelId??0,checkboxChecked:false}
}
const lockedChannels=new Set(['security:begin','security:end','security:focus','security:status','security:setup','security:unlock','security:pair','security:hardware','security:cancel','security:select-device','database:select','database:import','security:lock','window:bootstrap','window:geometry','window:titlebar-colors','vault:available','serial:close','ssh:resize','ssh:close','ssh:cancel-scan','files:cancel','rdp:info','rdp:activate','rdp:bounds','rdp:close','rdp:release-input','rdp:present','rdp:obstruct'])
// Accepted background reads/writes finish normally; user-granted capabilities and
// clipboard/external-open actions must not survive a lock/unlock boundary.
const metalChannels=['vmrack:metal-detail','vmrack:metal-ips','vmrack:metal-logs','vmrack:metal-command','vmrack:metal-open','vmrack:metal-limits'] as const
const epochBoundChannels=new Set(['piv:card',...metalChannels,'vmrack:metal-web','vmrack:metal-reinstall','vmrack:metal-renewal-quotes','vmrack:backup-command','vmrack:snapshot-command','vmrack:enable-private-ip','vmrack:disk-command','vmrack:disk-renewal-quotes','vmrack:reinstall','vmrack:renewal-quotes','vmrack:detail','vmrack:server-rows','vmrack:server-command','vmrack:server-web','vmrack:recharge','vmrack:quote','vmrack:purchase','vmrack:purchase-with-password','vmrack:order','vmrack:orders','vmrack:catalog','vmrack:firewall-detail','vmrack:firewall-bindings','vmrack:firewall-command','vmrack:resources','vmrack:create-resource','vmrack:edit-resource','vmrack:list','vmrack:summary','vmrack:rename','vmrack:transfer-token','vmrack:user-info','vmrack:connection','ssh:confirm-elevation','vault:export-credential','vault:reveal-root','fido:list','fido:approve-login','fido:manage','vault:yubikey-hosts','vault:public','ssh:key','files:default-local','files:choose','files:local-ancestor'])
const keyTasks = [
 ['security:prepare-key','manage'],['security:register-key','manage'],['security:confirm-key','manage'],
 ['security:rename-key','manage'],['security:remove-key','manage'],['security:verify-switch','password']
] as const
const securityOperations=new Set(['piv:card',...keyTasks.map(([channel])=>channel),'ssh:confirm-elevation','vault:export-credential','vault:reveal-root','fido:approve-login','fido:manage','security:setup','security:unlock','security:pair','security:hardware','security:password','security:minutes','database:export','database:import'])
const taskChannels=new Map<string,SecurityTask>([...keyTasks,['database:select','import'],['database:import','import'],['database:export','export'],['security:pair','pair'],['security:hardware','pair'],['security:password','password']])
const vaultMutations=new Set(['fido:manage','vault:save','vault:update','vault:generate','vault:unbind','vault:rename','vault:remove','vault:bind'])
function notifyVaultChanged(owner:WindowContext){
 if(!security.status().locked)for(const context of contexts.values()){
  if(context!==owner&&alive(context))context.window.webContents.send('vault:changed')
 }
}
function guardedHandle(channel:string,listener:(event:Electron.IpcMainInvokeEvent,...args:any[])=>unknown){
 async function invoke(event:Electron.IpcMainInvokeEvent,...args:any[]){
  const context=check(event,lockedChannels.has(channel)),revision=context.revision,accessRevision=securityRevision
  // The hardware bridge has one cancellation signal. Only its owner may cancel it.
  const exclusive=securityOperations.has(channel)
  const kind=taskChannels.get(channel)
  if(flow&&(exclusive||kind)&&flow.owner!==context)throw new Error('另一窗口正在'+taskLabels[flow.kind])
  if(kind&&(!flow||flow.kind!==kind||flow.token!==args.pop()))throw new Error('操作已结束，请重新打开弹窗')
  if(flow&&exclusive&&!kind)throw new Error('请先完成当前安全操作')
  if(exclusive && securityOwner)throw new Error('已有安全操作正在进行，请稍后重试')
  const role:YubiKeyRole = channel==='security:remove-key'?'removal':channel==='security:prepare-key'?'original':
   channel==='security:register-key'?(flow?.keyChange?.role==='backup'?'new-backup':'new-primary'):
   (channel==='fido:manage'||channel==='fido:approve-login')?'fido':channel==='security:pair' ? (args[0]==='backup'?'backup':'primary') : channel==='database:import'?'backup-file':'paired'
  const request:SecurityRequest|undefined=exclusive?{context,revision,role,removalSerial:role==='removal'?args[0]:undefined}:undefined
  if(request)securityOwner=request
  try{
   const result=await listener(event,...args)
   if(request?.cancelled)throw new Error('YubiKey 验证已取消')
   if(epochBoundChannels.has(channel)||channel.startsWith('sources:')||channel.startsWith('api:')||channel.startsWith('tools:'))requireCurrent(context,revision,accessRevision)
   if(vaultMutations.has(channel))notifyVaultChanged(context)
   if(request?.promptId)sendKeyPrompt(request,{id:request.promptId,stage:'closed'})
   return result
  }catch(error){
   if(!request?.promptId)throw error
   const id=request.promptId
   if(request.cancelled||securityOwner!==request)sendKeyPrompt(request,{id,stage:'closed'})
   else sendKeyPrompt(request,{id,stage:'failed',message:error instanceof Error?error.message:'YubiKey 操作失败'})
   throw new Error(YUBIKEY_ERROR_PRESENTED)
  }finally{if(request&&securityOwner===request)securityOwner=undefined}
 }
 ipcMain.handle(channel,debugLog ? (event,...args)=>debugLog.ipc(channel,event.sender.id,()=>invoke(event,...args),
  channel==='ssh:operation' && isOpsKind(args[1]) ? args[1] : undefined) : invoke)
}
function sshEndpoint(host:Host){
 const address=host.address.trim().toLowerCase().replace(/^\[|\]$/g,'').replace(/\.$/,'')
 const prefix=sshRoutePrefix(host)
 try{return prefix+new URL('http://'+(address.includes(':')?'['+address+']':address)).hostname+':'+host.port}
 catch{return prefix+address+':'+host.port}
}
// A pending local save must finish before a second session rotates the same server.
const rootRotations = new Map<string, {session:string; active:boolean}>()
async function runAccountOperation(context:WindowContext,id:string,run:()=>Promise<LinuxAccountResult>) {
 const endpoint = sshEndpoint(context.sessions.host(id))
 const previous = rootRotations.get(endpoint)
 if (previous && (previous.active || (previous.session !== id && [...contexts.values()].some(other => other.sessionIds.has(previous.session))))) {
  throw new Error('该服务器有其他初始化操作，请先完成或关闭原会话')
 }
 const rotation = {session:id,active:true}
 rootRotations.set(endpoint,rotation)
 let pendingSave = previous?.session === id
 try {
  const result = await run()
  pendingSave = Boolean(result.pendingStep && result.recoveryTool!=='policy')
  return result
 } finally {
  rotation.active = false
  if (!pendingSave || !context.sessionIds.has(id)) rootRotations.delete(endpoint)
 }
}
function releaseAccountOperations(ids:Set<string>) {
 for (const [endpoint,rotation] of rootRotations) {
  if (!rotation.active && ids.has(rotation.session)) rootRotations.delete(endpoint)
 }
}
async function loginHardware(context:WindowContext,revision:number,entries:StoredResidentCredential[]):Promise<HardwareIdentity> {
 const root=fidoRoot(),runtime=fidoRuntime()
 const operationSignal=(signal:AbortSignal)=>process.platform==='win32'?AbortSignal.any([signal,platformAccess.signal]):signal
 const unlocked=async(signal:AbortSignal)=>{
  if(!await waitForUnlock(context,revision,signal))throw new Error('窗口已关闭或操作已取消')
  requireCurrent(context,revision)
 }
 const access=securityRevision
 const mode=await fidoMode(root,runtime,platformAccess.signal)
 requireCurrent(context,revision,access)
 const first=entries[0]
 if(mode==='client'){
  const remoteIdentity=(entry:StoredResidentCredential):HardwareIdentity=>{
   const route='mac'
   if(!entry.publicKey)throw new Error('远程登录钥匙无效')
   return {
   publicKey:entry.publicKey,remoteRoute:route,
   remoteMessage:'请在客户端确认登录并触摸钥匙，必要时输入 PIN',
   beforePrompt:()=>{if(keyCoolingDown(context,revision))throw new Error('YubiKey 正在准备，请稍后重试')},
   remoteLogin:async(request,data,signal,pinRetry)=>{
    const access=securityRevision
    requireCurrent(context,revision,access)
    const result=await windowsLogin(request,data,route,root,runtime,operationSignal(signal),pinRetry)
    requireCurrent(context,revision,access)
    return result
   },
   remoteSudo:async(request,data,signal,proofs)=>{
    const access=securityRevision
    requireCurrent(context,revision,access)
    const result=await windowsElevation(request,data,root,runtime,operationSignal(signal),proofs)
    requireCurrent(context,revision,access)
    return result
   },
   sign:async()=>{throw new Error('远程凭据不支持通用签名')}
   }
  }
  const primary=remoteIdentity(first)
  if(entries.length>1){
   primary.remoteMessage='请在客户端插入一把已关联的 YubiKey 并确认登录'
   primary.remoteSelect=async(request,signal)=>{
    const access=securityRevision
    requireCurrent(context,revision,access)
    const alternates=entries.slice(1).map(entry=>({publicKey:entry.publicKey!,route:'mac' as const}))
    const selected=await windowsSelectLogin({...request,alternates},root,runtime,operationSignal(signal))
    requireCurrent(context,revision,access)
    const identity=remoteIdentity(entries[selected.index])
    const login=identity.remoteLogin!
    identity.remoteLogin=async(request,data,signal,pinRetry)=>{
      requireCurrent(context,revision,access)
      if(pinRetry)return login(request,data,signal,true)
      const signature=await selected.sign(data)
      requireCurrent(context,revision,access)
      return signature
    }
    return identity
   }
  }
  return primary
 }
 const card=mode==='card'
 const withReference=(entry:StoredResidentCredential)=>{
  const ref=cardReferences.get(context)?.get(entry.id)
  return !entry.handle && ref && ref.publicKey===entry.publicKey && ref.application===entry.application &&
    (!entry.credentialIdHash || ref.id===entry.credentialIdHash) ? {...entry,...ref} : entry
 }
 if(!card)entries=entries.filter(entry=>entry.handle)
 if(!entries.length)throw new Error('请在密钥管理中点击「读取钥匙」，然后重新连接')
 const identity=(entry:typeof entries[number]):HardwareIdentity=>({
  beforePrompt:()=>{
   if(keyCoolingDown(context,revision))throw new Error('YubiKey 正在准备，请稍后重试')
  },
  publicKey:entry.publicKey!,touchOnly:!entry.requiresPin,sudo:true,
  signCard:card?async(challenge,signal,pin,touch,forcePin)=>{
   await unlocked(signal)
   const active=operationSignal(signal)
   return signCard(withReference(entry),challenge,root,runtime,active,pin,touch,forcePin,ref=>{
    active.throwIfAborted()
    requireCurrent(context,revision)
    const refs=cardReferences.get(context)??new Map<string,LoginReference>()
    refs.set(entry.id,ref)
    cardReferences.set(context,refs)
   })
  }:undefined,
  waitForDevice:async signal=>{await unlocked(signal);return waitForFido(root,runtime,operationSignal(signal),card)},
  sign:async(pin,challenge,signal,touch)=>{
   await unlocked(signal)
   signal.throwIfAborted()
   return signFido(entry,pin,challenge,root,runtime,operationSignal(signal),touch,card)
  }
 })
 const hardware=identity(entries[0])
 if(entries.length>1)hardware.select=async(pin,signal)=>{
  await unlocked(signal)
  const matched=await matchFido(card?entries.map(withReference):entries,pin,root,runtime,operationSignal(signal),card)
  signal.throwIfAborted()
  return identity(matched)
 }
 return hardware
}
async function teamHardwareLogin(context:WindowContext,revision:number,entry:StoredResidentCredential,target:string,signal:AbortSignal){
 const identity=await loginHardware(context,revision,[entry])
 signal.throwIfAborted()
 if(identity.remoteRoute)throw Error('团队登录请使用本机连接的 YubiKey')
 const access=securityRevision
 return {publicKey:identity.publicKey,async sign(data:Buffer){
  signal.throwIfAborted()
  requireCurrent(context,revision,access)
  if(flow||securityOwner)throw Error('请先完成当前安全操作')
  const controller=new AbortController()
  const request:SecurityRequest={context,revision,role:'fido',fidoAbort:controller}
  const active=AbortSignal.any([signal,controller.signal])
  const agent=new FidoAgent(identity,()=>{
   active.throwIfAborted()
   request.submitLoginPin=pin=>agent.submitPin(pin)
   sendKeyPrompt(request,{id:request.promptId!,stage:'login-pin'})
  },()=>{
   if(!active.aborted)sendKeyPrompt(request,{id:request.promptId!,stage:'touch'})
  })
  const cancel=()=>{if(agent.waitingForKey)startKeyCooldown();agent.cancel()}
  active.addEventListener('abort',cancel,{once:true})
  securityOwner=request
  try{
   if(keyCoolingDown(context,revision))throw Error('YubiKey 正在准备，请稍后重试')
   const id=request.promptId=randomUUID()
   sendKeyPrompt(request,{id,stage:'insert',role:'fido',loginTarget:target,keyName:entry.name})
   const signature=await agent.signLogin(data)
   active.throwIfAborted()
   requireCurrent(context,revision,access)
   return signature
  }finally{
   active.removeEventListener('abort',cancel)
   agent.cancel()
   if(securityOwner===request)securityOwner=undefined
   if(request.promptId)sendKeyPrompt(request,{id:request.promptId,stage:'closed'})
  }
 }}
}
function createServices(owner:()=>WindowContext,window:BrowserWindow,revision:number){
 let finderDrag:FinderDragController|undefined
 const sessions=new SshSessions(event=>{
  const context=owner();if(!current(context,revision))return
  if(event.type==='state')debugLog?.write('ssh.state',{windowId:window.webContents.id,session:event.id,state:event.state,...failureDetails(event.message)})
  if(event.type==='system'){
   void hostSystems.remember(sessions.host(event.id),event.system).catch(()=>{})
   return
  }
  if(event.type==='state'&&['closed','error'].includes(event.state)){context.files.cancelSession(event.id);finderDrag?.cancelSession(event.id)}
  if(event.type==='hardware-forwarding' && event.state.request){
   // A matching address is a display hint only. OpenSSH on A owns host trust.
   const request=event.state.request
   let matchedEndpoint:string|undefined
   try{matchedEndpoint=matchingEndpoint(security.read('known-hosts-v1.json'),request.fingerprint)}catch{}
   event={...event,state:{...event.state,request:{...request,matchedEndpoint}}}
  }
  window.webContents.send('ssh:event',event)
 },async(target,key)=>{const context=owner(),accessRevision=securityRevision;if(!current(context,revision))return false;const accepted=await trustOwner.run({context,revision,accessRevision},()=>trust.verify(target,key));return accepted&&current(context,revision)}, async (host,password,login) => {
  const created = await vault.saveRotatedRoot(host,password,login)
  if (created) {
   const snapshot = {data:created,revision:++workspaceRevision}
   for (const target of contexts.values()) if (alive(target)) target.window.webContents.send('workspace:changed',snapshot)
  }
  for (const target of contexts.values()) if (alive(target)) target.window.webContents.send('vault:changed')
 },id=>security.rootDraft(id), (ids,username)=>{
  const entries=accountLoginHardware(listFidoCredentials(security),ids,username)
  return loginHardware(owner(),revision,entries)
 },async(host,id)=>{
  const context=owner(),access=securityRevision
  const key=await vault.resolveCredential(host,id)
  requireCurrent(context,revision,access)
  if(host.auth==='password' && key.password)return {password:key.password}
  if(!key.privateKey)throw new Error('登录私钥不可用')
  return {privateKey:key.privateKey,passphrase:key.passphrase}
 },security,async(host,port)=>{
  requireCurrent(owner(),revision)
  const updated=await vault.saveSshPort(host,port)
  if (updated) {
   const snapshot={data:updated,revision:++workspaceRevision}
   for (const target of contexts.values()) if (alive(target)) {
    target.window.webContents.send('workspace:changed',snapshot)
    target.window.webContents.send('vault:changed')
   }
  }
 })
 const files=new FileService(id=>sessions.getSftp(id),transfer=>{const context=owner();if(current(context,revision))window.webContents.send('files:event',transfer)},async(message,detail)=>{
  const context=owner();if(!await waitForUnlock(context,revision))return false
  const result=await confirmUnlocked(context,revision,{type:'warning',message,detail,buttons:['取消','确认'],defaultId:0,cancelId:0,noLink:true})
  return await waitForUnlock(context,revision)&&result.response===1
 },windowsStorage?.temp,(source,target)=>sshEndpoint(sessions.host(source))===sshEndpoint(sessions.host(target)),id=>sshEndpoint(sessions.host(id)))
 if(finderDragBridge)finderDrag=new FinderDragController({bridge:finderDragBridge,files,nativeHandle:()=>window.getNativeWindowHandle(),verifySession:id=>{if(!current(owner(),revision))throw new Error('窗口已关闭或页面已重新载入');sessions.host(id)},trace:traceNativeDrag,notify:event=>{traceNativeDrag(event.type,event.token,event.type==='end'?(event.cancelled?'cancelled':'copy'):'');if(current(owner(),revision))window.webContents.send('files:native-drag-event',event)}})
 const rdpPorts=new RdpPortSettings(window)
 const rdp=createRdpService(window,event=>{
  if(event.type==='state'){
   debugLog?.write('rdp.state',{windowId:window.webContents.id,session:event.id,state:event.state,code:event.code})
   if(['closed','error','certificate-required'].includes(event.state))rdpPorts.end(event.id)
  }
  const context=owner();if(current(context,revision))window.webContents.send('rdp:event',event)
 },()=>{const context=owner();if(current(context,revision)&&!security.status().locked)security.activity()},security)
 const serial = new SerialSessions(event => {
   if (current(owner(), revision)) window.webContents.send('serial:event', event)
 })
 const team=new TeamWorkspace(window,event=>{
   if(current(owner(),revision)&&!security.status().locked)window.webContents.send('team:event',event)
 },()=>vault,new TeamProfiles(security),(entry,target,signal)=>teamHardwareLogin(owner(),revision,entry,target,signal))
 const dataSources=new DataSources(security,id=>{
   if(current(owner(),revision)&&!security.status().locked)window.webContents.send('sources:closed',id)
 })
 const toolbox=new ToolSession(update=>{
   if(current(owner(),revision)&&!security.status().locked)window.webContents.send('tools:socket',update)
 })
 const apiClient=new ApiSession(security,message=>{
   if(current(owner(),revision)&&!security.status().locked)window.webContents.send('api:grpc-message',message)
 })
 return{sessions,files,finderDrag,rdp,rdpPorts,serial,team,dataSources,toolbox,apiClient}
}
function cancelWindowSecurity(context:WindowContext){
 context.selectionEpoch++
 imports.delete(context.window.id)
 if(securityOwner?.context===context){securityOwner.fidoAbort?.abort();security.cancel();securityOwner=undefined}
 if(flow?.owner===context){flow.abort.abort();flow=undefined;broadcastSecurity()}
}
function clearResources(context:WindowContext){
 context.revision++
 stopTeam(context)
 cancelWindowSecurity(context)
 for(const [controller,owner] of confirmations)if(owner===context)controller.abort()
 wakeUnlockWaiters()
 const {files,sessions,keyFiles,sessionIds}=context
 context.rdpPorts.dispose()
 const rdpTask=context.rdp.dispose().catch(()=>{});cleanupTasks.add(rdpTask);void rdpTask.finally(()=>cleanupTasks.delete(rdpTask))
 context.apiClient.dispose()
 context.toolbox.dispose()
 context.dataSources.disconnect()
 context.serial.closeAll()
 context.finderDrag?.dispose()
 files.cancelAll();sessions.closeAll();releaseAccountOperations(sessionIds);sessionIds.clear()
 for(const buffer of keyFiles.values())buffer.fill(0)
 keyFiles.clear()
 const task=files.cleanupRemoteFiles().catch(()=>{})
 cleanupTasks.add(task);void task.finally(()=>cleanupTasks.delete(task))
 // A new document must never inherit capabilities or callbacks from the previous renderer.
 if(alive(context)&&!quitCleanupStarted&&!context.window.isDestroyed()){Object.assign(context,createServices(()=>context,context.window,context.revision));context.keyFiles=new Map();context.sessionIds=new Set();context.rendererObstructed=false;context.modalDepth=0;context.rdp.setSuspended(security.status().locked)}
}
function createWindow(host?:Host):WindowContext {
 if(contexts.size>=MAX_WINDOWS)throw new Error('最多打开 8 个工作区窗口，请先关闭不需要的窗口')
 const window=new BrowserWindow({ width:1440,height:920,minWidth:900,minHeight:640,title:host?'TermDesk · '+host.name:'TermDesk',backgroundColor:'#13141D',titleBarStyle:process.platform==='darwin'?'hiddenInset':process.platform==='win32'?'hidden':'default',...(process.platform==='darwin'?{trafficLightPosition:{x:18,y:17}}:{}),...(process.platform==='win32'?{titleBarOverlay:{color:'#141729',symbolColor:'#8d91a5',height:48},autoHideMenuBar:true}:{}),webPreferences:{preload:join(__dirname,'../preload/index.cjs'),contextIsolation:true,nodeIntegration:false,sandbox:true} })
 window.webContents.setWindowOpenHandler(()=>({action:'deny'}))
 if(process.platform==='win32'){
  window.setMenu(null)
  installLockRepaint(window,()=>security.status().locked)
 }
 let context:WindowContext
 const services=createServices(()=>context,window,0)
 context={window,...services,selectionEpoch:0,rendererObstructed:false,modalDepth:0,keyFiles:new Map(),sessionIds:new Set(),revision:0,windowTransitioning:false,bootstrap:host?{host:validHost(host)}:{}}
 contexts.set(window.webContents.id,context)
 context.rdp.setSuspended(security.status().locked)
 const geometry=()=>{if(alive(context))window.webContents.send('window:geometry',{transitioning:context.windowTransitioning,minimized:window.isMinimized(),fullscreen:window.isFullScreen()})}
 let geometryTimer:ReturnType<typeof setTimeout>|undefined
 const beginGeometry=()=>{context.windowTransitioning=true;geometry()}
 const finishGeometry=()=>{if(geometryTimer)clearTimeout(geometryTimer);context.windowTransitioning=false;geometry()}
 window.on('will-resize',beginGeometry)
 window.on('resize',()=>{beginGeometry();if(geometryTimer)clearTimeout(geometryTimer);geometryTimer=setTimeout(finishGeometry,180)})
 window.on('enter-full-screen',finishGeometry);window.on('leave-full-screen',finishGeometry);window.on('restore',finishGeometry);window.on('minimize',geometry)
 window.webContents.on('before-input-event',(event,input)=>{
  if(process.platform==='darwin'&&input.type==='keyDown'&&input.meta&&input.control&&!input.alt&&!input.shift&&input.key.toLowerCase()==='f'){
   event.preventDefault();if(!input.isAutoRepeat&&!context.windowTransitioning&&alive(context)){beginGeometry();window.setFullScreen(!window.isFullScreen())}
  }
 })
 window.webContents.on('will-navigate',event=>event.preventDefault())
 if(debugLog){
  const windowId=window.webContents.id
  window.webContents.on('did-fail-load',(_event,code,_description,_url,isMainFrame)=>debugLog.write('renderer.load-error',{windowId,code,isMainFrame}))
  window.webContents.on('preload-error',(_event,_path,error)=>debugLog.write('preload.error',{windowId,...failureDetails(error)}))
  window.webContents.on('console-message',details=>{
   if(details.level!=='warning' && details.level!=='error')return
   const source=details.sourceId.split(/[?#]/,1)[0].match(/\/(src\/(?:[\w.-]+\/)*[\w.-]+\.(?:vue|ts|js))$/)?.[1]
   debugLog.write('renderer.'+details.level,{windowId,source,line:details.lineNumber,...failureDetails(details.message)})
  })
 }
 window.webContents.on('render-process-gone',(_event,details)=>{
  debugLog?.write('renderer.gone',{windowId:window.webContents.id,reason:details.reason,exitCode:details.exitCode})
  clearResources(context)
 })
 window.webContents.on('did-start-navigation',(_event,_url,_inPlace,isMainFrame)=>{if(isMainFrame)clearResources(context)})
 const senderId=window.webContents.id
 window.on('close',()=>{const task=context.rdp.dispose().catch(()=>{});cleanupTasks.add(task);void task.finally(()=>cleanupTasks.delete(task))})
 window.on('closed',()=>{if(geometryTimer)clearTimeout(geometryTimer);contexts.delete(senderId);clearResources(context)})
 if(process.env.ELECTRON_RENDERER_URL&&!app.isPackaged)void window.loadURL(process.env.ELECTRON_RENDERER_URL)
 else void window.loadFile(join(__dirname,'../renderer/index.html'))
 return context
}
const ownsWorkspace=app.requestSingleInstanceLock()
// An explicitly overridden userData path (e.g. a test profile) owns its own session.
const defaultWindowsProfile = process.platform === 'win32' && relative(join(app.getPath('appData'), 'TermDesk'), app.getPath('userData')) === ''
const windowsStorage = ownsWorkspace && defaultWindowsProfile
  ? configureWindowsStorage(app, process.env.LOCALAPPDATA || join(app.getPath('home'), 'AppData', 'Local'), process.env.TEMP || app.getPath('temp'))
  : undefined

function fidoRuntime() {
  if (process.platform === 'win32' && app.isPackaged) return join(fidoRoot(), 'runtime')
  const legacy = join(app.getPath('userData'), 'fido2-runtime')
  if (!windowsStorage) return legacy
  const local = join(windowsStorage.cache, 'fido2-runtime')
  // Existing Python virtual environments may contain absolute paths.
  return !existsSync(join(local,'Scripts','python.exe')) && existsSync(join(legacy,'Scripts','python.exe')) ? legacy : local
}

// Only the primary instance owns these files. The normal quit handler has
// finished closing SFTP files and RDP helpers before it allows this event.
if (windowsStorage) app.on('quit', () => {
  try { clearWindowsTemp(windowsStorage.temp) }
  catch { console.warn('[TermDesk] 临时目录清理未完成') }
})
const debugLog=ownsWorkspace && !app.isPackaged && process.env.ELECTRON_RENDERER_URL
 ? createDebugLog(join(app.getAppPath(),'logs')) : undefined
if(debugLog){
 debugLog.write('app.start',{version:app.getVersion(),platform:process.platform,arch:process.arch})
 process.on('uncaughtExceptionMonitor',error=>debugLog.write('main.uncaught',failureDetails(error)))
 app.on('quit',(_event,exitCode)=>debugLog.write('app.quit',{exitCode}))
}
if(!ownsWorkspace)app.quit()
else app.on('second-instance',()=>{const primary=[...contexts.values()].find(alive);if(primary){primary.window.restore();primary.window.show();primary.window.focus()}})
app.whenReady().then(async () => {
  if(!ownsWorkspace)return
  finderDragBridge=loadFinderDragBridge([resolve(app.getAppPath(),'native/finder-drag.node'),resolve(process.resourcesPath,'native/finder-drag.node')])
  app.setAppUserModelId('com.laya.termdesk')
  const directory=app.getPath('userData')
  if (process.platform === 'win32') {
    ipcMain.on('settings:terminal', (event, value?: string) => {
      try {
        check(event, true)
        event.returnValue = terminalSettingsFile(directory, value)
      } catch { event.returnValue = null }
    })
  }
  // Bootstrap contains only validated host metadata; credentials stay in the shared vault.
  guardedHandle('window:bootstrap',event=>check(event,true).bootstrap)
  guardedHandle('window:create',()=>{createWindow()})
  guardedHandle('window:duplicate',(event,host:unknown)=>{check(event);createWindow(validHost(host))})
  guardedHandle('window:geometry',event=>{const {window,windowTransitioning}=check(event,true);return{transitioning:windowTransitioning,minimized:window!.isMinimized(),fullscreen:window!.isFullScreen()}})
  guardedHandle('window:titlebar-colors',(event,value:unknown)=>{
    const {window}=check(event,true)
    if(process.platform!=='win32')return
    if(!value||typeof value!=='object')throw new Error('窗口颜色无效')
    const {color,symbolColor}=value as Record<string,unknown>
    if(typeof color!=='string'||typeof symbolColor!=='string'||!/^#[0-9a-f]{6}$/i.test(color)||!/^#[0-9a-f]{6}$/i.test(symbolColor))throw new Error('窗口颜色无效')
    window.setTitleBarOverlay({color,symbolColor,height:48})
  })
  function readWorkspace(){
    const text=security.read('workspace-v1.json')
    return text?parseWorkspace(JSON.parse(text)):null
  }
  const platformRecord=()=>readVmrackRecord(security.read(vmrackDocument))
  function checkPlatformRevision(expected:unknown) {
    const saved=platformRecord()
    if(saved.revision!==expected)throw new Error('VMRack 账号已变化，请重新打开账号列表')
    return saved
  }
  function savePlatform(context:WindowContext,value:ReturnType<typeof platformRecord>) {
    security.write(vmrackDocument,JSON.stringify(value))
    for(const other of contexts.values())if(other!==context&&alive(other))other.window.webContents.send('vmrack:changed')
  }
  guardedHandle('vmrack:connection',()=>accountInfo(platformRecord()))
  guardedHandle('vmrack:developer',(_event,region='la')=>shell.openExternal(vmrackSites(region).website+'/zh-CN/developer'))
  const platformSignal=()=>AbortSignal.any([platformAccess.signal,AbortSignal.timeout(60000)])
  const recharging=new Set<string>()
  const metalLabels=new WeakMap<WindowContext,{scope:string;catalogs:Map<string,Map<string,string>>}>()
  const purchases=new WeakMap<WindowContext,PurchaseSession>()
  for(const channel of ['vmrack:metal-renewal-quotes','vmrack:disk-renewal-quotes','vmrack:renewal-quotes','vmrack:recharge','vmrack:quote','vmrack:purchase','vmrack:purchase-with-password','vmrack:order','vmrack:orders','vmrack:catalog'] as const){
    guardedHandle(channel,async(event,expected:unknown,id:unknown,arg:unknown,values:unknown)=>{
      const context=check(event),revision=context.revision,epoch=securityRevision
      const profile=savedProfile(checkPlatformRevision(expected),id)
      const verify=()=>{requireCurrent(context,revision,epoch);checkPlatformRevision(expected)}
      if(channel==='vmrack:recharge'){
        if(recharging.has(profile.revision))throw new Error('此账号正在创建充值单，请稍候')
        recharging.add(profile.revision)
        try{
          const receipt=await createRecharge(profile,arg,values,platformSignal())
          verify()
          return receipt
        }finally{recharging.delete(profile.revision)}
      }
      if(channel==='vmrack:orders'){
        const result=await listOrders(profile,arg,values,platformSignal())
        verify()
        return result
      }
      const scope=JSON.stringify([revision,epoch,expected,id])
      if(channel==='vmrack:order'||channel==='vmrack:catalog'){
        const result=channel==='vmrack:order'?await lookupOrder(profile,arg,platformSignal()):await purchaseCatalog(profile,arg,platformSignal())
        verify()
        if(Array.isArray(result)&&typeof arg==='string'&&['metalProducts','metalImages','lines','keys'].includes(arg)){
          let labels=metalLabels.get(context)
          if(labels?.scope!==scope){labels={scope,catalogs:new Map()};metalLabels.set(context,labels)}
          labels.catalogs.set(arg,new Map(result.map(o=>[o.value,o.label])))
        }
        return result
      }
      const session=purchases.get(context)??new PurchaseSession()
      purchases.set(context,session)
      if(channel==='vmrack:renewal-quotes'||channel==='vmrack:disk-renewal-quotes'||channel==='vmrack:metal-renewal-quotes'){
        const result=await session.renewals(profile,scope,arg,platformSignal(),fetch,channel==='vmrack:metal-renewal-quotes'?'metal':channel==='vmrack:disk-renewal-quotes'?'disk':'server')
        verify();return result
      }
      if(channel==='vmrack:quote'){
        const result=await session.quote(profile,scope,arg,values,platformSignal())
        verify();return result
      }
      const customPassword=channel==='vmrack:purchase-with-password'
      if(customPassword&&typeof values!=='string')throw new Error('缺少服务器登录密码')
      return session.submit(profile,scope,arg,async quote=>{
        if(quote.kind==='renewal'){
          const reply=await confirmUnlocked(context,revision,{
            type:'question',message:'续费'+(quote.resource==='disk'?'云硬盘':quote.resource==='metal'?'裸金属':'云服务器')+' '+quote.months+' 个月，预计支付 '+formatVmrackBalance(quote.total)+'？',
            detail:[connectionInfo(profile).account,vmrackRegionLabel(profile.region)+' · '+(quote.resource==='disk'?'云硬盘':quote.resource==='metal'?'裸金属':'实例')+' ID '+quote.resourceId,'从账户余额支付，实际金额以平台下单时计价为准。'].join('\n'),
            buttons:['取消','确认续费'],defaultId:0,cancelId:0,noLink:true
          },false)
          return reply.response===1
        }
        if(quote.kind==='metal'){
          const v=quote.values,labels=metalLabels.get(context)
          const label=(catalog:string,id:string)=>(labels?.scope===scope&&labels.catalogs.get(catalog)?.get(id))||id
          const model={account:[profile.alias||'VMRack 账号',profile.accessKey.slice(0,3)+'••••'+profile.accessKey.slice(-3),vmrackRegionLabel(profile.region)].join(' · '),
            amount:formatVmrackBalance(quote.total),term:v.tenancy_months+' 个月',rows:[
              ['机器规格',label('metalProducts',v.product_id)],['公网线路',label('lines',v.bandwidth_type_id)+' · '+v.bandwidth+' Mbps'],
              ['附加 IPv4',v.additional_ip_count+' 个'],['系统镜像',label('metalImages',v.image_id)],
              ['登录方式',v.key_pair_id?'SSH 密钥 · '+label('keys',v.key_pair_id):customPassword?'自定义密码':'平台生成密码']
            ] as [string,string][]}
          const reply=await confirmUnlocked(context,revision,signal=>confirmMetalPurchase(context.window,signal,model),false)
          return reply.response===1
        }
        const config=purchaseFields[quote.kind].filter(f=>quote.values[f.key]!==undefined).map(f=>{
          const v=quote.values[f.key]
          return f.label+'  '+(f.options?.find(o=>o.value===v)?.label??v)
        })
        if(quote.kind==='vps'&&!quote.values.key_pair_id)config.push('登录方式  '+(customPassword?'自定义密码':'平台生成密码'))
        const detail=[profile.alias||'VMRack 账号',profile.accessKey.slice(0,3)+'••••'+profile.accessKey.slice(-3),vmrackRegionLabel(profile.region),...config,fixedSettings(quote.kind),'从账户余额支付，最终金额由 VMRack 在下单时计算。'].filter(Boolean).join('\n')
        const reply=await confirmUnlocked(context,revision,{type:'question',message:(quote.kind==='ipChange'?'':'购买')+purchaseNames[quote.kind]+'，报价 '+formatVmrackBalance(quote.total)+'？',detail,buttons:['取消','确认下单'],defaultId:0,cancelId:0},false)
        return reply.response===1
      },verify,platformSignal,fetch,customPassword?values:undefined)
    })
  }
  const enablingPrivateIp=new Set<string>()
  guardedHandle('vmrack:enable-private-ip',async(event,expected:unknown,account:unknown,id:unknown)=>{
    const context=check(event),revision=context.revision,epoch=securityRevision
    const profile=savedProfile(checkPlatformRevision(expected),account)
    const verify=()=>{requireCurrent(context,revision,epoch);checkPlatformRevision(expected)}
    if(typeof id!=='string'||!/^[1-9]\d{0,19}$/.test(id))throw new Error('服务器 ID 无效')
    if(enablingPrivateIp.has(id))throw new Error('正在启用内网 IP，请稍候')
    enablingPrivateIp.add(id)
    try{
      let result:Awaited<ReturnType<typeof enablePrivateIp>>='cancelled'
      await confirmUnlocked(context,revision,async signal=>{
        result=await enablePrivateIp(context.window,profile,id,signal,verify)
        return result!=='cancelled'
      },false)
      verify()
      return result
    }finally{enablingPrivateIp.delete(id)}
  })
  for(const channel of metalChannels){
    guardedHandle(channel,async(event,expected:unknown,account:unknown,raw:unknown,arg:unknown)=>{
      const context=check(event),revision=context.revision,epoch=securityRevision
      const profile=savedProfile(checkPlatformRevision(expected),account),id=metalId(raw)
      const result=channel==='vmrack:metal-detail'?await metalDetail(profile,id,platformSignal())
        :channel==='vmrack:metal-ips'?await metalIps(profile,id,platformSignal())
        :channel==='vmrack:metal-logs'?await serverRows(profile,id,'logs',platformSignal(),fetch,true)
        :channel==='vmrack:metal-command'?await serverCommand(profile,id,arg,platformSignal(),fetch,true)
        :channel==='vmrack:metal-limits'?await metalLimits(await metalDetail(profile,id,platformSignal()),platformSignal(),fetch,profile.region)
        :await shell.openExternal(metalUrl(id,arg,profile.region))
      requireCurrent(context,revision,epoch)
      checkPlatformRevision(expected)
      return result
    })
  }
  const metalPending=new Set<string>()
  guardedHandle('vmrack:metal-web',async(event,expected:unknown,account:unknown,raw:unknown,input:unknown)=>{
    const context=check(event),revision=context.revision,epoch=securityRevision
    const profile=savedProfile(checkPlatformRevision(expected),account),id=metalId(raw),cmd=parseMetalAction(input)
    const verify=()=>{requireCurrent(context,revision,epoch);checkPlatformRevision(expected)}
    const key=profile.revision+'/'+id
    if(metalPending.has(key))throw new Error('该裸金属正在进行官网操作，请稍候')
    metalPending.add(key)
    try{
      let result:Awaited<ReturnType<typeof metalWebAction>>=null
      await confirmUnlocked(context,revision,async signal=>{
        result=await withVmrackLogin(context.window,profile.region,signal,web=>metalWebAction(profile,id,cmd,signal,web,async(target,price)=>{
          verify()
          const upgrade=cmd.type==='upgrade'
          const reply=await dialog.showMessageBox(context.window,{
            signal,type:upgrade?'question':'warning',defaultId:0,cancelId:0,noLink:true,
            message:upgrade?'升级裸金属带宽，预计支付 '+formatVmrackBalance(price!)+'？':'确认删除附加公网 IP？',
            detail:[connectionInfo(profile).account,target,upgrade?'将从登录账号余额扣款。':'删除后地址将失效，现有连接可能中断。请同步更新系统配置和 DNS。'].join('\n'),
            buttons:['取消',upgrade?'确认升级带宽':'确认删除 IP']
          })
          return reply.response===1
        },verify))??null
        return result!==null
      },false)
      verify()
      return result
    }finally{metalPending.delete(key)}
  })
  const reinstalling=new Set<string>()
  for(const channel of ['vmrack:reinstall','vmrack:metal-reinstall'])guardedHandle(channel,async(event,expected:unknown,account:unknown,id:unknown,input:unknown)=>{
    const metal=channel==='vmrack:metal-reinstall'
    const context=check(event),revision=context.revision,epoch=securityRevision
    const profile=savedProfile(checkPlatformRevision(expected),account)
    const verify=()=>{requireCurrent(context,revision,epoch);checkPlatformRevision(expected)}
    if(typeof id!=='string')throw new Error('服务器 ID 无效')
    const key=profile.revision+'/'+id
    if(reinstalling.has(key))throw new Error('此实例正在提交重装，请稍候')
    reinstalling.add(key)
    try{
      return await reinstallServer(profile,id,input,async summary=>{
        const reply=await confirmUnlocked(context,revision,{
          type:'warning',message:metal?'重装裸金属可能清空本地磁盘，确认继续？':'重装系统将清空系统盘，确认继续？',
          detail:[connectionInfo(profile).account,summary.server,'目标镜像  '+summary.image,'登录方式  '+summary.login,
            '重装会中断服务，系统盘数据将永久丢失。请确认已完成备份。'].join('\n'),
          buttons:['取消','确认重装'],defaultId:0,cancelId:0,noLink:true
        },false)
        return reply.response===1
      },verify,platformSignal,fetch,metal)
    }finally{reinstalling.delete(key)}
  })
  for(const channel of ['vmrack:detail','vmrack:server-rows','vmrack:server-command','vmrack:server-web'] as const){
    guardedHandle(channel,async(event,expected:unknown,account:unknown,id:unknown,arg:unknown)=>{
      const context=check(event),revision=context.revision,epoch=securityRevision
      const profile=savedProfile(checkPlatformRevision(expected),account)
      const result=channel==='vmrack:detail'?await serverDetail(profile,id,platformSignal())
        :channel==='vmrack:server-rows'?await serverRows(profile,id,arg,platformSignal())
        :channel==='vmrack:server-command'?await serverCommand(profile,id,arg,platformSignal())
        :await shell.openExternal(serverWebUrl(id,arg,profile.region))
      requireCurrent(context,revision,epoch)
      checkPlatformRevision(expected)
      return result
    })
  }
  const pendingBackups=new Set<string>()
  guardedHandle('vmrack:backup-command',async(event,expected:unknown,account:unknown,rawId:unknown,input:unknown)=>{
    const context=check(event),revision=context.revision,epoch=securityRevision
    const profile=savedProfile(checkPlatformRevision(expected),account)
    const verify=()=>{requireCurrent(context,revision,epoch);checkPlatformRevision(expected)}
    const {id,command}=parseBackupCommand(rawId,input)
    const key=profile.revision+'/'+id
    if(pendingBackups.has(key))throw new Error('该备份正在操作中，请稍候')
    pendingBackups.add(key)
    try{
      let result:BackupResult={submitted:false}
      await confirmUnlocked(context,revision,async signal=>{
        const run=(web?:WebFetch)=>backupCommand(profile,id,command,async(target,price)=>{
          verify()
          const restore=command.type==='restore',renew=command.type==='renew'
          const reply=await dialog.showMessageBox(context.window,{
            signal,type:renew?'question':'warning',defaultId:0,cancelId:0,noLink:true,
            message:renew?'续费备份 '+command.days+' 天，预计支付 '+formatVmrackBalance(price!)+'？':restore?'确认恢复到源磁盘？':'确认永久删除此备份？',
            detail:[connectionInfo(profile).account,target,renew?'将从登录账号的余额扣款。':restore?'恢复会覆盖源磁盘当前数据，备份后的修改将丢失，服务可能中断。':'此操作无法撤销，删除后无法再从此备份恢复。'].join('\n'),
            buttons:['取消',renew?'确认续费备份':restore?'确认覆盖源磁盘':'确认删除备份'],
            ...(!renew&&!restore?{checkboxLabel:'我了解删除后无法恢复',checkboxChecked:false}:{})
          })
          if(reply.response!==1)return false
          if(!renew&&!restore&&!reply.checkboxChecked)throw new Error('未勾选删除确认，备份已保留')
          return true
        },verify,signal,fetch,web)
        result=command.type==='renew'?await withVmrackLogin(context.window,profile.region,signal,run)??{submitted:false}:await run()
        return result.submitted
      },false)
      verify()
      return result
    }finally{pendingBackups.delete(key)}
  })
  const pendingSnapshots=new Set<string>()
  guardedHandle('vmrack:snapshot-command',async(event,expected:unknown,account:unknown,id:unknown,command:unknown)=>{
    const context=check(event),revision=context.revision,epoch=securityRevision
    const profile=savedProfile(checkPlatformRevision(expected),account)
    const verify=()=>{requireCurrent(context,revision,epoch);checkPlatformRevision(expected)}
    if(typeof id!=='string')throw new Error('快照 ID 无效')
    const key=profile.revision+'/'+id
    if(pendingSnapshots.has(key))throw new Error('该快照正在操作中，请稍候')
    pendingSnapshots.add(key)
    try{
      const submitted=await snapshotCommand(profile,id,command,async target=>{
        const {id,name,time,diskId,serverId}=target
        const account=connectionInfo(profile).account
        if(serverId){
          // The instance name is optional. Permission to read a snapshot does not imply access to instance details.
          const server=await serverDetail(profile,serverId,platformSignal()).catch(()=>undefined)
          verify()
          const reply=await confirmUnlocked(context,revision,signal=>confirmVmrack(context.window,signal,{
            page:rollbackPage,title:'回滚快照',width:520,height:482,frameless:true,
            fields:{account,region:vmrackRegionLabel(profile.region),time,snapshot:name,snapshotId:id,diskId,serverId,
              instance:server?.name&&server.name!==serverId?server.name:'—'}
          }),false)
          return reply.response===1
        }
        const reply=await confirmUnlocked(context,revision,{
          type:'warning',message:'确认永久删除此快照？',
          detail:[account,'快照  '+name+' · '+id,'快照时间  '+time,'来源硬盘 ID  '+diskId,'删除后无法再使用此快照恢复数据。'].join('\n'),
          buttons:['取消','确认删除'],defaultId:0,cancelId:0,noLink:true
        },false)
        return reply.response===1
      },verify,platformSignal)
      verify()
      return submitted
    }finally{pendingSnapshots.delete(key)}
  })
  guardedHandle('vmrack:disk-command',async(event,expected:unknown,account:unknown,id:unknown,command:unknown)=>{
    const context=check(event),revision=context.revision,epoch=securityRevision
    const profile=savedProfile(checkPlatformRevision(expected),account)
    const verify=()=>{requireCurrent(context,revision,epoch);checkPlatformRevision(expected)}
    await diskCommand(profile,id,command,platformSignal(),fetch,verify)
    verify()
  })
  guardedHandle('vmrack:list',async(event,expected:unknown,id:unknown)=>{
    const context=check(event),revision=context.revision,epoch=securityRevision
    const profile=savedProfile(checkPlatformRevision(expected),id)
    const servers=await listVmrack(profile,platformSignal())
    requireCurrent(context,revision,epoch)
    checkPlatformRevision(expected)
    return servers
  })
  for(const channel of ['vmrack:firewall-detail','vmrack:firewall-bindings','vmrack:firewall-command'] as const){
    guardedHandle(channel,async(event,expected:unknown,account:unknown,id:unknown,command:unknown)=>{
      const context=check(event),revision=context.revision,epoch=securityRevision
      const profile=savedProfile(checkPlatformRevision(expected),account)
      const result=channel==='vmrack:firewall-detail'?await firewallDetail(profile,id,platformSignal())
        :channel==='vmrack:firewall-bindings'?await firewallBindings(profile,id,platformSignal())
        :await firewallCommand(profile,id,command,platformSignal())
      requireCurrent(context,revision,epoch)
      checkPlatformRevision(expected)
      return result
    })
  }
  for(const channel of ['vmrack:resources','vmrack:create-resource','vmrack:edit-resource'] as const){
    guardedHandle(channel,async(event,expected:unknown,account:unknown,kind:unknown,id:unknown,edit:unknown)=>{
      const context=check(event),revision=context.revision,epoch=securityRevision
      const profile=savedProfile(checkPlatformRevision(expected),account)
      const result=channel==='vmrack:resources'?await listResources(profile,kind,id,platformSignal())
        :channel==='vmrack:create-resource'?await createResource(profile,kind,id,platformSignal())
        :await editResource(profile,kind,id,edit,platformSignal())
      requireCurrent(context,revision,epoch)
      checkPlatformRevision(expected)
      return result
    })
  }
  guardedHandle('vmrack:summary',async(event,expected:unknown,id:unknown)=>{
    const context=check(event),revision=context.revision,epoch=securityRevision
    const profile=savedProfile(checkPlatformRevision(expected),id)
    const info=await getVmrackUserInfo(profile,platformSignal())
    requireCurrent(context,revision,epoch)
    const latest=checkPlatformRevision(expected)
    const cache=newAccountCache(info)
    Object.assign(savedProfile(latest,id),cache)
    security.write(vmrackDocument,JSON.stringify(latest))
    return cache.summary
  })
  guardedHandle('vmrack:transfer-token',(_event,expected:unknown,id:unknown)=>
    savedProfile(checkPlatformRevision(expected),id).transferToken??null)
  guardedHandle('vmrack:user-info',async(event,expected:unknown,input:unknown)=>{
    const context=check(event),revision=context.revision,epoch=securityRevision
    const saved=checkPlatformRevision(expected)
    const profile=makeProfile(input,saved)
    const info=await getVmrackUserInfo(profile,platformSignal())
    requireCurrent(context,revision,epoch)
    const latest=checkPlatformRevision(expected)
    const next=saveAccount(latest,{...profile,...newAccountCache(info)})
    savePlatform(context,next)
    return accountInfo(next)
  })
  guardedHandle('vmrack:rename',(event,expected:unknown,id:unknown,alias:unknown)=>{
    const context=check(event)
    const next=renameAccount(checkPlatformRevision(expected),id,alias)
    savePlatform(context,next)
    return accountInfo(next)
  })
  guardedHandle('vmrack:disconnect',(event,expected:unknown,id:unknown)=>{
    const saved=checkPlatformRevision(expected)
    savePlatform(check(event),removeAccount(saved,id))
  })
  guardedHandle('workspace:load',()=>({revision:workspaceRevision,data:readWorkspace()}))
  guardedHandle('workspace:save',(_event,value:unknown,original:unknown)=>{
    const edit=parseWorkspace(value),base=parseWorkspace(original)
    const operation=queue.then(()=>{
      const data=mergeWorkspace(base,edit,readWorkspace()??createEmptyWorkspace())
      security.write('workspace-v1.json',JSON.stringify(data))
      const snapshot={data,revision:++workspaceRevision}
      for(const context of contexts.values())if(alive(context))context.window.webContents.send('workspace:changed',snapshot)
      return snapshot
    })
    queue=operation.then(()=>{},()=>{})
    return operation
  })
  const vaultFile=join(app.getPath('userData'),'credentials-v1.json'),snippetsFile=join(app.getPath('userData'),'snippets-v1.json')
  const legacy=new SecurityManager(join(app.getPath('userData'),'security-v1.json'),[vaultFile,snippetsFile],undefined,Date.now,
    process.platform==='win32' ? encrypted=>safeStorage.decryptStringAsync(encrypted) : undefined)
  const resource=app.isPackaged?join(process.resourcesPath,'security'):join(app.getAppPath(),'native/resources',process.platform+'-'+process.arch)
  const nativeSecurity=new SecureNative(join(resource,process.platform==='win32'?'termdesk-security.exe':'termdesk-security'),beginKeyPrompt)
  security=new WorkspaceDatabase(directory,nativeSecurity,securityChanged)
  await security.initialize()
  trust=new HostTrust(join(app.getPath('userData'),'known-hosts-v1.json'),async(address,fingerprint,previous)=>{
    const owner=trustOwner.getStore();if(!owner||!current(owner.context,owner.revision))return false
    const {context,revision}=owner
    if(!await waitForUnlock(context,revision))return false
    const result=await confirmUnlocked(context,revision,{type:'question',title:'确认服务器身份',message:previous?`服务器指纹发生变化：${address}`:`首次连接 ${address}`,detail:`${previous?`原指纹：\n${previous}\n\n新指纹：`:'服务器指纹：'}\n${fingerprint}\n\n请通过可信渠道核对指纹。确认后将保存在此设备。`,buttons:['取消',previous?'更新信任并连接':'信任并连接'],defaultId:0,cancelId:0,noLink:true})
    return await waitForUnlock(context,revision)&&result.response===1
  },security)
  const idOf = (id: unknown) => { if(typeof id!=='string'||!/^[a-f0-9-]{36}$/.test(id))throw new Error('无效会话');return id }
  guardedHandle('serial:list', event => check(event).serial.list())
  guardedHandle('serial:open', (event, id, path, options) => {
    const context = check(event), revision = context.revision, access = securityRevision
    return context.serial.open(idOf(id), path, options, () => requireCurrent(context, revision, access))
  })
  guardedHandle('serial:write', (event, id, data) => check(event).serial.write(idOf(id), data))
  guardedHandle('serial:close', (event, id) => check(event, true).serial.close(idOf(id)))
  guardedHandle('ssh:create',(event,host,mode='terminal',...extra:unknown[])=>{if(extra.length)throw new Error('连接参数无效');const context=check(event);if(mode!=='terminal'&&mode!=='sftp')throw new Error('连接模式无效');if([...contexts.values()].reduce((total,value)=>total+value.sessionIds.size,0)>=MAX_PROCESS_SESSIONS)throw new Error('最多同时保留 128 个 SSH 会话，请先关闭不需要的标签');const target=validHost(host);if(!isSshHost(target))throw new Error('请选择 SSH 主机');const id=context.sessions.create(target,mode);context.sessionIds.add(id);return id})
  vault=new Vault(vaultFile,legacy.protector,security)
  snippets=new Snippets(snippetsFile,legacy.protector,security)
  hostSystems=new HostSystems(join(app.getPath('userData'),'host-systems-v1.json'),snapshot=>{
   if(security.status().locked)return
   for(const context of contexts.values())if(alive(context))context.window.webContents.send('host-systems:changed',snapshot)
  },security)
  guardedHandle('host-systems:list',event=>{check(event);return hostSystems.list()})
  guardedHandle('security:status',event=>windowSecurity(check(event,true)))
  guardedHandle('security:begin',(event,kind:SecurityTask,token:unknown)=>{
    const owner=check(event,true)
    if(!Object.hasOwn(taskLabels,kind)||typeof token!=='string'||!/^[a-f0-9-]{36}$/i.test(token))throw new Error('无效操作')
    if(security.status().configured||kind==='export'||kind==='password'||kind==='manage')security.assertUnlocked()
    if(flow)throw new Error('已有窗口正在'+taskLabels[flow.kind])
    if(securityOwner)throw new Error('已有安全操作正在进行')
    flow={owner,kind,token,abort:new AbortController()};broadcastSecurity()
  })
  guardedHandle('security:end',(event,token)=>{
    const context=check(event,true)
    if(flow?.owner===context&&flow.token===token)cancelWindowSecurity(context)
  })
  guardedHandle('security:focus',event=>{
    check(event,true)
    if(flow&&alive(flow.owner)){const win=flow.owner.window;if(win.isMinimized())win.restore();win.show();win.focus()}
  })
  guardedHandle('security:setup',(event,password,minutes)=>{check(event,true);return security.setup(password,minutes)})
  guardedHandle('security:unlock',(event,password)=>{check(event,true);return security.unlock(password)})
  const databaseContext=(event:Electron.IpcMainInvokeEvent)=>{
   const context=check(event,true)
   if(security.status().configured)security.assertUnlocked()
   return context
  }
  guardedHandle('security:select-device',(event,id,serial)=>{
   const request=securityOwner
   if(!request?.selectDevice || request.context!==check(event,true) || request.promptId!==id ||
      request.cancelled || !Number.isSafeInteger(serial))throw new Error('设备选择已失效')
   request.selectDevice(serial)
  })
  guardedHandle('security:login-pin',(event,id,pin)=>{
   const owner=securityOwner
   if(!owner?.submitLoginPin||owner.context!==check(event)||owner.promptId!==id||owner.cancelled||
      !current(owner.context,owner.revision)||owner.fidoAbort?.signal.aborted)throw Error('登录请求已失效')
   owner.submitLoginPin(pin)
   owner.submitLoginPin=undefined
  })
  guardedHandle('security:cancel',(event,id)=>{
   const request=securityOwner
   if(request && request.context===check(event,true) && typeof id==='string' && request.promptId===id && !request.cancelled){
    request.cancelled=true
    startKeyCooldown()
    if(request.fidoAbort)request.fidoAbort.abort()
    else security.cancel()
   }
  })
  guardedHandle('security:pair',async(event,role,name)=>{
   databaseContext(event)
   if(security.status().mode==='yubikey')throw new Error('请在 YubiKey 管理中添加或移除钥匙')
   if(role!=='primary'&&role!=='backup')throw new Error('无效的钥匙角色')
   if(!validKeyName(name))throw new Error('请输入有效的钥匙名称')
   const task=flow!
   const draft=task.registrations??=[]
   if(role==='primary'&&draft.length)throw new Error('主钥匙已登记')
   if(role==='backup'&&!draft.length)throw new Error('请先登记主钥匙')
   if(draft.length>=maxWorkspaceKeys)throw new Error('钥匙已达上限')
   const existing=draft.map(entry=>entry.key)
   const exclude=validPair(existing)?existing:undefined
   if(existing.length&&!exclude)throw new Error('配对信息无效')
   const key=await security.pair(exclude)
   task.abort.signal.throwIfAborted()
   if(draft.some(old=>old.key.serial===key.serial||old.key.public===key.public))throw new Error('请插入不同的备用钥匙')
   draft.push({key,name:name.trim()})
   return key.serial
  })
  guardedHandle('security:hardware',async(event,minutes,password)=>{
   databaseContext(event)
   const task=flow!,draft=task.registrations??[],keys=draft.map(entry=>entry.key)
   if(!validPair(keys))throw new Error('请先完成 YubiKey 配对')
   const names=draft.map(entry=>entry.name)
   const state=security.status().configured
    ? await (await security.prepareHardwareSwitch(password,task.abort.signal)).commit(keys,names)
    : await security.setupHardware(keys,minutes,names)
   task.registrations=undefined
   return state
  })
  guardedHandle('security:prepare-key',async(_event,target)=>{
   const task=flow!
   task.keyChange=undefined
   task.keyChange=await security.prepareKeyChange(target,task.abort.signal)
  })
  guardedHandle('security:register-key',()=>{
   if(!flow?.keyChange)throw new Error('请先开始配对流程')
   return flow.keyChange.register()
  })
  guardedHandle('security:confirm-key',async(_event,name)=>{
   const task=flow!
   if(!task.keyChange)throw new Error('请重新验证钥匙')
   await task.keyChange.commit(name)
   task.keyChange=undefined
  })
  guardedHandle('security:remove-key',(_event,serial)=>{
   const task=flow!
   task.keyChange=undefined
   return security.removeKey(serial,task.abort.signal)
  })
  guardedHandle('security:rename-key',(_event,serial,name)=>security.renameKey(serial,name))
  guardedHandle('security:verify-switch',async()=>{
   const task=flow!
   task.passwordSwitch=undefined
   task.passwordSwitch=await security.preparePasswordSwitch(task.abort.signal)
  })
  guardedHandle('database:open-directory', async event => {
    databaseContext(event)
    if (await shell.openPath(dirname(security.file))) throw new Error('无法打开数据库目录')
  })
  guardedHandle('database:export',async event=>{
   const context=databaseContext(event),{window}=context
   const epoch=securityRevision, selection=context.selectionEpoch
   const now = new Date()
   const twoDigits = (value: number) => String(value).padStart(2, '0')
   const date = [now.getFullYear(), twoDigits(now.getMonth() + 1), twoDigits(now.getDate())].join('-')
   const selected=await dialog.showSaveDialog(window,{title:'备份数据库',defaultPath:`TermDesk-backup-${date}.db`,filters:[{name:'TermDesk 数据库',extensions:['db']}]})
   if(selected.canceled||!selected.filePath)return false
   if(epoch!==securityRevision||selection!==context.selectionEpoch)throw new Error('工作区已锁定或备份已取消')
   await security.exportFile(selected.filePath);return true
  })
  guardedHandle('database:select',async event=>{
   const context=databaseContext(event),{window}=context,epoch=securityRevision,selection=++context.selectionEpoch
   imports.delete(window.id)
   const selected=await dialog.showOpenDialog(window,{title:'选择 TermDesk 数据库备份',properties:['openFile'],filters:[{name:'TermDesk 数据库',extensions:['db']}]})
   if(selected.canceled||!selected.filePaths.length)return null
   if(epoch!==securityRevision||selection!==context.selectionEpoch)throw new Error('工作区状态已变化')
   const path=selected.filePaths[0]
   if(resolve(path)===resolve(security.file))throw new Error('请选择独立备份文件')
   const snapshot=security.inspectBackup(path)
   imports.set(window.id,snapshot);return {mode:snapshot.auth.mode,name:basename(path)}
  })
  guardedHandle('database:import',async(event,password)=>{
   const {window}=databaseContext(event),snapshot=imports.get(window.id)
   if(!snapshot)throw new Error('请重新选择备份')
   const merging=security.status().configured
   const result=await security.importBackup(snapshot,password)
   if(merging){
    const workspace={data:readWorkspace(),revision:++workspaceRevision,imported:true}
    for(const context of contexts.values())if(alive(context)){
     context.window.webContents.send('workspace:changed',workspace)
     context.window.webContents.send('vault:changed')
     context.window.webContents.send('vmrack:changed')
    }
    if(snapshot.documents['host-systems-v1.json'])await hostSystems.refresh()
    if('merge' in result)return result.merge
   }
   return true
  })
  guardedHandle('security:lock',event=>{check(event,true);return security.lock()})
  guardedHandle('security:minutes',(event,minutes)=>{check(event);return security.setLockMinutes(minutes)})
  guardedHandle('security:password',(_event,currentPassword,nextPassword)=>{
   if(typeof nextPassword!=='string')throw new Error('请输入有效的主密码')
   if(security.status().mode!=='yubikey')return security.changePassword(currentPassword,nextPassword)
   if(!flow?.passwordSwitch)throw new Error('请先验证已配对的 YubiKey')
   return flow.passwordSwitch(nextPassword)
  })
  ipcMain.on('security:activity',event=>{try{const context=check(event,true);if(context.window.isFocused()&&!context.window.isMinimized())security.activity()}catch{/* Invalid activity cannot extend the idle deadline. */}})
  idleTimer=setInterval(()=>security.checkIdle(),1000);idleTimer.unref()
  const lockForSystem=()=>{
   if(security.autoLockDisabled){
    // Cancel outstanding authorizations even when the workspace stays open.
    security.cancel()
    cancelSecurityRequests()
    broadcastSecurity()
   }else security.lock()
   for(const context of contexts.values())context.sessions.cancelHardwareLogin()
  }
  powerMonitor.on('suspend',lockForSystem)
  powerMonitor.on('lock-screen',lockForSystem)
  for(const method of ['sign','signPlan'])securityOperations.add('team:'+method)
  for(const method of ['profiles','renameProfile','removeProfile','enterProfile','login','authenticate','logout','refresh','connect','write','resize','history','performance','close','file','rdp','saveDesktopFile','sign','plans','signPlan','stopPlan'] as const){
    const channel='team:'+method
    epochBoundChannels.add(channel)
    guardedHandle(channel,(event,...args)=>{
      const team=check(event).team
      return Reflect.apply(team[method] as (...params:unknown[])=>unknown,team,args)
    })
  }
  const snippetStore=(event:Electron.IpcMainInvokeEvent)=>{check(event);if(quitCleanupStarted)throw new Error('应用正在退出，暂不能操作命令片段');return snippets}
  guardedHandle('api:variables',event=>check(event).apiClient.variables.list())
  guardedHandle('api:update-variables',(event,origin,values)=>check(event).apiClient.variables.update(origin,values))
  guardedHandle('api:list',event=>check(event).apiClient.library.list())
  guardedHandle('api:change',(event,change)=>check(event).apiClient.library.change(change))
  guardedHandle('api:grpc-methods',(event,request)=>check(event).apiClient.grpcMethods(request))
  guardedHandle('api:send',(event,request)=>check(event).apiClient.send(request))
  guardedHandle('api:cancel',event=>check(event).apiClient.cancel())
  guardedHandle('tools:probe',(event,kind,fields)=>check(event).toolbox.probe(kind,fields))
  guardedHandle('tools:cancel',event=>check(event).toolbox.cancel())
  guardedHandle('tools:connect',(event,address)=>check(event).toolbox.connect(address))
  guardedHandle('tools:send',(event,text)=>check(event).toolbox.send(text))
  guardedHandle('tools:disconnect',event=>check(event).toolbox.disconnect())
  guardedHandle('sources:list',event=>check(event).dataSources.profiles.list())
  guardedHandle('sources:save',(event,input)=>{
    const profile=check(event).dataSources.profiles.save(input)
    for(const context of contexts.values())context.dataSources.disconnect(profile.id)
    return profile
  })
  guardedHandle('sources:remove',(event,id,revision)=>{
    check(event).dataSources.profiles.remove(id,revision)
    for(const context of contexts.values())context.dataSources.disconnect(id)
  })
  guardedHandle('sources:test',(event,input)=>check(event).dataSources.test(input))
  guardedHandle('sources:connect',(event,id,revision)=>check(event).dataSources.connect(id,revision))
  guardedHandle('sources:catalog',(event,id,search,cursor)=>check(event).dataSources.catalog(id,search,cursor))
  guardedHandle('sources:browse',(event,id,request)=>check(event).dataSources.browse(id,request))
  guardedHandle('sources:disconnect',event=>check(event).dataSources.disconnect())
  guardedHandle('snippets:list',event=>snippetStore(event).list())
  guardedHandle('snippets:save',(event,value:unknown)=>snippetStore(event).save(value))
  guardedHandle('snippets:remove',(event,id:unknown,updatedAt?:number)=>snippetStore(event).remove(id,updatedAt))
  for(const method of ['info','activate','bounds','close','command','input','release-input','clipboard','drop-files','present'])guardedHandle('rdp:'+method,(event,value)=>check(event,lockedChannels.has('rdp:'+method)).rdp.invoke(method,value))
  guardedHandle('rdp:file-list',(event,input)=>{
   const context=check(event),revision=context.revision,access=securityRevision
   const onPreview=Number.isSafeInteger(input?.sequence)?(listing:import('../shared/rdp').RdpListing)=>{
    if(current(context,revision)&&securityRevision===access&&!security.status().locked)
     event.sender.send('rdp:file-list-preview',input.sequence,listing)
   }:undefined
   return context.rdp.invoke('file-list',{id:idOf(input?.id),path:input.path,onPreview,probe:input.probe===true})
  })
  guardedHandle('rdp:file-mutate',(event,input)=>{
   const context=check(event),revision=context.revision,access=securityRevision
   const confirmDelete=async(path:string)=>{
    const result=await confirmUnlocked(context,revision,{type:'warning',message:'删除远程项目？',detail:path+'\n此操作不可撤销；目录仅允许删除空目录。',buttons:['取消','删除'],defaultId:0,cancelId:0,noLink:true},false)
    requireCurrent(context,revision,access)
    return result.response===1
   }
   const {share,action,parent,name,newName}=input
   return context.rdp.invoke('file-mutate',{id:idOf(input.id),share,action,parent,name,newName,confirmDelete})
  })
  guardedHandle('rdp:file-copy',async(event,input)=>{
   const context=check(event),rdp=context.rdp,id=idOf(input?.id)
   const localDir=await context.files.directory(input.root,input.path)
   if(check(event).rdp!==rdp)throw new Error('工作区已切换')
   const {names,direction,remoteDir}=input
   if(!Array.isArray(names)||!names.length||names.length>64||!names.every(name=>typeof name==='string'&&name.length<=255)||!['upload','download'].includes(direction))throw new Error('无效文件传输请求')
   const label=names.length===1?names[0]:names[0]+' 等 '+names.length+' 项'
   return context.files.trackRdpCopy(id,direction,label,(signal,onProgress)=>
    rdp.invoke('file-copy',{id,localDir,remoteDir,names,direction,signal,onProgress}))
  })
  const filePluginPath=()=>app.isPackaged?join(process.resourcesPath,'rdp','TermDeskFiles.exe'):join(app.getAppPath(),'prototypes','rdp','file-plugin','TermDeskFiles.exe')
  guardedHandle('rdp:send-file-plugin',(event,id)=>check(event).rdp.invoke('send-file-plugin',{id:idOf(id),path:filePluginPath()}))
  for(const action of ['send-local-files','receive-files'])guardedHandle('rdp:'+action,async(event,input)=>{
   const context=check(event),rdp=context.rdp,id=idOf(input?.id)
   const directory=await context.files.directory(input.root,input.path)
   if(check(event).rdp!==rdp)throw new Error('工作区已切换')
   if(action==='receive-files')return rdp.invoke('save-clipboard-files',{id,directory})
   if(!Array.isArray(input.names)||!input.names.length||input.names.length>64)throw new Error('每次请选择 1 至 64 个文件或目录')
   const paths=input.names.map((name:unknown)=>join(directory,localFileName(name)))
   return rdp.invoke('send-local-files',{id,paths})
  })
  guardedHandle('rdp:obstruct',(event,value)=>{const context=check(event,true);if(typeof value!=='boolean')throw new Error('无效视图状态');context.rendererObstructed=value;context.rdp.setObstructed(value||context.modalDepth>0)})
  ipcMain.on('rdp:file-drag',(event,id)=>{try{check(event).rdp.startFileDrag(idOf(id))}catch{}})
  guardedHandle('rdp:port-script',(event,input)=>{
    const c=check(event),revision=c.revision,access=securityRevision
    return c.rdpPorts.deliver(c.rdp,idOf(input.id),input.port,input.delivery,()=>requireCurrent(c,revision,access))
  })
  guardedHandle('rdp:connect',async(event,value)=>{
   const context=check(event),revision=context.revision,accessRevision=securityRevision
   if(!value||typeof value!=='object')throw new Error('RDP 连接信息无效')
   const host=validHost(value.host)
   if(value.keyLogin!==undefined||value.smartcard!==undefined||host.protocol!=='rdp'||host.auth!=='password')throw new Error('请选择 RDP 密码主机')
   if(value.password!==undefined&&(typeof value.password!=='string'||value.password.length>4096)||value.useSaved!==undefined&&typeof value.useSaved!=='boolean'||value.remember!==undefined&&typeof value.remember!=='boolean'||value.useSaved&&(value.password!==undefined||value.remember))throw new Error('RDP 认证信息无效')
   let password:string|undefined
   try{
    password=value.useSaved?(await vault.resolve(host)).password:value.password
    if(typeof password!=='string'||password.length>4096)throw new Error('请输入有效 RDP 密码')
    requireCurrent(context,revision,accessRevision)
    if(value.remember){await vault.remember(host,{password});notifyVaultChanged(context)}
    requireCurrent(context,revision,accessRevision)
    return context.rdp.invoke('connect',{host:host.address,port:host.port,username:host.username,domain:host.domain||'',password,width:value.width,height:value.height,network:'auto'})
   }finally{password=undefined;value.password=undefined}
  })
  guardedHandle('ssh:confirm-elevation',(event,id,requestId,password)=>{
    if(typeof password!=='string'||password.length>8192)throw new Error('确认信息无效')
    const sessions=check(event).sessions, sid=idOf(id)
    const host=sessions.elevationHost(sid)
    if(securityOwner)securityOwner.elevationTarget=host.username+'@'+host.address+':'+host.port
    return sessions.answerElevation(sid,idOf(requestId),password)
  })
  guardedHandle('ssh:cancel-elevation',(event,id,requestId)=>check(event).sessions.answerElevation(idOf(id),idOf(requestId),null))
  guardedHandle('ssh:hardware-forwarding',(event,id,enabled)=>{
    const {sessions}=check(event),sid=idOf(id)
    if(sessions.setHardwareForwarding(sid,enabled))startKeyCooldown()
  })
  guardedHandle('ssh:answer-forwarding',(event,id,request,answer,pin)=>{
    const {sessions}=check(event),sid=idOf(id)
    if(sessions.answerForwarding(sid,idOf(request),answer,pin))startKeyCooldown()
  })
  guardedHandle('ssh:fido-pin',(event,id,pin)=>{
    const {sessions}=check(event),sid=idOf(id)
    if(pin==='' && sessions.waitingForKey(sid))startKeyCooldown()
    sessions.submitPin(sid,pin)
  })
  guardedHandle('ssh:connect',async(event,id,value:unknown)=>{
    const context=check(event),{sessions,keyFiles,revision}=context,accessRevision=securityRevision;const sid=idOf(id),host=sessions.host(sid)
    if(!value||typeof value!=='object'||Array.isArray(value))throw new Error('认证信息无效')
    const input=value as Credentials
    for(const v of [input.password,input.passphrase,input.keyToken])if(v!==undefined&&(typeof v!=='string'||v.length>8192))throw new Error('认证信息无效')
    for(const v of [input.remember,input.useSaved])if(v!==undefined&&typeof v!=='boolean')throw new Error('保存选项无效')
    if(input.credentialId!==undefined){
      if(typeof input.credentialId!=='string'||!isFidoReference(input.credentialId)&&!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(input.credentialId))throw new Error('凭据引用无效')
      if(input.useSaved||input.remember||[input.password,input.passphrase,input.keyToken].some(value=>value!==undefined))throw new Error('所选凭据不能与其他认证信息或保存选项同时使用')
    }
    let key:Buffer|undefined,password=input.password,passphrase=input.passphrase
    try{
      const saved=input.credentialId?await vault.resolveCredential(host,input.credentialId):input.useSaved?await vault.resolve(host):undefined
      if(saved?.hardware){
       requireCurrent(context,revision,accessRevision)
       const hardware=await loginHardware(context,revision,[saved.hardware,...saved.backups??[]])
       requireCurrent(context,revision,accessRevision)
       requireCurrent(context,revision,accessRevision);sessions.connect(sid,{},undefined,hardware)
       return
      }
      if(saved){password=saved.password;passphrase=saved.passphrase;if(saved.privateKey)key=Buffer.from(saved.privateKey)}
      else if(input.keyToken){key=keyFiles.get(input.keyToken);if(!key)throw new Error('请重新选择私钥');keyFiles.delete(input.keyToken)}
      if(input.remember&&!input.useSaved){await vault.remember(host,{password,privateKey:key?.toString('utf8'),passphrase});notifyVaultChanged(context)}
      requireCurrent(context,revision,accessRevision);sessions.connect(sid,{password,passphrase},key)
    }finally{key?.fill(0);input.password=undefined;input.passphrase=undefined;password=undefined;passphrase=undefined}
  })
  guardedHandle('vault:available',event=>{check(event,true);return vault.available()})
  guardedHandle('fido:approve-login', async (_event,id)=>{
   if(process.platform!=='darwin'||typeof id!=='string')throw new Error('无效的远程登录请求')
   const owner=securityOwner!,access=securityRevision
   type PinRetry={payload:string;request:LoginRequest;trusted:boolean}
   const offer:{endpoint:string;payload:string;scope:object;signal:AbortSignal;valid():boolean;cancel():void;
    retry?:PinRetry;submitTouch(signature:Buffer,retry:PinRetry):void;loginReference(key:string):LoginReference|undefined;rememberLogin(ref:LoginReference):void;
    matched(index:number):Promise<void>;reference(key:string):StoredResidentCredential|undefined;submit(signature:Buffer):void}=owner.context.rdp.invoke('login-offer',id)
   const controller=new AbortController()
   owner.fidoAbort=controller
   const cancel=()=>{owner.cancelled=true;controller.abort()}
   offer.signal.addEventListener('abort',cancel,{once:true})
   const guard=()=>{
    requireCurrent(owner.context,owner.revision,access)
    if(controller.signal.aborted||owner.cancelled||securityOwner!==owner||!offer.valid())throw new Error('远程桌面登录请求已失效')
   }
   try{
    guard()
    const known=()=>JSON.parse(security.read('known-hosts-v1.json')??'{}')
    // A retry carries only a session ID. The foreground RDP ticket supplies
    // the exact key, account and host proof from its previous touch.
    const retry=offer.retry
    const {group,elevation,touchFirst}=retry?
     {group:[{request:retry.request,...verifyLogin(retry.request,known())}],elevation:false,touchFirst:false}:
     remoteElevation.resolve(offer.scope,offer.payload,known())
    const {endpoint,fingerprint,trusted,request}=group[0]
    const enrollment='enrollmentFingerprint' in group[0]?group[0].enrollmentFingerprint:undefined
    if(retry && (request.route!=='mac'||retry.trusted!==trusted||offer.payload!==pinRetryPayload(request.session)||!signedSessions.has(request.session)))
     throw new Error('本次 SSH 登录验证已失效，请重新连接')
    if(!retry&&!elevation&&signedSessions.has(request.session))throw new Error('该 SSH 会话已授权，请重新连接')
    if(group.some(item=>item.request.route!=='mac'))throw new Error('请更新远程 Windows 的 TermDesk 并重新连接')
    if(keyCoolingDown(owner.context,owner.revision))throw new Error(YUBIKEY_ERROR_PRESENTED)
    const target=request.username+'@'+endpoint
    const warning=trusted?'主机指纹与本机记录一致。':'本机未保存此地址的指纹。请通过可信渠道独立核对，无法核对请取消。'
    const scope=touchFirst?'仅为本次 SSH 连接签名。请触摸钥匙，需要 PIN 时会在本机提示。':'仅为本次 SSH 连接签名。请在本机输入 PIN 并触摸钥匙。'
    const keyList=group.map(({key})=>key.fingerprint).join('\n')
    if(!retry){
     const answer=await dialog.showMessageBox(owner.context.window,elevation?{
      type:'warning',message:'允许 '+target+' 本次提权？',
      detail:['请求来自远程桌面 '+offer.endpoint+'。仅在你刚刚发起 su 或 sudo 时确认。Windows 可能获得 root 权限，客户端无法核实具体命令。',
       '服务器指纹 '+fingerprint,warning,...(enrollment?['提权登记使用另一把主机密钥，请核对指纹 '+enrollment]:[]),
       keyList,'请在 Mac 上输入 PIN 并触摸本次登录使用的钥匙。'].join('\n\n'),
      buttons:['取消','授权本次提权'],cancelId:0,defaultId:0,signal:controller.signal
     }:{
      type:trusted?'question':'warning',message:'允许 '+offer.endpoint+' 登录 '+target+'？',
      detail:['请求用途为 '+(request.mode==='sftp'?'SFTP':'SSH')+'，登录后 Windows 可使用此 SSH 会话。','服务器指纹 '+fingerprint,
       warning,keyList,scope].join('\n\n'),
      buttons:['取消',trusted?'授权本次登录':'已核对指纹，授权本次登录'],cancelId:0,defaultId:0,signal:controller.signal
     })
     if(answer.response!==1)throw new Error(YUBIKEY_ERROR_PRESENTED)
    }
    guard()
    const markUsed=()=>{
     if(signedSessions.size>=2048)signedSessions.delete(signedSessions.values().next().value!)
     signedSessions.add(request.session)
    }
    let selected=0
    const matched=async(index:number)=>{
     guard()
     if(!group[index])throw new Error('当前 YubiKey 未匹配这台主机的登录钥匙')
     selected=index
     await offer.matched(index)
     guard()
     if(verifyLogin(group[index].request,known()).trusted!==trusted)throw new Error('服务器信任记录已改变，请重新登录')
    }
    const local=touchFirst?listFidoCredentials(security):[]
    const reference=(publicKey:string)=>offer.reference(publicKey)??local.find(entry=>entry.publicKey===publicKey && entry.handle)
    const {key,challenge}=group[0]
    if(elevation)owner.elevationTarget=target
    const {touch}=beginKeyPrompt()
    const automatic=group.length>1
    const references=touchFirst?(automatic?group:[group[selected]]).flatMap(({key})=>{
     const ref=offer.loginReference(key.publicKey)??reference(key.publicKey)
     return ref?.handle?[ref]:[]
    }):[]
    const signature=await approveMacLogin(key.publicKey,challenge,fidoRoot(),fidoRuntime(),controller.signal,touch,(serials,submit)=>{
     try{guard()}catch{cancel();return}
     owner.submitFidoPin=submit
     sendKeyPrompt(owner,{id:owner.promptId!,stage:'fido-devices',action:'read',serials,login:target})
    },automatic?{candidates:group.map(({key,challenge})=>({publicKey:key.publicKey,challenge})),matched}:undefined,
    touchFirst?{references,remember:ref=>{guard();offer.rememberLogin(ref)}}:undefined)
    guard()
    if(verifyLogin(group[selected].request,known()).trusted!==trusted)throw new Error('服务器信任记录已改变，请重新登录')
    const signed=group[selected].request
    if(touchFirst && (signature[signature.length-5]&4)===0){
     offer.submitTouch(signature,{payload:pinRetryPayload(signed.session),request:signed,trusted})
    }else offer.submit(signature)
    if(!elevation&&!retry){
     markUsed()
     remoteElevation.remember(offer.scope,signed)
    }
   }finally{
    offer.signal.removeEventListener('abort',cancel)
    offer.cancel()
   }
  })
  guardedHandle('piv:card',async (_event, input:import('../shared/pivCard').CardRequest)=>{
   const owner=securityOwner, epoch=securityRevision
   if(!owner||!input||typeof input!=='object'||Array.isArray(input))throw new Error('无效的制卡请求')
   const {slot,operation,serial,key,previous,pin,management,protectManagement,newValue,ca,certificate,pinPolicy,touchPolicy,years}=input
   if(typeof slot!=='string'||!/^(?:9[ACDE]|8[2-9A-F]|9[0-5])$/.test(slot))throw new Error('不支持的 PIV 槽位')
   let policySummary=''
   if(operation==='management'){
    if(typeof protectManagement!=='boolean'||(!protectManagement&&pin))throw new Error('请核对管理密钥的 PIN 保护设置')
    policySummary=protectManagement?'新管理密钥将保存在卡内，验证 PIV PIN 后可读取。':'未启用 PIN 保护，后续制卡需要手动输入新管理密钥。'
   }else if(protectManagement!==undefined)throw new Error('仅更改管理密钥时可设置 PIN 保护')
   if(operation==='generate'){
    if(typeof pinPolicy!=='string'||!Object.hasOwn(pinLabels,pinPolicy)||typeof touchPolicy!=='string'||!Object.hasOwn(touchLabels,touchPolicy))
     throw new Error('请选择有效的 PIN 和触摸策略')
    policySummary='\nPIN 策略 · '+pinLabels[pinPolicy]+'\n触摸策略 · '+touchLabels[touchPolicy]+'\n生成后无法修改策略。'+policyWarning(slot,pinPolicy,touchPolicy)+'\n'
   }else if(pinPolicy!==undefined||touchPolicy!==undefined)throw new Error('仅生成新密钥时可指定策略')
   if(operation==='selfsign'||years!==undefined){
    if(!years||!certificateYears.includes(years)||!['generate','selfsign'].includes(operation))throw new Error('请选择有效的自签证书期限')
    policySummary+='自签证书有效期 '+years+' 年。'+(slot==='9A'?'证书包含硬件证明和设备标识，仅向可信服务出示。':'')+'\n'
   }
   if(['generate','selfsign','import'].includes(operation))policySummary+='仅补齐缺失的 CHUID 和 CCC，保留已有值。\n'
   const messages={inspect:'读取槽位',repair:'修复智能卡识别',generate:years?'生成密钥并写入自签证书':'在空白槽位生成密钥',selfsign:previous?'续期自签证书':'生成自签证书',csr:'签署证书申请',import:previous?'更新槽位证书':'写入槽位证书',pin:'更改整张卡的 PIV PIN',puk:'更改整张卡的 PIV PUK',management:'更改整张卡的 PIV 管理密钥'}
   if(typeof operation!=='string'||!Object.hasOwn(messages,operation)||
      [key,previous,pin,management,newValue,ca,certificate].some(x=>x!==undefined&&(typeof x!=='string'||x.length>8192))||
      operation!=='inspect'&&(!Number.isSafeInteger(serial)||!serial||serial<1||serial>0xffffffff))
    throw new Error('请核对制卡参数和目标设备')
   if((operation==='csr'||years!==undefined)&&keyCoolingDown(owner.context,owner.revision))throw new Error(YUBIKEY_ERROR_PRESENTED)
   const controller=new AbortController()
   owner.fidoAbort=controller
   const confirm=operation!=='inspect'&&operation!=='csr'
   if(confirm){
    const shared=['pin','puk','management'].includes(operation)
    const refresh=process.platform==='darwin'&&!shared?'\n如 macOS 未识别 9A 证书，将尝试重新加载当前用户的智能卡服务，可能短暂中断其他智能卡操作。':''
    const result=await dialog.showMessageBox(owner.context.window,{type:'warning',message:messages[operation],
     detail:'YubiKey · '+serial+'\n'+(operation==='repair'?'仅补齐此卡缺失的 CHUID 和 CCC。不会改动任何槽位的密钥、证书、PIN 或触摸策略。':
      shared?'此设置影响所有 PIV 槽位。仅在新卡上操作，请先独立保存新值。'+policySummary:'目标槽位 '+slot+'。'+policySummary+(previous?'续证将替换现有证书，请先确认所有使用同一把钥匙的系统均接受新证书。':'请核对设备，写入期间请勿拔出钥匙。'))+refresh,
     buttons:['取消',operation==='management'?'已备份，确认更改':'确认操作'],defaultId:0,cancelId:0,signal:controller.signal})
    if(result.response!==1)throw new Error('已取消制卡')
   }
   requireCurrent(owner.context,owner.revision,epoch)
   const onTouch=(waiting:boolean)=>{
    if(!waiting){
     if(owner.promptId)sendKeyPrompt(owner,{id:owner.promptId,stage:'closed'})
     // Subsequent card write errors belong to the form, which re-reads the slot.
     owner.promptId=undefined
     return
    }
    if(owner!==securityOwner||owner.cancelled||controller.signal.aborted||owner.promptId)return
    owner.promptId=randomUUID()
    sendKeyPrompt(owner,{id:owner.promptId,stage:'piv-touch',slot,operation:operation==='csr'?'csr':previous?'renew':'selfsign'})
   }
   const result=await nativeSecurity.manageCard({slot,operation,serial,key,previous,pin,management,protectManagement,newValue,ca,certificate,pinPolicy,touchPolicy,years,confirm},controller.signal,onTouch)
   if(confirm&&process.platform==='darwin'){
    requireCurrent(owner.context,owner.revision,epoch)
    const start=performance.now()
    const status=await refreshLoginCard(operation,result,controller.signal,
     signal=>nativeSecurity.manageCard({operation:'inspect',slot:'9A',confirm:false},signal,()=>{}))
    if(status){
     result.macLogin=status
     debugLog?.write('piv.macLogin',{operation,status,ms:Math.round(performance.now()-start)})
    }
   }
   return result
  })
  guardedHandle('fido:list', async () => (await vault.hardwareRecords()).map(entry=>({
   id:entry.id,publicKey:entry.publicKey,name:fidoDisplayName(entry),username:entry.username,
   application:entry.application,credentialIdHash:entry.credentialIdHash
  })))
  guardedHandle('fido:remove-local', async (event,id) => {
   const context=check(event),revision=context.revision,access=securityRevision
   const entry=listFidoCredentials(security).find(item=>item.id===id)
   if(!entry)return false
   const answer=await confirmUnlocked(context,revision,{
    type:'question',message:'从 TermDesk 移除这条凭据？',
    detail:(fidoDisplayName(entry)||entry.username||entry.application)+'\n\n仅移除当前工作区的记录。钥匙上的凭据会保留，再次读取钥匙可恢复。',
    buttons:['取消','从 TermDesk 移除'],defaultId:0,cancelId:0,noLink:true,
   },false)
   if(answer.response!==1)return false
   requireCurrent(context,revision,access)
   const removed=await vault.removeHardware(entry)
   if(removed)notifyVaultChanged(context)
   return removed
  })
  guardedHandle('fido:pin', (event,id,fields)=>{
   const owner=securityOwner
   if(!owner?.submitFidoPin||owner.context!==check(event)||owner.promptId!==id||
      !current(owner.context,owner.revision)||owner.cancelled||owner.fidoAbort?.signal.aborted)
    throw new Error('本次 YubiKey 操作已结束，请重新读取')
   owner.submitFidoPin(fields)
   owner.submitFidoPin=undefined
  })
  guardedHandle('fido:manage', async (_event, action, shareToSession) => {
   const accessRevision=securityRevision
   const owner=securityOwner!
   if(shareToSession!==undefined && (process.platform!=='darwin'||action!=='read'||typeof shareToSession!=='string'))throw new Error('远程桌面公钥请求无效')
   const offer:{endpoint:string;signal:AbortSignal;authorize(signal:AbortSignal):Promise<boolean>;cancel():void;includeIdentity:boolean;submit(packet:string,refs:Map<string,StoredResidentCredential>):void}|undefined=shareToSession===undefined?undefined:
    owner.context.rdp.invoke('public-key-offer',shareToSession)
   const controller=new AbortController()
   owner.fidoAbort=controller
   const invalidate=()=>{owner.cancelled=true;controller.abort()}
   offer?.signal.addEventListener('abort',invalidate,{once:true})
   try{
    if(offer){
     if(keyCoolingDown(owner.context,owner.revision) || !await offer.authorize(controller.signal))
      throw new Error(YUBIKEY_ERROR_PRESENTED)
     requireCurrent(owner.context,owner.revision,accessRevision)
     if(controller.signal.aborted||owner.cancelled||securityOwner!==owner)throw new Error(YUBIKEY_ERROR_PRESENTED)
    }
    const {touch}=beginKeyPrompt()
    const root=fidoRoot()
    const started=performance.now()
    const mode=await fidoMode(root,fidoRuntime(),controller.signal)
    requireCurrent(owner.context,owner.revision,accessRevision)
    const snapshot=await manageFido(action,root,fidoRuntime(),controller.signal,touch,stage=>{
     if(securityOwner!==owner||owner.cancelled||!owner.promptId||controller.signal.aborted)return
     debugLog?.write('fido.discovery',{windowId:owner.context.window.webContents.id,stage,ms:Math.round(performance.now()-started)})
     if(stage!=='pcsc'&&stage!=='hid')sendKeyPrompt(owner,{id:owner.promptId,stage:'fido',phase:stage})
    },(serials,submit,devices)=>{
     if(securityOwner!==owner||owner.cancelled||!owner.promptId||controller.signal.aborted)return
     owner.submitFidoPin=submit
     sendKeyPrompt(owner,{id:owner.promptId,stage:'fido-devices',action,serials,devices})
    },mode)
    requireCurrent(owner.context,owner.revision,accessRevision)
    if(controller.signal.aborted)throw new Error('已取消 YubiKey 操作')
    if ('remoteKeys' in snapshot) {
     return rememberRemoteKeys(security,snapshot.remoteKeys)
    }
    if (offer) {
     const keys=outgoingPublicKeys(snapshot.entries,offer.includeIdentity)
     const packet=publicKeyPacket(keys)
     const applications=keys.map(key=>offer.includeIdentity?
      [key.name||'未设置名称',key.username||'未设置用户名',key.application].join(' · '):key.application).join('\n')
     const fields=offer.includeIdentity?'公钥、应用标识、名称、用户名和凭据 ID 摘要':'公钥和应用标识'
     const result=await dialog.showMessageBox(owner.context.window,{
      type:'question',message:'将 '+keys.length+' 个 SSH 公钥发送到 '+offer.endpoint+'？',
      detail:(offer.includeIdentity?'远程工作区会自动保存含有效用户名的登录凭据。':'')+'远程电脑可查看'+fields+'。本次不发送 PIN、私钥、原始凭据 ID 或签名权限。\n\n'+applications,
      buttons:['取消','发送公钥'],cancelId:0,defaultId:0,signal:controller.signal
     })
     requireCurrent(owner.context,owner.revision,accessRevision)
     if (controller.signal.aborted || owner.cancelled || securityOwner!==owner || result.response!==1) {
      owner.cancelled=true
      throw new Error('已取消发送公钥')
     }
     const refs=new Map<string,StoredResidentCredential>()
     for(const entry of snapshot.entries as StoredResidentCredential[]){
      if(entry.publicKey && entry.handle && !entry.requiresPin)refs.set(entry.publicKey,entry)
     }
     offer.submit(packet,refs)
     return
    }
    try { await vault.hardwareRecords(snapshot.entries,()=>{
     requireCurrent(owner.context,owner.revision,accessRevision)
     controller.signal.throwIfAborted()
    }) }
    catch(error){
     const state=action==='create'?'凭据已在钥匙上创建，':'凭据已读取，'
     const reason=error instanceof Error && [workspaceChanged,'FIDO2 凭据记录无效','FIDO2 凭据引用无效'].includes(error.message)?error.message:'数据库保存失败'
     throw new Error(state+reason.replace(/。$/,'')+'。请重新读取钥匙。')
    }
   }finally{
    offer?.signal.removeEventListener('abort',invalidate)
    offer?.cancel()
   }
  })
  guardedHandle('vault:list',(event,includeFido)=>{check(event);return vault.list(includeFido===true)})
  guardedHandle('vault:yubikey-hosts',()=>vault.yubiKeyHostIds(readWorkspace()?.hosts??[]))
  guardedHandle('vault:host',(event,host)=>{check(event);return vault.forHost(validHost(host))})
  guardedHandle('vault:save',async(event,input)=>{const {keyFiles}=check(event);if(!input||!['key','password'].includes(input.kind))throw new Error('凭据类型无效');let key:Buffer|undefined;try{if(input.kind==='key')key=takeVaultPrivateKey(input,keyFiles,true);else if(input.privateKey!==undefined||input.keyToken!==undefined&&input.keyToken!=='')throw new Error('密码凭据不能导入私钥');return await vault.save({kind:input.kind,name:input.name,username:input.username,password:input.password,privateKey:key?.toString('utf8'),passphrase:input.passphrase})}finally{key?.fill(0)}})
  guardedHandle('vault:update',async(event,id,input)=>{const {keyFiles}=check(event);idOf(id);if(!input||typeof input!=='object'||Array.isArray(input))throw new Error('凭据格式无效');let key:Buffer|undefined;try{key=takeVaultPrivateKey(input,keyFiles);return await vault.update(id,{expectedRevision:input.expectedRevision,name:input.name,username:input.username,password:input.password,privateKey:key?.toString('utf8'),passphrase:input.passphrase})}finally{key?.fill(0)}})
  guardedHandle('vault:generate',(event,name,passphrase,username)=>{check(event);return vault.generate(name,passphrase,username)})
  guardedHandle('vault:unbind',async(event,hostId)=>{const context=check(event),{window,revision}=context,accessRevision=securityRevision;if(typeof hostId!=='string'||hostId.length>256)throw new Error('主机引用无效');const entry=(await vault.list(true)).find(e=>e.hosts.some(h=>h.id===hostId&&h.primary!==false));const host=entry?.hosts.find(h=>h.id===hostId);if(!host||!entry)return;requireCurrent(context,revision,accessRevision);if((await confirmUnlocked(context,revision,{type:'question',message:'解除已移除主机的凭据引用？',detail:host.name+' · '+host.address,buttons:['取消','确认'],defaultId:0,cancelId:0},false)).response===1&&current(context,revision)){requireCurrent(context,revision,accessRevision);await vault.unbind(hostId,entry.id)}})
  guardedHandle('vault:rename',(event,id,name)=>{check(event);return vault.rename(idOf(id),name)})
  guardedHandle('vault:public',(event,id)=>{check(event);return vault.publicKey(idOf(id))})
  guardedHandle('vault:remove',async(event,id,expectedRevision)=>{const context=check(event),{window,revision}=context,accessRevision=securityRevision;idOf(id);const entry=(await vault.list()).find(value=>value.id===id);if(!entry)return;requireCurrent(context,revision,accessRevision);if((await confirmUnlocked(context,revision,{type:'warning',message:'删除这条加密凭据？',detail:(entry.name||entry.username||'未命名凭据')+'\n\n删除不可撤销；本地保存的引用会同时移除，下次连接需要重新输入凭据。不影响当前 SSH 连接，也不会修改服务器。',buttons:['取消','删除'],defaultId:0,cancelId:0},false)).response===1&&current(context,revision)){requireCurrent(context,revision,accessRevision);await vault.remove(id,expectedRevision??entry.revision??0)}})
  guardedHandle('vault:bind',(event,host,id,expectedId,alternates)=>{check(event);const h=validHost(host);if(id!==null&&!isFidoReference(id))idOf(id);return vault.bind(h,id,expectedId,alternates)})
  guardedHandle('ssh:key',async event=>{const context=check(event),{window,keyFiles,revision}=context,accessRevision=securityRevision;const result=await dialog.showOpenDialog(window,{title:'选择 SSH 私钥',properties:['openFile']});if(result.canceled)return null;requireCurrent(context,revision,accessRevision);const info=await stat(result.filePaths[0]);if(!info.isFile()||info.size>1048576)throw new Error('请选择不超过 1MB 的私钥文件');const data=await readFile(result.filePaths[0]);if(data.length>1048576||!current(context,revision)||security.status().locked||accessRevision!==securityRevision){data.fill(0);throw new Error(data.length>1048576?'私钥文件超过 1MB':'窗口或解锁状态已改变，请重新选择私钥')}for(const b of keyFiles.values())b.fill(0);keyFiles.clear();const token=randomUUID();keyFiles.set(token,data);return{token,name:basename(result.filePaths[0])}})
  guardedHandle('vault:export-credential',async(event,id,revision,masterPassword)=>{
    const context=check(event), owner=securityOwner
    if (!owner || owner.context!==context || !Number.isSafeInteger(revision) || revision<0 || typeof masterPassword!=='string') throw new Error('导出请求无效')
    const secret=await vault.exportCredential(idOf(id),revision,masterPassword)
    if (owner.cancelled || securityOwner!==owner) throw new Error('验证已取消')
    return secret
  })
  guardedHandle('vault:reveal-root',async(event,hostId:unknown)=>{
    const context=check(event), revision=context.revision, accessRevision=securityRevision
    const host=readWorkspace()?.hosts.find(item=>item.id===hostId && isSshHost(item))
    if(!host)throw new Error('请选择已保存的 SSH 主机')
    if(security.status().mode!=='yubikey')throw new Error('请先在安全设置中配对 YubiKey 并启用硬件解锁，再导出 root 密码')
    const request=securityOwner
    const password=await vault.rootPasswordForExport(host)
    requireCurrent(context,revision,accessRevision)
    if(!readWorkspace()?.hosts.some(item=>item.id===host.id && isSshHost(item) && sshEndpoint(item)===sshEndpoint(host)))throw new Error('主机已更改，请重新导出')
    if(!request || request.cancelled || securityOwner!==request)throw new Error('YubiKey 验证已取消')
    return password
  })
  guardedHandle('ssh:is-root-session',(event,id)=>check(event).sessions.isRootSession(idOf(id)))
  guardedHandle('ssh:list-linux-users',(event,id)=>check(event).sessions.listLinuxUsers(idOf(id)))
  guardedHandle('ssh:remove-linux-user',async(event,id,selection)=>{
    const context=check(event),sid=idOf(id),revision=context.revision,access=securityRevision
    const host=context.sessions.host(sid)
    const {isRoot,users}=await context.sessions.listLinuxUsers(sid)
    const selected=users.find(user=>user.status==='ok'&&user.username===selection?.username&&user.uid===selection.uid&&user.home===selection.home)
    if(!selected)throw new Error('账号已变化或受保护，请刷新用户列表')
    requireCurrent(context,revision,access)
    const endpoint=sshEndpoint(host)
    if(rootRotations.has(endpoint))throw new Error('请先完成该服务器的账户操作')
    rootRotations.set(endpoint,{session:sid,active:true})
    try{await context.sessions.removeLinuxUser(sid,selected,isRoot);return true}
    finally{rootRotations.delete(endpoint)}
  })
  guardedHandle('ssh:login-account-admin-enabled',(event,id)=>check(event).sessions.loginAccountAdminEnabled(idOf(id)))
  guardedHandle('ssh:list-authorized-account-keys',(event,id)=>check(event).sessions.listAuthorizedAccountKeys(idOf(id)))
  guardedHandle('ssh:configure-login-account',async(event,id,username,ids,admin,change)=>{
    const context=check(event), sid=idOf(id)
    if(typeof username!=='string' || typeof admin!=='boolean' || !Array.isArray(ids) || (!ids.length && !change?.remove?.length) || ids.length>512 || ids.some(id=>typeof id!=='string')) throw new Error('请核对当前账户和所选公钥')
    const revision=context.revision, access=securityRevision
    const selected=new Set<string>(ids)
    if(change?.addedIds!==undefined && (!Array.isArray(change.addedIds)||change.addedIds.length>selected.size||
       new Set(change.addedIds).size!==change.addedIds.length||change.addedIds.some((key:string)=>!selected.has(key))))
      throw new Error('新增登录密钥与已选公钥不匹配')
    const keys=await vault.accountPublicKeys(username,[...selected])
    requireCurrent(context,revision,access)
    const endpoint=sshEndpoint(context.sessions.host(sid))
    if(rootRotations.has(endpoint))throw new Error('请先完成该服务器的账户操作')
    rootRotations.set(endpoint,{session:sid,active:true})
    try {await context.sessions.configureLoginAccount(sid,username,keys,admin,change)}
    finally {rootRotations.delete(endpoint)}
  })
  guardedHandle('ssh:initialization-used',(event,id)=>check(event).sessions.initializationUsed(idOf(id)))
  guardedHandle('ssh:root-policy',(event,id)=>check(event).sessions.rootLoginPolicy(idOf(id)))
  guardedHandle('ssh:create-account',async(event,id,input:LinuxAccountInput)=>{
    const context=check(event),sid=idOf(id)
    try {
      const revision=context.revision, access=securityRevision
      const currentPort=context.sessions.host(sid).port
      const ids=validateAccountInput(input,currentPort)
      const hardwareIds=accountLoginKeys(ids).filter(isFidoReference)
      const migrating=input.port!==undefined ? input.port!==currentPort : input.mode==='initialize'&&currentPort===22
      if(hardwareIds.length && (input.mode!=='terminal'||migrating)){
        accountLoginHardware(listFidoCredentials(security),hardwareIds,input.username)
        const mode=await fidoMode(fidoRoot(),fidoRuntime(),platformAccess.signal)
        requireCurrent(context,revision,access)
        if(mode==='client' && migrating)throw new Error('远程登录钥匙不支持 SSH 端口迁移验证，请保留当前端口')
        if(mode==='client' && input.mode==='initialize' && input.rootPolicy && input.rootPolicy!=='yes')
          throw new Error('远程登录钥匙不支持 sudo 提权验证，请保留当前 root 登录策略')
      }
      const keys=input.mode==='port'||input.mode==='maintenance' ? [] : await vault.accountPublicKeys(input.username,ids)
      if (input.mode==='port'||input.mode==='maintenance') {
        const host=context.sessions.host(sid)
        if (input.username!==host.username) throw new Error('请使用当前登录账户验证新端口')
        if(input.credentialId)await vault.resolveCredential(host,input.credentialId)
      }
      requireCurrent(context,revision,access)
      // The SSH session reads the password after its asynchronous target check.
      return await runAccountOperation(context,sid,()=>context.sessions.createAccount(sid,input,keys))
    } finally {
      if (input && typeof input === 'object' && input.rootPassword!==undefined) input.rootPassword=''
    }
  })
  guardedHandle('ssh:enable-account-su',(event,id,username)=>check(event).sessions.enableAccountSu(idOf(id),username))
  guardedHandle('ssh:retry-account-key',(event,id,username,rootPassword,port)=>{const context=check(event),sid=idOf(id);return runAccountOperation(context,sid,()=>context.sessions.retryAccountKey(sid,username,rootPassword,port))})
  guardedHandle('ssh:operation',(event,id,kind,input)=>check(event).sessions.operation(idOf(id),kind,input))
  guardedHandle('ssh:cancel-scan',(event,id)=>check(event,true).sessions.cancelScan(idOf(id)))
  guardedHandle('ssh:history',async(event,id)=>{const {sessions}=check(event);try{return await readHistory(await sessions.getSftp(idOf(id)))}catch{throw new Error('无法读取命令历史，请检查连接与权限')}})
  guardedHandle('ssh:write',(event,id,data)=>{const {sessions}=check(event);if(typeof data!=='string')throw new Error('输入无效');sessions.write(idOf(id),data)})
  guardedHandle('ssh:resize',(event,id,cols,rows)=>{const {sessions}=check(event,true);if(!Number.isInteger(cols)||!Number.isInteger(rows)||cols<2||cols>1000||rows<1||rows>500)throw new Error('终端尺寸无效');sessions.resize(idOf(id),cols,rows)})
  guardedHandle('ssh:close',(event,id)=>{
    const context=check(event,true),sid=idOf(id)
    if(context.sessions.waitingForKey(sid))startKeyCooldown()
    context.sessions.close(sid)
    releaseAccountOperations(new Set([sid]))
    context.sessionIds.delete(sid)
  })
  ipcMain.on('ssh:ack',(event,id,bytes)=>{try{const {sessions}=check(event,true);if(Number.isInteger(bytes)&&bytes>0&&bytes<=65536)sessions.ack(idOf(id),bytes)}catch{ /* Invalid unsolicited acknowledgements have no effect. */ }})
  guardedHandle('files:default-local',event=>{const {files}=check(event);return files.defaultLocal(localHomeDirectory(()=>app.getPath('home')))})
  guardedHandle('files:choose',async event=>{const context=check(event),{window,files,revision}=context,accessRevision=securityRevision;const result=await dialog.showOpenDialog(window,{title:'选择本地工作目录',properties:['openDirectory','createDirectory']});if(result.canceled)return null;requireCurrent(context,revision,accessRevision);const folder=await files.authorize(result.filePaths[0]);requireCurrent(context,revision,accessRevision);return folder})
  guardedHandle('files:local',(event,root,path)=>{const {files}=check(event);return files.localList(idOf(root),path)})
  guardedHandle('files:local-ancestor',(event,root,levels)=>{const {files}=check(event);return files.localAncestor(idOf(root),levels)})
  guardedHandle('files:remote',(event,session,path)=>{const {files}=check(event);return files.remoteList(idOf(session),path)})
  guardedHandle('files:mutate',(event,session,action,path,name)=>{const {files}=check(event);if(!['mkdir','rename','delete'].includes(action))throw new Error('操作无效');return files.mutate(idOf(session),action,path,name)})
  guardedHandle('files:chmod',(event,session,path,mode)=>{const {sessions,files}=check(event);const id=idOf(session),host=sessions.host(id);return files.chmod(id,path,mode,`${host.name} · ${host.username}@${host.address}:${host.port}`)})
  guardedHandle('files:preview-text',async(event,session,path)=>{
   const context=check(event),revision=context.revision,accessRevision=securityRevision,id=idOf(session)
   const content=await context.files.previewText(id,path)
   requireCurrent(context,revision,accessRevision)
   context.sessions.host(id)
   return content
  })
  guardedHandle('files:open-remote',async(event,session,path,chooseApp=false)=>{
   const context=check(event),{window,sessions,files,revision}=context,accessRevision=securityRevision;const id=idOf(session);if(typeof chooseApp!=='boolean')throw new Error('打开方式无效')
   let application:string|undefined
   if(chooseApp){
    if(process.platform!=='darwin')throw new Error('此平台暂不支持选择打开应用，请使用默认应用打开本地副本')
    const result=await dialog.showOpenDialog(window!,{title:'选择打开本地副本的应用',defaultPath:'/Applications',properties:['openFile'],filters:[{name:'应用程序',extensions:['app']}]})
    if(result.canceled)return false
    application=await realpath(result.filePaths[0]);if(!application.toLowerCase().endsWith('.app')||!(await stat(application)).isDirectory())throw new Error('请选择本机应用程序')
   }
   requireCurrent(context,revision,accessRevision)
   const copy=await files.prepareRemoteFile(id,path)
   try{
    requireCurrent(context,revision,accessRevision)
    sessions.host(id)
    if(application)await new Promise<void>((resolve,reject)=>{execFile('/usr/bin/open',['-a',application!,copy],{shell:false,timeout:10000},error=>error?reject(new Error('所选应用无法打开本地副本')):resolve())})
    else if(await shell.openPath(copy))throw new Error('默认应用无法打开本地副本，请选择打开应用')
    return true
   }catch(error){await files.releaseRemoteFile(copy).catch(()=>{});throw new Error(error instanceof Error?error.message:'无法打开本地副本')}
  })
  guardedHandle('files:transfer',(event,request)=>{const {files}=check(event);if(!request||typeof request!=='object')throw new Error('传输请求无效');idOf(request.session);if(request.direction==='remote-copy')idOf(request.targetSession);else if(request.direction==='upload'||request.direction==='download')idOf(request.root);else throw new Error('传输方向无效');return files.enqueue(request)})
  guardedHandle('files:upload-dropped',(event,session,remoteDir,paths)=>{const {files}=check(event);return files.enqueueDropped(idOf(session),remoteDir,paths)})
  ipcMain.on('files:native-drag-available',event=>{try{event.returnValue=Boolean(check(event).finderDrag)}catch{event.returnValue=false}})
  ipcMain.on('files:start-native-drag',(event,token,session,remoteDir,items)=>{
   let context:WindowContext|undefined
   try{context=check(event);const {finderDrag}=context;if(!finderDrag)throw new Error('当前环境不支持拖出下载');finderDrag.start(idOf(token),idOf(session),remoteDir,items);traceNativeDrag('start',token,Array.isArray(items)?String(items.length):'')}
   catch(error){if(context&&typeof token==='string'&&/^[a-f0-9-]{36}$/.test(token)){traceNativeDrag('start-failed',token);const send=(value:unknown)=>context!.window.webContents.send('files:native-drag-event',value);send({type:'error',token,message:error instanceof Error?error.message:'无法开始拖出下载'});send({type:'end',token,cancelled:true});send({type:'finished',token})}}
  })
  ipcMain.on('files:cancel-native-drag',(event,token)=>{try{check(event,true).finderDrag?.cancel(idOf(token))}catch{/* Invalid or already finished drags have no effect. */}})
  guardedHandle('files:transfers',event=>{const {files}=check(event);return files.list()})
  guardedHandle('files:cancel',(event,id)=>{const {files}=check(event,true);files.cancel(idOf(id))})
  createWindow()
  app.on('activate',()=>{const primary=[...contexts.values()].find(alive);if(primary){if(primary.window.isMinimized())primary.window.restore();primary.window.show();primary.window.focus()}else createWindow()})
})
let quitCleanupStarted=false,quitCleanupFinished=false
app.on('will-quit',event=>{
 if(quitCleanupFinished)return
 event.preventDefault()
 if(quitCleanupStarted)return
 quitCleanupStarted=true
 for(const context of contexts.values())clearResources(context)
 if(idleTimer)clearInterval(idleTimer)
 // Settled promises may resume inside macOS's native quit event; defer until it unwinds.
 void Promise.allSettled([...cleanupTasks,queue,vault?.whenIdle(),snippets?.whenIdle(),security?.whenIdle(),hostSystems?.whenIdle()]).finally(()=>{security?.lock();setImmediate(()=>{quitCleanupFinished=true;app.quit()})})
})
app.on('window-all-closed',()=>{
 if(process.platform!=='darwin')app.quit()
 else if(!security?.autoLockDisabled)security?.lock()
})
