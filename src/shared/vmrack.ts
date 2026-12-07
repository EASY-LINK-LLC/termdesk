import type {Host} from './model'

export interface VmrackKeys { region:'la'; accessKey:string; secretKey:string }
export interface VmrackServer { id:string; name:string; address:string; imageId:string; status:number }
export interface VmrackConnection { account:string; alias:string; maskedAccessKey:string; region:'la'; revision:string }
export interface VmrackAccounts { revision:string; accounts:VmrackConnection[] }
export interface VmrackInput extends VmrackKeys { alias?:string }
export interface VmrackList extends VmrackAccounts { servers:VmrackServer[] }
export interface VmrackApi {
  connection():Promise<VmrackAccounts>
  list(revision:string,account:string|VmrackInput):Promise<VmrackList>
  onChange(callback:()=>void):()=>void
  disconnect(revision:string,account:string):Promise<void>
  developer():Promise<void>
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
