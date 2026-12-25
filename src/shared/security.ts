export class WorkspacePasswordError extends Error {}

export const NEVER_LOCK = 0
export const LOCK_MINUTES = [1, 5, 10, 30, NEVER_LOCK] as const
export type LockMinutes = typeof LOCK_MINUTES[number]
export function lockMinutesLabel(value: LockMinutes) {
  return value === NEVER_LOCK ? '从不' : `${value} 分钟`
}
export const taskLabels={pair:'配对 YubiKey',manage:'管理 YubiKey',password:'修改解锁方式',import:'导入数据库',export:'备份数据库'} as const
export type SecurityTask=keyof typeof taskLabels
export const approvalExpired = '本次验证已过期，请重新验证'
export function isExpiredApproval(error:unknown){
  return error instanceof Error && error.message.endsWith(approvalExpired)
}
export const maxWorkspaceKeys = 9
export type KeyTarget = 'add' | 'addPrimary'
export type KeyRole = 'primary' | 'backup'
export interface PairedKey { name:string; serial:number }
export const keyRoles = { primary: '主钥匙', backup: '备用钥匙' } as const
export const keyNameLimit = 40
export function validKeyName(value:unknown):value is string {
  return typeof value === 'string' && !!value.trim() && value.length <= keyNameLimit && !/[\u0000-\u001f\u007f]/.test(value)
}
export interface SecurityState { lockEpoch?:number; primaryVacant?:boolean; pairedKeys?:PairedKey[]; otherTask?:SecurityTask; configured: boolean; locked: boolean; lockMinutes: LockMinutes; mode?: 'password'|'yubikey'; migrationRequired?: boolean; error?: string }
export type YubiKeyRole = KeyRole | 'new-primary' | 'new-backup' | 'original' | 'removal' | 'paired' | 'backup-file' | 'fido'
export interface PivChoice { serial:number; role?:KeyRole; backupNumber?:number }
export type YubiKeyPromptEvent =
  | { id:string; stage:'piv-touch'; slot:string; operation:'csr'|'renew'|'selfsign' }
  | { stage: 'cooldown'; until: number }
  | { id:string; stage:'devices'; choices:PivChoice[]; selected?:number }
  | { id:string; stage:'fido'; phase:'waiting'|'connecting'|'reading'|'rdp-public' }
  | { id:string; stage:'fido-devices'; login?:string; serials:number[]; action:import('./fido').FidoAction; devices?:import('./fido').FidoDevice[] }
  | { id:string; stage:'login-pin' }
  | { id: string; stage: 'insert'; role: YubiKeyRole; loginTarget?:string; keyName?:string; removalSerial?: number; elevationTarget?: string }
  | { id: string; stage: 'touch' | 'closed' }
  | { id: string; stage: 'failed'; message: string }

export const YUBIKEY_ERROR_PRESENTED = 'TERMDESK_YUBIKEY_ERROR_PRESENTED'
export function isPresentedKeyError(error: unknown) {
  return error instanceof Error && error.message.endsWith(YUBIKEY_ERROR_PRESENTED)
}

export interface SecurityApi {
  beginTask(kind:SecurityTask, token:string):Promise<void>
  endTask(token:string):Promise<void>
  focusTask():Promise<void>
  status(): Promise<SecurityState>
  setup(password: string, lockMinutes: LockMinutes): Promise<SecurityState>
  unlock(password: string): Promise<SecurityState>
  pair(role:KeyRole,name:string,token:string):Promise<number>
  prepareKeyChange(target:KeyTarget,token:string):Promise<void>
  registerNewKey(token:string):Promise<number>
  confirmKeyChange(name:string,token:string):Promise<void>
  removeKey(serial:number,token:string):Promise<void>
  renameKey(serial:number,name:string,token:string):Promise<void>
  verifyPasswordSwitch(token:string):Promise<void>
  useHardware(minutes:LockMinutes,current:string,token:string):Promise<SecurityState>
  selectDevice(id:string,serial:number):Promise<void>
  submitLoginPin(id:string,pin:string):Promise<void>
  cancelOperation(id:string):Promise<void>
  onYubiKeyPrompt(callback:(event:YubiKeyPromptEvent)=>void):()=>void
  openDatabaseDirectory(): Promise<void>
  exportDatabase(token:string):Promise<boolean>
  selectBackup(token:string):Promise<{mode:'password'|'yubikey';name:string}|null>
  importBackup(password:string,token:string):Promise<true|MergeSummary>
  lock(): Promise<SecurityState>
  setLockMinutes(minutes: LockMinutes): Promise<SecurityState>
  changePassword(currentPassword: string, nextPassword: string, token:string): Promise<SecurityState>
  activity(): void
  onChange(callback: (state: SecurityState) => void): () => void
}

export interface MergeConflict { host:string; type:string; reason:string; action:string }
export interface MergeSummary { added:number; skipped:number; removed:number; conflicts:number; details:MergeConflict[] }
