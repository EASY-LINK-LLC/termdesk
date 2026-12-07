export interface ResidentCredential {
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
export type FidoRequest = {action:'read'; pin:string} | {action:'create'; pin:string; name:string; username:string}
export interface FidoApi {
  list():Promise<ResidentCredential[]>
  removeLocal(id:string):Promise<boolean>
  manage(request:FidoRequest):Promise<void>
}
