import type {PurchaseKind,PurchaseOrder,PurchaseOrderPage,PurchaseQuote,Catalog,CatalogOption} from './vmrackPurchase'
import type {ResourceKind,ResourceRow,ResourceEdit,ResourceCreate} from './vmrackResources'
import type {Host} from './model'

declare const __VMRACK_DEV__:boolean
export const vmrackDev=typeof __VMRACK_DEV__!=='undefined'&&__VMRACK_DEV__
export type VmrackRegion='la'|'la-test'
export function vmrackRegionLabel(region:VmrackRegion){
  return vmrackDev&&region==='la-test'?'测试环境 · LA':'洛杉矶'
}
export interface VmrackKeys { region:VmrackRegion; accessKey:string; secretKey:string }
export interface VmrackServer { id:string; serverId:string; name:string; address:string; additionalAddresses:string[]; imageId:string; status:number; regionId?:string; regionName?:string; osName?:string }
export const serverStates=['未指定','运行中','创建中','重启中','关机中','已关机','开机中','待回收']
export interface VmrackDetail extends VmrackServer {
  region:string; created:string; expires:string; autoRenew?:boolean
  cpu:string; memory:string; systemDisk:string; os:string
  bandwidth:string; line:string; bandwidthExpires:string
  traffic:{quota:string; unit:string; usedGB:string; reset:string}
  disks:{id:string;name:string;type:string;size:string;expires:string;autoRenew?:boolean}[]
  ips:{address:string;private:boolean;main:boolean;nic:string;bandwidth:string;line:string;expires:string;status:string}[]
}
export interface MetalDetail {
  serverId:string; name:string; region:string; regionId:string; status:number; created:string; expires:string; autoRenew?:boolean
  os:string; address:string; addresses:string[]; bandwidth:string; lineId:string; spec:string
  hardware:import('./vmrackMetalHardware').HardwareField[]
}
export interface MetalIp {id:string;address:string;status:string;expires:string;group:'base'|'extra'|'unknown'}
export type MetalWebAction={type:'groups'|'logs'}|{type:'delete';ipId:string;address:string}|{type:'upgrade';lineId:string;current:string;bandwidth:string}
export type MetalWebResult={type:'groups';ips:MetalIp[]}|{type:'logs';rows:ResourceRow[]}|{type:'deleted'}|{type:'ordered';orderId:string;payment:string}
export type MetalCommand=Exclude<ServerCommand,{type:'firewall'|'bind'}>
export type ServerRelated='firewall'|'ssh'|'logs'|'backup'|'disk'
export type ServerWebPage='overview'|'ip'|'disk'|'snapshot'|'ssh'
export type ServerCommand={type:'rename';name:string}|{type:'start'|'stop'|'reboot'}|{type:'firewall';group:string}|{type:'bind';key:string}|{type:'renew';enabled:boolean}
export type ReinstallInput={imageId:string}&({mode:'password';password:string}|{mode:'key';keyId:string})
export type RenewalQuote=Pick<PurchaseQuote,'ticket'|'subtotal'|'discount'|'total'>&{kind:'renewal';resource:'server'|'disk'|'metal';resourceId:string;months:string}
export interface VmrackConnection { account:string; alias:string; maskedAccessKey:string; summary?:VmrackAccountSummary; region:VmrackRegion; revision:string }
export interface VmrackAccounts { revision:string; accounts:VmrackConnection[] }
export interface VmrackInput extends VmrackKeys { alias?:string }
export interface VmrackAccountSummary { email:string; balanceCents:string; updatedAt?:string }
export interface VmrackUserInfo extends Pick<VmrackAccountSummary,'email'|'balanceCents'> { transferToken:string }
export interface VmrackApi {
  recharge(revision:string,account:string,network:1|2,dollars:string):Promise<import('./vmrackRecharge').RechargeReceipt>
  connection():Promise<VmrackAccounts>
  summary(revision:string,account:string):Promise<VmrackAccountSummary>
  userInfo(revision:string,account:VmrackInput):Promise<VmrackAccounts>
  transferToken(revision:string,account:string):Promise<string|null>
  list(revision:string,account:string):Promise<VmrackServer[]>
  metalDetail(revision:string,account:string,id:string):Promise<MetalDetail>
  metalIps(revision:string,account:string,id:string):Promise<MetalIp[]>
  metalLogs(revision:string,account:string,id:string):Promise<ResourceRow[]>
  metalCommand(revision:string,account:string,id:string,command:MetalCommand):Promise<void>
  metalReinstall(revision:string,account:string,id:string,input:ReinstallInput):Promise<boolean>
  metalWeb(revision:string,account:string,id:string,action:MetalWebAction):Promise<MetalWebResult|null>
  metalOpen(revision:string,account:string,id:string,page:'overview'|'ip'|'logs'|'guide'):Promise<void>
  metalLimits(revision:string,account:string,id:string):Promise<{min:number;max:number;step:number}>
  detail(revision:string,account:string,id:string):Promise<VmrackDetail>
  serverRows(revision:string,account:string,id:string,kind:ServerRelated):Promise<ResourceRow[]>
  serverCommand(revision:string,account:string,id:string,command:ServerCommand):Promise<void>
  enablePrivateIp(revision:string,account:string,id:string):Promise<'submitted'|'cancelled'|'enabled'>
  serverWeb(revision:string,account:string,id:string,page:ServerWebPage):Promise<void>
  snapshotCommand(revision:string,account:string,id:string,command:import('./vmrackResources').SnapshotCommand):Promise<boolean>
  backupCommand(revision:string,account:string,id:string,command:import('./vmrackBackup').BackupCommand):Promise<import('./vmrackBackup').BackupResult>
  diskCommand(revision:string,account:string,id:string,command:import('./vmrackResources').DiskCommand):Promise<void>
  renewalQuotes(revision:string,account:string,id:string,resource:RenewalQuote['resource']):Promise<RenewalQuote[]>
  reinstall(revision:string,account:string,id:string,input:ReinstallInput):Promise<boolean>
  quote(revision:string,account:string,kind:PurchaseKind,values:Record<string,string>):Promise<PurchaseQuote>
  purchaseWithPassword(revision:string,account:string,ticket:string,password:string):Promise<PurchaseOrder|null>
  purchase(revision:string,account:string,ticket:string):Promise<PurchaseOrder|null>
  order(revision:string,account:string,id:string):Promise<PurchaseOrder>
  orders(revision:string,account:string,offset:number,limit:number):Promise<PurchaseOrderPage>
  catalog(revision:string,account:string,which:Catalog):Promise<CatalogOption[]>
  firewallDetail(revision:string,account:string,id:string):Promise<ResourceRow>
  firewallBindings(revision:string,account:string,id:string):Promise<ResourceRow[]>
  firewallCommand(revision:string,account:string,id:string,command:import('./vmrackFirewall').FirewallCommand):Promise<void>
  resources(revision:string,account:string,kind:ResourceKind,relatedId?:string):Promise<ResourceRow[]>
  createResource(revision:string,account:string,kind:'ssh'|'firewall',input:ResourceCreate):Promise<void>
  editResource(revision:string,account:string,kind:ResourceKind,id:string,edit:ResourceEdit):Promise<void>
  onChange(callback:()=>void):()=>void
  rename(revision:string,account:string,alias:string):Promise<VmrackAccounts>
  disconnect(revision:string,account:string):Promise<void>
  developer(region?:VmrackRegion):Promise<void>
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
