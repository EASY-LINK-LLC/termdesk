import * as account from '../../src/main/vmrack'
import {serverDetail,serverRows,serverCommand,reinstallServer,serverWebUrl} from '../../src/main/vmrackDetail'
import {requestPrivateIp} from '../../src/main/vmrackPrivateIp'
import {formatVmrackBalance} from '../../src/shared/vmrack'
import {metalDetail,metalIps,metalUrl,metalLimits,metalId,metalWebAction,parseMetalAction} from '../../src/main/vmrackMetal'
import {diskCommand,firewallCommand,firewallBindings,firewallDetail,snapshotCommand,listResources,createResource,editResource} from '../../src/main/vmrackResources'
import {backupCommand,parseBackupCommand} from '../../src/main/vmrackBackup'
import {PurchaseSession,purchaseCatalog,listOrders,lookupOrder} from '../../src/main/vmrackPurchase'
import {createRecharge} from '../../src/main/vmrackRecharge'

export async function platform(text:string) {
 const {command,args,record,pending}=JSON.parse(text)
 const [revision,id,a,b,c]=args
 const saved=account.readVmrackRecord(record)
 const signal={throwIfAborted:()=>verify()}
 const send=(url,options={})=>{
  verify()
  const {status,body}=JSON.parse(requestPlatform(String(url),JSON.stringify(options)))
  let done=false
  return {status,ok:status>=200&&status<300,text:async()=>body,body:{getReader(){return {
    read(){if(done)return {done:true};done=true;return {done:false,value:Buffer.from(body)}},
    cancel(){},releaseLock(){}
  }}}}
 }
 const web=(url,options)=>{
  verify()
  const {status,body}=JSON.parse(portalFetch(String(url),options.method||'GET',options.body||''))
  return {status,ok:status>=200&&status<300,text:async()=>body}
 }
 const finish=(result,save?,extra={})=>JSON.stringify({result,save,...extra})
 if(command==='connection')return finish(account.accountInfo(saved))
 if(command==='developer')return finish(null,undefined,{external:account.vmrackSites(revision||'la').website+'/zh-CN/developer'})
 if(revision!==saved.revision)throw Error('账号已变化')
 if(command==='user-info'){
  const profile=account.makeProfile(id,saved)
  const info=await account.getVmrackUserInfo(profile,signal,send)
  const next=account.saveAccount(saved,{...profile,...account.newAccountCache(info)})
  return finish(account.accountInfo(next),next)
 }
 if(command==='rename'||command==='disconnect'){
  const next=command==='rename'?account.renameAccount(saved,id,a):account.removeAccount(saved,id)
  return finish(command==='rename'?account.accountInfo(next):null,next)
 }
 const keys=account.savedProfile(saved,id)
 const scope=JSON.stringify([revision,id])
 const confirm=async value=>confirmPlatform(account.connectionInfo(keys).account,JSON.stringify(value,(k,v)=>/password|secret|token/i.test(k)?undefined:v,2))
 const session=new PurchaseSession()
 switch(command){
 case 'enable-private-ip':{
  if(typeof a!=='string'||!/^[1-9]\d{0,19}$/.test(a))throw Error()
  if(!loginPortal())return finish('cancelled')
  const detail=await serverDetail(keys,a,signal,send)
  verify()
  if(detail.ips.some(ip=>ip.private))return finish('enabled')
  if(detail.status!==1)throw Error()
  return finish(await requestPrivateIp(a,web,signal,verify,keys.region))
 }
 case 'metal-web':{
  const server=metalId(a),action=parseMetalAction(b)
  if(!loginPortal())return finish(null)
  return finish(await metalWebAction(keys,server,action,signal,web,async(target,price)=>{
   verify()
   const detail=action.type==='upgrade'?'升级裸金属带宽，预计支付 '+formatVmrackBalance(price)+'，将从登录账号余额扣款。':'确认删除附加公网 IP？删除后地址将失效，现有连接可能中断。请同步更新系统配置和 DNS。'
   return confirmPlatform(account.connectionInfo(keys).account,target+'\n'+detail)
  },verify,send))
 }
 case 'transfer-token':return finish(keys.transferToken??null)
 case 'summary':{
  const cache=account.newAccountCache(await account.getVmrackUserInfo(keys,signal,send))
  Object.assign(keys,cache)
  return finish(cache.summary,saved)
 }
 case 'list':return finish(await account.listVmrack(keys,signal,send))
 case 'metal-limits':return finish(await metalLimits(await metalDetail(keys,a,signal,send),signal,send,keys.region))
 case 'metal-command':return finish(await serverCommand(keys,a,b,signal,send,true))
 case 'metal-detail':return finish(await metalDetail(keys,a,signal,send))
 case 'metal-ips':return finish(await metalIps(keys,a,signal,send))
 case 'metal-logs':return finish(await serverRows(keys,a,'logs',signal,send,true))
 case 'server-web':return finish(null,undefined,{external:serverWebUrl(a,b,keys.region)})
 case 'metal-open':return finish(null,undefined,{external:metalUrl(a,b,keys.region)})
 case 'detail':return finish(await serverDetail(keys,a,signal,send))
 case 'server-rows':return finish(await serverRows(keys,a,b,signal,send))
 case 'server-command':return finish(await serverCommand(keys,a,b,signal,send))
 case 'metal-reinstall':case 'reinstall':return finish(await reinstallServer(keys,a,b,confirm,verify,()=>signal,send,command==='metal-reinstall'))
 case 'backup-command':{
   const {id,command:cmd}=parseBackupCommand(a,b)
   return finish(await backupCommand(keys,id,cmd,confirm,verify,signal,send))
 }
 case 'disk-command':return finish(await diskCommand(keys,a,b,signal,send,verify))
 case 'snapshot-command':return finish(await snapshotCommand(keys,a,b,confirm,verify,()=>signal,send))
 case 'firewall-detail':return finish(await firewallDetail(keys,a,signal,send))
 case 'firewall-bindings':return finish(await firewallBindings(keys,a,signal,send))
 case 'firewall-command':return finish(await firewallCommand(keys,a,b,signal,send))
 case 'resources':return finish(await listResources(keys,a,b,signal,send))
 case 'create-resource':return finish(await createResource(keys,a,b,signal,send))
 case 'edit-resource':return finish(await editResource(keys,a,b,c,signal,send))
 case 'catalog':return finish(await purchaseCatalog(keys,a,signal,send))
 case 'order':return finish(await lookupOrder(keys,a,signal,send))
 case 'orders':return finish(await listOrders(keys,a,b,signal,send))
 case 'recharge':return finish(await createRecharge(keys,a,b,signal,send))
 case 'quote':case 'renewal-quotes':case 'disk-renewal-quotes':case 'metal-renewal-quotes':{
  const result=command==='quote'?await session.quote(keys,scope,a,b,signal,send):
    await session.renewals(keys,scope,a,signal,send,command==='renewal-quotes'?'server':command.split('-')[0])
  return finish(result,undefined,{pending:session.pending})
 }
 case 'purchase':case 'purchase-with-password':
  session.pending=pending
  return finish(await session.submit(keys,scope,a,confirm,verify,()=>signal,send,command==='purchase'?undefined:b))
 }
 throw Error('unsupported')
}
