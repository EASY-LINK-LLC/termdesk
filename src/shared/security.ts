export class WorkspacePasswordError extends Error {}

export const LOCK_MINUTES = [1, 5, 10, 30] as const
export type LockMinutes = typeof LOCK_MINUTES[number]
export const taskLabels={pair:'配对 YubiKey',password:'修改解锁方式',import:'导入数据库',export:'导出数据库'} as const
export type SecurityTask=keyof typeof taskLabels
export interface SecurityState { otherTask?:SecurityTask; configured: boolean; locked: boolean; lockMinutes: LockMinutes; mode?: 'password'|'yubikey'; migrationRequired?: boolean; error?: string }
export type YubiKeyRole = 'primary' | 'backup' | 'paired' | 'backup-file' | 'fido'
export type YubiKeyPromptEvent =
  | { id: string; stage: 'insert'; role: YubiKeyRole; elevationTarget?: string }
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
  migrate(password: string): Promise<SecurityState>
  pair(role:'primary'|'backup',token:string):Promise<number>
  useHardware(current:string,minutes:LockMinutes,token:string):Promise<SecurityState>
  cancelOperation(id:string):Promise<void>
  onYubiKeyPrompt(callback:(event:YubiKeyPromptEvent)=>void):()=>void
  openDatabaseDirectory(): Promise<void>
  exportDatabase(token:string):Promise<boolean>
  selectBackup(token:string):Promise<{mode:'password'|'yubikey';name:string}|null>
  importBackup(password:string,token:string):Promise<boolean>
  lock(): Promise<SecurityState>
  setLockMinutes(minutes: LockMinutes): Promise<SecurityState>
  changePassword(currentPassword: string, nextPassword: string, token:string): Promise<SecurityState>
  activity(): void
  onChange(callback: (state: SecurityState) => void): () => void
}
