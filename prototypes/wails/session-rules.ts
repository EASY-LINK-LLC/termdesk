// Use TermDesk's own read-only preflights and result parsers. The caller
// selects a known operation. No IPC field is interpreted as a command.
import {foregroundShellUid,loginAccountAdminEnabled,listAuthorizedAccountKeys} from '../../src/main/terminalAccount'
import {rootLoginPolicy} from '../../src/main/rootLoginPolicy'
import {initializationUsed} from '../../src/main/sshInitialization'
import {listLinuxUsers,isRootSession} from '../../src/main/linuxAccount'
export async function sessionRules(raw:string){
 const args=JSON.parse(raw)
 const {action,user,namespace}=args
 if(action==="actions")return runActions(args)
 const call=(command,input,limit,timeout)=>JSON.parse(sessionRead(command,input,limit,timeout))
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

// All VM callbacks finish on the calling Go goroutine. SSH reads and timers
// are driven by the transport, never by a Node event loop.
async function runActions(args){
 const {host,kind,input,actionName,params}=args
 let timer,reader,logs,root=args.verified
 globalThis.setTimeout=(fn,ms)=>timer={fn,ms,done:false}
 globalThis.clearTimeout=t=>{if(t)t.done=true}
 globalThis.AbortController=class {
   signal={throwIfAborted:sessionCheck,addEventListener(){},removeEventListener(){},get aborted(){return false}}
   abort(){throw Error('cancelled')}
 }
 const client=(command,input,limit,timeout)=>JSON.parse(sessionRead(command,input,limit,timeout))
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
 const draft={save:value=>accountDraft('save',value),clear:()=>accountDraft('clear',''),read:()=>accountDraft('read','')}
 const access={
  current:host.port,
  probe:(port,user,key)=>accountProbe(port,user,key),
  login:(port,user,ids,existing,admin)=>accountLogin(port,user,JSON.stringify(accountLoginKeys(ids)),!!existing,!!admin),
  verifyAdminSession:()=>accountAdmin(),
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
   if(existing&&input.credentialId)accountPreflight(input.credentialId)
   const keys=existing?[]:await store.accountPublicKeys(input.username,ids)
   result=await original.createAccount('',input,keys)
   break
 }
 case 'ssh:retry-account-key':result=await original.retryAccountKey('',...params);break
 case 'ssh:remove-linux-user':{
  const {users,isRoot}=await original.listLinuxUsers('')
  const selected=users.find(u=>u.status==='ok'&&u.username===params[0]?.username&&u.uid===params[0].uid&&u.home===params[0].home)
  if(!selected)throw Error()
  await original.removeLinuxUser('',selected,isRoot)
  result=true
  break
 }
 default:throw Error()
 }
 return JSON.stringify({result,logs,pending:accounts.pending})
}
