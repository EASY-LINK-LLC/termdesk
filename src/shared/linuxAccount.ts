export const ALREADY_INITIALIZED = '此主机已执行过一键初始化，请使用对应的单独功能。'
export type RecoveryTool = 'accounts'|'port'|'policy'|'password'
export const ROOT_SESSION_REQUIRED = '请在当前终端切换到 root 后重试'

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

export const rootPolicies = ['yes','prohibit-password','no'] as const
export type RootPolicy = typeof rootPolicies[number]
export function isRootPolicy(value:unknown): value is RootPolicy {
  return rootPolicies.some(policy=>policy===value)
}
export type LinuxAccountInput = {
  username: string
  sudo: boolean
  credentialIds?: string[]
  credentialId?: string
} & (
  | { mode?: 'initialize'; port?: number; rootPassword: string; rootPolicy?:RootPolicy }
  | { mode:'initialize'; port?:number; rotateRoot:false; rootPassword?:never; rootPolicy?:RootPolicy }
  | { mode:'bind'; port:number; rootPassword?:never; rootPolicy?:never }
  | { mode:'maintenance'; oneClick?:true; port?:number; rootPassword?:string; rootPolicy?:RootPolicy; sudo:false }
  | { mode: 'terminal'; port?: number; rootPassword?: never }
  | { mode: 'port'; oneClick?:true; port: number; rootPassword?: never; credentialId:string; sudo:false }
)

export interface InitializedLogin { port:number; username:string; credentialIds:string[] }

export interface LinuxAccountResult {
  recoveryTool?: RecoveryTool
  portOnly?: boolean
  maintenance?: boolean
  rootPolicy?: RootPolicy
  passwordSaved?: boolean
  portSaved?: boolean
  port?: number
  detail?: string
  username: string
  sudo: boolean
  credentialId?: string
  credentialIds: string[]
  allowUsers?: 'added' | 'source' | 'unchanged'
  pendingStep?: 'keys' | 'sudo' | 'port' | 'allowUsers' | 'verify' | 'root' | 'save' | 'savePort' | 'finish' | 'policy'
  keyStatus: 'skipped' | 'installed' | 'retry'
}

export function validLinuxUsername(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z_][a-z0-9_-]{0,31}$/.test(value)
}

export interface AuthorizedAccountKey { fingerprint:string; algorithm:string; restricted:boolean }
export interface AccountKeySnapshot { revision:string; keys:AuthorizedAccountKey[] }
export interface AccountKeyChange { addedIds?:string[]; revision:string; adminEnabled:boolean; remove:string[]; fingerprints:string[] }
