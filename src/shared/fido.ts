export interface ResidentCredential {
  credentialIdHash?:string
  id: string
  publicKey?: string
  application: string
  name: string
  username: string
}
export function publicKeyName(application:string){
  return application.replace(/^ssh:termdesk-([a-f0-9]{8})[a-f0-9]{24}$/, 'YubiKey $1')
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
export const rdpLocalOnly = '请先开启智能卡共享，或在插入 YubiKey 的本机创建凭据。'
export const modeError='无法确认智能卡共享状态，请更新两端 TermDesk 并重新连接远程桌面'
export const modeBusy='智能卡共享状态正在切换，请稍后重试'
export const modeChanged='智能卡共享状态已改变，请重新发起操作'
export type FidoAction = 'read'|'create'
export interface FidoDevice {
  serial:number
  pinSet:boolean
  minimum:number
  ready?:true
}
export type FidoRequest = {serial:number} & (
  | {action:'read'; step?:never; pin:string}
  | {action:'create'; step?:never; pin:string; name:string; username:string}
  | {action:'create'; step:'setup'; newPin:string}
  | {action:'create'; step:'continue'; name:string; username:string}
  | {action:'create'; step:'discard'}
)
export interface FidoApi {
  approveLogin(session:string):Promise<void>
  list():Promise<ResidentCredential[]>
  removeLocal(id:string):Promise<boolean>
  manage(action:FidoAction,shareToSession?:string):Promise<void|RemoteReadResult>
  submitPin(id:string,request:FidoRequest):Promise<void>
}
