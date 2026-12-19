// Use TermDesk's own read-only preflights and result parsers. The caller
// selects a known operation. No IPC field is interpreted as a command.
import {foregroundShellUid,loginAccountAdminEnabled,listAuthorizedAccountKeys} from '../../src/main/terminalAccount'
import {rootLoginPolicy} from '../../src/main/rootLoginPolicy'
import {initializationUsed} from '../../src/main/sshInitialization'
import {listLinuxUsers,isRootSession} from '../../src/main/linuxAccount'
function read(command,input,limit,timeout){
 try{return JSON.parse(sessionRead(command,input,limit,timeout))}
 catch{throw new Error('未收到服务器的完整结果，请检查账户状态后再试')}
}
export async function sessionRules(raw:string){
 const args=JSON.parse(raw)
 const {action,user,namespace}=args
 if(action==="actions")return runActions(args)
 const call=read
 const run=script=>call('exec /bin/sh -s',script,4096,30000)
 const foreground=await foregroundShellUid(call)
 switch(action){
 case 'foreground':return JSON.stringify(foreground)
 case 'ssh:terminal-account-root':return JSON.stringify(foreground==='0')
 case 'ssh:login-account-admin-enabled':return JSON.stringify(await loginAccountAdminEnabled(call,user,namespace))
 case 'ssh:list-authorized-account-keys':return JSON.stringify(await listAuthorizedAccountKeys(call,user))
 case 'ssh:initialization-used':return JSON.stringify(await initializationUsed(run))
 case 'ssh:root-policy':return JSON.stringify(await rootLoginPolicy(run))
 case 'ssh:is-root-session':return JSON.stringify(await isRootSession(call))
 case 'ssh:list-linux-users':return JSON.stringify(await listLinuxUsers(call))
 }
 throw Error()
}

import {SessionActions} from 'session-actions'
import {AccountStore} from 'account-store'
import {accountLoginKeys} from '../../src/shared/vault'
import {LinuxAccountOperations,validateAccountInput} from '../../src/main/linuxAccount'

// Keep the same pending-step handling as Electron. Only locally defined
// messages can reach the renderer, never raw SSH errors or key material.
function requireLogin(result){
 switch(result){
 case 'ok':return
 case 'cancelled':throw new Error('已取消 SSH 验证')
 case 'busy':throw new Error('正在验证登录或等待提权确认，请稍后重试')
 case 'unavailable':throw new Error('当前 SSH 会话不可用，请检查连接并刷新')
 case 'credential':throw new Error('登录凭据不可用，请核对所选凭据与目标账号')
 case 'privateKey':throw new Error('无法读取登录私钥，请检查私钥格式和口令')
 case 'publicKey':throw new Error('无法解析所选 SSH 公钥，请检查密钥格式')
 case 'dns':throw new Error('无法解析 SSH 主机地址，请检查域名和 DNS')
 case 'refused':throw new Error('TCP 连接被拒绝，请检查目标端口和 SSH 服务')
 case 'unreachable':throw new Error('无法到达 SSH 服务器，请检查网络和路由')
 case 'dialTimeout':throw new Error('TCP 连接超时，请检查网络、端口映射和防火墙')
 case 'network':throw new Error('未能建立 TCP 连接，请检查目标地址和网络')
 case 'disconnected':throw new Error('SSH 验证期间连接中断，请检查服务器状态')
 case 'hostChanged':throw new Error('目标服务器指纹与当前 SSH 会话不一致，已停止验证。请核对目标主机')
 case 'negotiation':throw new Error('SSH 算法协商失败，请核对客户端与服务器支持的算法')
 case 'handshake':throw new Error('TCP 已连接，但 SSH 握手未完成，请检查目标端口的 SSH 服务')
 case 'handshakeTimeout':throw new Error('TCP 已连接，但 SSH 握手超时')
 case 'loginTimeout':throw new Error('SSH 认证超时，请检查服务器响应及授权状态')
 case 'keyUnconfirmed':throw new Error('SSH 服务未确认公钥，请核对目标账号、公钥和登录策略')
 case 'keyUnavailable':throw new Error('当前 SSH 登录步骤不支持公钥认证，请核对账号和登录策略')
 case 'signedButNotLoggedIn':throw new Error('YubiKey 已签名，但 SSH 登录未通过，请核对服务器认证策略')
 case 'authFailed':throw new Error('SSH 登录认证未通过，请核对目标账号、登录凭据和登录策略')
 case 'additionalAuth':throw new Error('SSH 服务器要求额外认证，尚未完成登录')
 case 'device':throw new Error('YubiKey 验证未完成，请检查设备和授权状态')
 case 'pinIncorrect':throw new Error('FIDO2 PIN 错误')
 case 'pinLocked':throw new Error('FIDO2 PIN 已锁定')
 case 'touchTimeout':throw new Error('等待触摸 YubiKey 超时，请重试')
 case 'deviceMismatch':throw new Error('当前 YubiKey 与所选 SSH 凭据不匹配，请核对钥匙')
 case 'deviceMissing':throw new Error('未检测到可用的 YubiKey，请检查连接和 FIDO2 接口')
 case 'signatureInvalid':throw new Error('钥匙签名与已保存的公钥不匹配')
 case 'notVerified':throw new Error('服务器未要求验证所选凭据，无法确认登录方式')
 case 'forward':throw new Error('无法建立 SSH 代理转发，未完成提权验证')
 case 'admin':throw new Error('新账号未通过 sudo 提权验证，请检查代理转发和提权配置')
 default:throw new Error('未收到有效的 SSH 验证结果，请保留当前会话并重试')
 }
}

