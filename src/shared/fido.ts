export type RemoteLogin = 'mac'|'smartcard'
export interface ResidentCredential {
  remote?:RemoteLogin
  id: string
  publicKey?: string
  application: string
  name: string
  username: string
}
export interface FidoSnapshot {
  used: number
  limit: number
  entries: ResidentCredential[]
}
export interface PublicKeyPreview {
  application:string
  fingerprint:string
  publicKey:string
}
export const rdpLocalOnly = '远程桌面仅支持接收 SSH 公钥。请在插入 YubiKey 的本机创建凭据或签名。'
export type FidoRequest = {serial:number; pin:string} & ({action:'read'} | {action:'create'; name:string; username:string})
export interface FidoApi {
  approveLogin(session:string):Promise<void>
  saveLogin(publicKey:string,username:string,route:RemoteLogin):Promise<void>
  list():Promise<ResidentCredential[]>
  removeLocal(id:string):Promise<boolean>
  manage(action:FidoRequest['action'],shareToSession?:string):Promise<void|PublicKeyPreview[]>
  submitPin(id:string,request:FidoRequest):Promise<void>
}
