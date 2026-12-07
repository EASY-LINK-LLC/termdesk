import type { Host } from '../../shared/model'

export interface HostKeySelection { expected:string[]; alternates:string[] }
export interface ConnectionSetupRequest {
  keys?:HostKeySelection
  host: Host
  credentialId?: string
  password?: string
  keyToken?: string
  passphrase?: string
  save: boolean
}

export type SaveConnection = (host: Host, credentialId?: string, keys?:HostKeySelection) => Promise<Host>

/** Switch only this connection snapshot; the saved host remains unchanged. */
export function rdpConnectionHost(host:Host,port:number,domain=''):Host {
 if(!Number.isInteger(port)||port<1||port>65535)throw new Error('RDP 端口范围为 1–65535')
 if(typeof domain!=='string'||domain.length>256||/[\r\n\0]/.test(domain))throw new Error('RDP 域无效')
 return {...host,protocol:'rdp',port,auth:'password',username:host.username==='root'?'administrator':host.username,domain:domain.trim(),tags:[...host.tags]}
}
