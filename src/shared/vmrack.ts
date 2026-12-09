import type {PurchaseKind,PurchaseOrder,PurchaseQuote,Catalog,CatalogOption} from './vmrackPurchase'
import type {ResourceKind,ResourceRow,ResourceEdit,ResourceCreate} from './vmrackResources'
import type {Host} from './model'

export interface VmrackKeys { region:'la'; accessKey:string; secretKey:string }
export interface VmrackServer { id:string; name:string; address:string; imageId:string; status:number }
export interface VmrackConnection { account:string; alias:string; maskedAccessKey:string; summary?:VmrackAccountSummary; region:'la'; revision:string }
export interface VmrackAccounts { revision:string; accounts:VmrackConnection[] }
export interface VmrackInput extends VmrackKeys { alias?:string }
export interface VmrackAccountSummary { email:string; balanceCents:string; updatedAt?:string }
export interface VmrackUserInfo extends Pick<VmrackAccountSummary,'email'|'balanceCents'> { transferToken:string }
export interface VmrackApi {
  recharge(revision:string,account:string,network:1|2,dollars:string):Promise<import('./vmrackRecharge').RechargeReceipt>
  rechargeHistory(revision:string,account:string):Promise<import('./vmrackRecharge').RechargeRecord[]>
  connection():Promise<VmrackAccounts>
  summary(revision:string,account:string):Promise<VmrackAccountSummary>
  userInfo(revision:string,account:VmrackInput):Promise<VmrackAccounts>
  transferToken(revision:string,account:string):Promise<string|null>
  list(revision:string,account:string):Promise<VmrackServer[]>
  quote(revision:string,account:string,kind:PurchaseKind,values:Record<string,string>):Promise<PurchaseQuote>
  purchaseWithPassword(revision:string,account:string,ticket:string,password:string):Promise<PurchaseOrder|null>
  purchase(revision:string,account:string,ticket:string):Promise<PurchaseOrder|null>
  order(revision:string,account:string,id:string):Promise<PurchaseOrder>
  orderHistory(revision:string,account:string):Promise<string[]>
  catalog(revision:string,account:string,which:Catalog):Promise<CatalogOption[]>
  resources(revision:string,account:string,kind:ResourceKind,relatedId?:string):Promise<ResourceRow[]>
  createResource(revision:string,account:string,kind:'ssh'|'firewall',input:ResourceCreate):Promise<void>
  editResource(revision:string,account:string,kind:ResourceKind,id:string,edit:ResourceEdit):Promise<void>
  onChange(callback:()=>void):()=>void
  rename(revision:string,account:string,alias:string):Promise<VmrackAccounts>
  disconnect(revision:string,account:string):Promise<void>
  developer():Promise<void>
}
export function formatVmrackBalance(cents:string){
  if(!/^-?\d+$/.test(cents))return '未提供'
  const digits=cents.replace(/^-?0*/,'').padStart(3,'0')
  const sign=cents.startsWith('-')&&digits!=='000'?'-':''
  return sign+'$ '+digits.slice(0,-2)+'.'+digits.slice(-2)
}
export function platformHost(server:VmrackServer,group:string,protocol:'ssh'|'rdp'='ssh'):Host {
  if(!server.address)throw new Error('此实例没有公网 IP')
  const windows=protocol==='rdp'
  return {id:server.id,name:server.name,address:server.address,port:windows?3389:22,protocol,
    username:windows?'Administrator':'root',auth:windows?'password':'key',group,tags:[],favorite:false,note:''}
}
export function indexPlatformHosts(hosts:Host[]) {
  const byId=new Map<string,Host>(),byEndpoint=new Map<string,Host>()
  function add(host:Host){
    byId.set(host.id,host)
    const key=[host.protocol??'ssh',host.port,host.address].join('/')
    if(!byEndpoint.has(key))byEndpoint.set(key,host)
  }
  hosts.forEach(add)
  function find(server:VmrackServer,protocol:'ssh'|'rdp'='ssh'){
    const windows=protocol==='rdp'
    return byId.get(server.id)??byEndpoint.get([windows?'rdp':'ssh',windows?3389:22,server.address].join('/'))
  }
  return {add,find}
}