// All VM callbacks finish on the calling Go goroutine. SSH reads and timers
// are driven by the transport, never by a Node event loop.
async function runActions(args){
 const {host,kind,input,actionName,params}=args
 for(const index of args.missing??[])params[index]=undefined
 let timer,reader,logs,root=args.verified
 globalThis.setTimeout=(fn,ms)=>timer={fn,ms,done:false}
 globalThis.clearTimeout=t=>{if(t)t.done=true}
 globalThis.AbortController=class {
   signal={throwIfAborted:sessionCheck,addEventListener(){},removeEventListener(){},get aborted(){return false}}
   abort(){throw Error('cancelled')}
 }
 const client=(command,input,limit,timeout)=>read(command,input,limit,timeout)
 Object.assign(client,{once(){},off(){},exec(command,ready){
   const listeners={}
   const stream={
     stderr:{resume(){}},on(name,cb){listeners[name]=cb},once(name,cb){listeners[name]=cb},
     setEncoding(){},signal(){},destroy(){},
     end(payload){
       const install=kind==='softwareInstall'&&command==='exec /usr/bin/python3 -I -u - 2>&1'
       const {code,output}=JSON.parse(sessionExec(command,String(payload),timer.ms,install))
       if(!install)listeners.data(Buffer.from(output))
       listeners.close(code)
     }
   }
   ready(null,stream)
 }})
 const channel={
   once(){},on(name,cb){if(name==='data')reader=cb},
   off(name){if(name==='data')reader=undefined},
   write(command,cb){
     const wait=timer&&!timer.done
     sessionTerminal(command,wait?timer.ms:0,()=>cb?.(),chunk=>{
       let data=Buffer.from(chunk,'base64')
       if(reader)reader(data)
       if(session.firewallCapture)data=session.firewallCapture.output(data)
       return JSON.stringify({data:data.toString('base64'),done:timer.done})
     })
   }
 }
 const state=()=>JSON.parse(sessionStatus())
 const store=new AccountStore()
 let keyNumber=0,failedKey=0
 const draft={save:value=>accountDraft('save',value),clear:()=>accountDraft('clear',''),read:()=>accountDraft('read','')}
 const access={
  current:host.port,
  probe(port,user,key){
   keyNumber++
   try{requireLogin(accountProbe(port,user,key))}
   catch(error){failedKey=keyNumber;throw error}
  },
  login(port,user,ids,existing,admin){
   requireLogin(accountLogin(port,user,JSON.stringify(accountLoginKeys(ids)),!!existing,!!admin))
  },
  verifyAdminSession(){
   try{accountAdmin()}
   catch{throw new Error('请先在本窗口用普通账号登录同一主机并提权到 root，保留该会话后再限制 root 登录')}
  },
  migrated:port=>{accountMigrated(port);host.port=port},
  savePort:port=>store.saveSshPort(host,port)
 }
 const accounts=new LinuxAccountOperations((password,login)=>store.saveRotatedRoot(host,password,login),access,draft)
 accounts.pending=args.pending
 const session={
   mode:'terminal',client,channel,host,hostKey:true,
   accounts,migratedPort:args.migrated,
   get state(){return state().state},get inputRevision(){return state().revision},
   get promptLine(){return state().line},get editingInput(){return state().editing},
   get shellRootVerified(){return root},set shellRootVerified(v){root=v;sessionVerified(v)},
   get supervisorLogs(){return new Map(args.logs||[])},set supervisorLogs(value){logs=[...value]}
 }
 const original=new SessionActions(session)
 let result
 switch(actionName){
 case 'ssh:operation':result=await original.operation('',kind,input);break
 case 'ssh:terminal-account-root':result=await original.terminalAccountRoot('');break
 case 'ssh:root-policy':result=await original.rootLoginPolicy('');break
 case 'ssh:list-linux-users':result=await original.listLinuxUsers('');break
 case 'ssh:enable-account-su':result=await original.enableAccountSu('',params[0]);break
 case 'ssh:configure-login-account':{
  const keys=await store.accountPublicKeys(params[0],[...new Set(params[1])])
  result=await original.configureLoginAccount('',params[0],keys,params[2],params[3]);break
 }
 case 'ssh:create-account':{
   const input=params[0]
   const ids=validateAccountInput(input,host.port)
   const existing=input.mode==='maintenance'||input.mode==='port'
   if(existing&&input.username!==host.username)throw new Error('请使用当前登录账户验证新端口')
   if(existing&&input.credentialId){
    try{accountPreflight(input.credentialId)}
    catch{throw new Error('新端口登录凭据不可用')}
   }
   const keys=existing?[]:await store.accountPublicKeys(input.username,ids)
   result=await original.createAccount('',input,keys)
   break
 }
 case 'ssh:retry-account-key':result=await original.retryAccountKey('',...params);break
 case 'ssh:remove-linux-user':{
  const {users,isRoot}=await original.listLinuxUsers('')
  const selected=users.find(u=>u.status==='ok'&&u.username===params[0]?.username&&u.uid===params[0].uid&&u.home===params[0].home)
  if(!selected)throw Error('账号已变化或受保护，请刷新用户列表')
  await original.removeLinuxUser('',selected,isRoot)
  result=true
  break
 }
 default:throw Error()
 }
 // A partially completed operation resolves instead of rejecting. Apply
 // the same diagnostic boundary to the inline detail next to its retry button.
 if(kind==='account' && result?.pendingStep && result.detail){
  if(!knownMessage(result.detail))delete result.detail
  else if(failedKey)result.detail='验证第 '+failedKey+' 把公钥时，'+result.detail
 }
 return JSON.stringify({result,logs,pending:accounts.pending})
}
