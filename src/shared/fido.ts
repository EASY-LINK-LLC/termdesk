export type RemoteLogin = 'mac'|'smartcard'
export interface ResidentCredential {
  remote?:RemoteLogin
  credentialIdHash?:string
  id: string
  publicKey?: string
  application: string
  name: string
  username: string
}
// Keep the existing route identifiers and stored credential names for compatibility.
export const remoteLoginLabels:Record<RemoteLogin,string>={mac:'客户端授权',smartcard:'共享智能卡'}
export function publicKeyName(application:string){
  return application.replace(/^ssh:termdesk-([a-f0-9]{8})[a-f0-9]{24}$/, 'YubiKey $1')
}
export function fidoDisplayName(entry:ResidentCredential){
  return entry.remote && !entry.credentialIdHash ? publicKeyName(entry.application)+' · '+remoteLoginLabels[entry.remote] : entry.name
}
export interface FidoSnapshot {
  used: number
  limit: number
  entries: ResidentCredential[]
}
export interface KeyIdentity {
  name:string
  username:string
  credentialIdHash:string
}
export interface PublicKeyPreview extends Partial<KeyIdentity> {
  application:string
  fingerprint:string
  publicKey:string
}
export interface RemoteReadResult {
  savedIds:string[]
  previews:PublicKeyPreview[]
}
export const rdpLocalOnly = '远程桌面仅支持接收 SSH 公钥。请在插入 YubiKey 的本机创建凭据或签名。'
export type FidoRequest = {serial:number; pin:string} & ({action:'read'} | {action:'create'; name:string; username:string})
export interface FidoApi {
  approveLogin(session:string):Promise<void>
  setLoginRoute(id:string,route:RemoteLogin):Promise<string>
  list():Promise<ResidentCredential[]>
  removeLocal(id:string):Promise<boolean>
  manage(action:FidoRequest['action'],shareToSession?:string):Promise<void|RemoteReadResult>
  submitPin(id:string,request:FidoRequest):Promise<void>
}
