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
export type FidoRequest = {serial:number; pin:string} & ({action:'read'} | {action:'create'; name:string; username:string})
export interface FidoApi {
  list():Promise<ResidentCredential[]>
  removeLocal(id:string):Promise<boolean>
  manage(action:FidoRequest['action']):Promise<void>
  submitPin(id:string,request:FidoRequest):Promise<void>
}
