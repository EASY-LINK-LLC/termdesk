import { isIPv6Address } from './terminalAddresses'

export interface QuickConnectTarget { address:string; port:number; username?:string; explicitPort:boolean }

function portNumber(value:string):number|null {
 if(!/^\d{1,5}$/.test(value))return null
 const port=Number(value)
 return port>=1&&port<=65535?port:null
}
function hostName(value:string):boolean {
 if(!value||value.length>256)return false
 if(/^[\d.]+$/.test(value))return /^(?:\d{1,3}\.){3}\d{1,3}$/.test(value)&&value.split('.').every(part=>Number(part)<=255&&(part.length===1||part[0]!=='0'))
 const domain=value.endsWith('.')?value.slice(0,-1):value
 return domain.length<=253&&domain.split('.').every(label=>/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(label))
}

/** Parse a destination only. No input is executed as a local command or Shell program. */
export function parseQuickConnect(input:string):QuickConnectTarget|null {
 if(typeof input!=='string'||input.length>600||/[\u0000-\u001f\u007f-\u009f;|&$`"']/.test(input))return null
 const parts=input.trim().split(/ +/)
 let destination='',commandPort:number|undefined
 if(parts[0]?.toLowerCase()==='ssh'){
  for(let index=1;index<parts.length;index++){
   const part=parts[index]
   if(part==='-p'){
    const parsed=portNumber(parts[++index]||'')
    if(commandPort!==undefined||parsed===null)return null
    commandPort=parsed
   }else if(part.startsWith('-')||destination)return null
   else destination=part
  }
 }else if(parts.length===1)destination=parts[0]
 if(!destination)return null

 let username:string|undefined,address=destination,inlinePort:number|undefined
 const at=destination.indexOf('@')
 if(at>=0){
  username=destination.slice(0,at);address=destination.slice(at+1)
  if(username.length>256||!/^[A-Za-z0-9_.\\-]+$/.test(username)||username.startsWith('-')||address.includes('@'))return null
 }
 if(address.startsWith('[')){
  const match=/^\[([^\]]+)\](?::([^:]+))?$/.exec(address)
  if(!match||!isIPv6Address(match[1]))return null
  address=match[1]
  if(match[2]!==undefined){const parsed=portNumber(match[2]);if(parsed===null)return null;inlinePort=parsed}
 }else{
  if(/[\[\]]/.test(address))return null
  const colons=(address.match(/:/g)||[]).length
  if(colons>1){if(!isIPv6Address(address))return null}
  else{
   if(colons===1){const separator=address.indexOf(':'),parsed=portNumber(address.slice(separator+1));if(parsed===null)return null;inlinePort=parsed;address=address.slice(0,separator)}
   if(!hostName(address))return null
  }
 }
 if(address.length>256||commandPort!==undefined&&inlinePort!==undefined)return null
 return{address,port:commandPort??inlinePort??22,...(username?{username}:{}),explicitPort:commandPort!==undefined||inlinePort!==undefined}
}
