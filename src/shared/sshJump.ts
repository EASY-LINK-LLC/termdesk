import type { Host } from './model'
import { isFidoReference, type CredentialMeta } from './vault'

export type JumpTarget = Pick<Host,'username'|'address'|'port'>

// Accept only plain interactive destinations. Shell syntax, remote commands,
// forwarding options and aliases with options belong to the remote shell.
export function parseJump(line:string, login:string):JumpTarget|undefined {
  if(line.length>600 || !/^ *ssh +/.test(line) || /[^a-zA-Z0-9_ .:@[\]-]/.test(line))return
  const words=line.trim().split(/ +/).slice(1)
  let port:number|undefined,user:string|undefined
  // OpenSSH also accepts a port flag immediately after the destination.
  if(words.length>1 && !words[0].startsWith('-') && words[1].startsWith('-p'))words.push(words.shift()!)
  while(words.length>1){
    const flag=words.shift()!
    if(flag==='--')break
    if(flag.startsWith('-p') && port===undefined){
      const value=flag.slice(2)||words.shift()||''
      if(!/^\d{1,5}$/.test(value)||Number(value)<1||Number(value)>65535)return
      port=Number(value)
    }else if(flag.startsWith('-l') && user===undefined)user=flag.slice(2)||words.shift()
    else return
  }
  if(words.length!==1)return
  const parts=words[0].split('@')
  if(parts.length>2 || parts.length===2 && user!==undefined)return
  const username=parts.length===2?parts[0]:user??login
  const address=parts.at(-1)!.replace(/^\[([a-fA-F0-9:.]+:[a-fA-F0-9:.]*)\]$/,'$1')
  if(!/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(username))return
  if(!/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,252}$/.test(address) && !/^(?=[^:]*:[^:]*:)[a-fA-F0-9:.]{2,45}$/.test(address))return
  return {username,address,port:port??22}
}

// Only keep a possible SSH command initiated by local input at a prompt.
// Never reconstruct commands from remote screen contents or shell history.
export function jumpInput(){
  let candidate:string|null=''
  return {
    reset(){candidate=''},
    read(data:string,prompt:boolean,login:string){
      if(data==='\r'||data==='\n'){
        const line=candidate
        candidate=''
        return line ? parseJump(line,login) : undefined
      }
      if(data==='\x03'||data==='\x15'){candidate='';return}
      if(/^\x1b\[[IO]$/.test(data))return
      if(data.startsWith('\x1b[200~') && data.endsWith('\x1b[201~'))data=data.slice(6,-6)
      if(/[\r\n]/.test(data)){candidate=/[\r\n]$/.test(data)?'':null;return}
      if(candidate===null)return
      if(data==='\x7f'||data==='\b'){candidate=candidate.slice(0,-1);return}
      if(!candidate && !prompt){candidate=null;return}
      const next=candidate+data
      candidate=next.length<=600 && /^ *(?:s(?:s(?:h(?: [a-zA-Z0-9_ .:@[\]-]*)?)?)?)?$/.test(next) ? next : null
    }
  }
}

export function jumpCredential(items:CredentialMeta[],username:string){
  const keys=items.filter(item=>item.username===username && isFidoReference(item.id))
  return keys.length===1?keys[0].id:undefined
}

export function jumpName(host:JumpTarget){
  return host.username+'@'+(host.address.includes(':')?'['+host.address+']':host.address)+':'+host.port
}
