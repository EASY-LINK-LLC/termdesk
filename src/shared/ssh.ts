import type { LinuxUserList, LinuxUser, LinuxAccountInput, LinuxAccountResult } from './linuxAccount'
import type { Host } from './model'
import type { HostSystemId } from './hostSystem'
export const yubikeyInsertPrompt = '等待插入 YubiKey'
export const yubikeyTouchPrompt = '等待触摸 YubiKey'
export type SessionState = 'idle' | 'connecting' | 'verifying' | 'authenticating' | 'connected' | 'closed' | 'error'
export type SessionMode = 'terminal' | 'sftp'
export type ElevationStage = 'insert' | 'touch' | 'pin' | 'closed'
export type SshEvent = {id:string;type:'managed-log';token:string;text?:string} | {id:string;type:'software-install-output';text:string} | {id:string;type:'software-elevation';requestId:string|null;target?:{username:string;port:number}} | {id:string; type:'cleanup-command-ready'|'account-shell-changed'|'elevation-unavailable'} | {id:string; type:'elevation'; stage:ElevationStage;login?:string;remoteMessage?:string} | { id:string; type:'fido-pin' } | { id: string; type: 'state'; state: SessionState; message: string } | { id: string; type: 'data'; data: string; bytes: number } | { id: string; type: 'system'; system: HostSystemId }
export interface Credentials { password?: string; passphrase?: string; keyToken?: string; remember?:boolean; useSaved?:boolean; credentialId?:string }
export interface SshApi {
  create(host: Host, mode?: SessionMode, via?:string): Promise<string>
  prepareJump(id:string):Promise<string>
  connect(id: string, credentials: Credentials): Promise<void>
  submitPin(id:string,pin:string):Promise<void>
  confirmElevation(id:string,requestId:string,password:string):Promise<void | {passwordError:string}>
  cancelElevation(id:string,requestId:string):Promise<void>
  chooseKey(): Promise<{ token: string; name: string } | null>
  initializationUsed(id:string):Promise<boolean>
  rootLoginPolicy(id:string):Promise<import('./linuxAccount').RootPolicy | 'forced-commands-only'>
  isRootSession(id:string):Promise<boolean>
  loginAccountAdminEnabled(id:string):Promise<boolean>
  terminalAccountRoot(id:string):Promise<boolean>
  listAuthorizedAccountKeys(id:string):Promise<import('./linuxAccount').AccountKeySnapshot>
  configureLoginAccount(id:string, username:string, credentialIds:string[], admin:boolean, change?:import('./linuxAccount').AccountKeyChange):Promise<void>
  listLinuxUsers(id:string):Promise<LinuxUserList>
  removeLinuxUser(id:string,user:LinuxUser):Promise<boolean>
  createAccount(id: string, input: LinuxAccountInput): Promise<LinuxAccountResult>
  enableAccountSu(id: string, username: string): Promise<void>
  retryAccountKey(id: string, username: string, rootPassword: string, port?:number): Promise<LinuxAccountResult>
  operation<K extends import('./operations').OpsKind>(id:string,kind:K,input?:import('./operations').OpsInput[K]):Promise<import('./operations').OpsResponse[K]>
  cancelScan(id:string):Promise<void>
  history(id: string): Promise<string[]>
  write(id: string, data: string): Promise<void>
  resize(id: string, cols: number, rows: number): Promise<void>
  ack(id: string, bytes: number): void
  close(id: string): Promise<void>
  onEvent(callback: (event: SshEvent) => void): () => void
}

export const terminalRootRequired = '请在当前终端切换到 root 后刷新'
