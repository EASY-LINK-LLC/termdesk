import { isSshHost, type Host } from '../../shared/model'
import { parseQuickConnect, type QuickConnectTarget } from '../../shared/quickConnect'

export type SearchConnection={kind:'saved';host:Host}|{kind:'temporary';target:QuickConnectTarget}|{kind:'error';message:string}|{kind:'empty'}
function addressKey(value:string){
 const raw=value.replace(/^\[|\]$/g,'').replace(/\.$/,''),separator=raw.indexOf('%'),zone=separator<0?'':raw.slice(separator)
 const address=(separator<0?raw:raw.slice(0,separator)).toLowerCase()
 if(address.includes(':')){try{return new URL(`http://[${address}]`).hostname+zone}catch{/* Preserve nonstandard stored addresses for exact matching. */}}
 return address+zone
}
export function matchesQuickConnect(host:Host,target:QuickConnectTarget){return addressKey(host.address)===addressKey(target.address)&&(!target.explicitPort||host.port===target.port)&&(!target.username||host.username===target.username)}
export function searchConnection(input:string,hosts:Host[],visible:Host[],selected=''):SearchConnection{
 const query=input.trim();if(!query)return{kind:'empty'}
 const choose=(matches:Host[]):SearchConnection=>{
  const preferred=matches.find(host=>host.id===selected)
  return preferred?{kind:'saved',host:preferred}:matches.length===1?{kind:'saved',host:matches[0]}:{kind:'error',message:'匹配到多个主机，请选择主机卡片，或输入账号@地址:端口'}
 }
 const target=parseQuickConnect(query)
 if(target){
  const matches=hosts.filter(host=>(!/^ssh\s/i.test(query)||isSshHost(host))&&matchesQuickConnect(host,target));if(matches.length)return choose(matches)
  // A literal address must not be redirected by an unrelated host display name.
  if(/[@.:\[\]]/.test(query)||/^ssh\s/i.test(query)||query.toLowerCase()==='localhost')return{kind:'temporary',target}
 }
 const names=hosts.filter(host=>host.name.toLowerCase()===query.toLowerCase())
 if(names.length)return choose(names)
 if(visible.length)return choose(visible)
 return target?{kind:'temporary',target}:{kind:'error',message:'没有匹配的主机，请输入有效 IP、主机名或 user@hostname'}
}
export function temporaryHost(target:QuickConnectTarget,id:string):Host{return{id,name:target.address,address:target.address,port:target.port,username:target.username||'root',auth:'password',group:'',tags:[],favorite:false,note:''}}
