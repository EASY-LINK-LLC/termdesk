export const ROOT_SESSION_REQUIRED = '请使用 root SSH 会话创建账户'

export function initialSshPort(current: number) {
  return current === 22 ? 22232 : current
}

export function validAccountSshPort(port: number, current: number) {
  if (port === current && Number.isInteger(port) && port >= 1 && port <= 65535) return true
  return Number.isInteger(port) && port >= 20000 && port <= 59999
}

export interface LinuxUser {
  username:string
  uid:number
  home:string
  status:'ok'|'system'|'external'|'shared'|'path'|'login'
}

export interface LinuxUserList {
  isRoot: boolean
  users: LinuxUser[]
}

export interface LinuxAccountInput {
  port?: number
  username: string
  rootPassword: string
  sudo: boolean
  credentialIds?: string[]
  credentialId?: string
}

export interface InitializedLogin { port:number; username:string; credentialIds:string[] }

export interface LinuxAccountResult {
  port?: number
  detail?: string
  username: string
  sudo: boolean
  credentialId?: string
  credentialIds: string[]
  pendingStep?: 'keys' | 'sudo' | 'port' | 'verify' | 'root' | 'save' | 'finish'
  keyStatus: 'skipped' | 'installed' | 'retry'
}

export function validLinuxUsername(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z_][a-z0-9_-]{0,31}$/.test(value)
}

export interface AuthorizedAccountKey { fingerprint:string; algorithm:string; restricted:boolean }
export interface AccountKeySnapshot { revision:string; keys:AuthorizedAccountKey[] }
export interface AccountKeyChange { revision:string; adminEnabled:boolean; remove:string[]; fingerprints:string[] }
