import { createHash } from 'node:crypto'
import { publicKeyPreview } from './rdpPublicKeys'
import type { RemoteLogin, ResidentCredential } from '../shared/fido'
import type { DocumentStore } from './workspaceDatabase'

export interface StoredResidentCredential extends ResidentCredential {
  deviceSerial?: number
  handle?: string
  requiresPin?: boolean
}

function validSerial(value: number | undefined) {
  return value === undefined || Number.isSafeInteger(value) && value > 0 && value <= 0xffffffff
}

function validHandle(entry:StoredResidentCredential) {
  if (entry.handle === undefined) return true
  if (typeof entry.handle !== 'string' || !entry.handle || entry.handle.length > 1368 || !entry.application.startsWith('ssh:')) return false
  const bytes = Buffer.from(entry.handle,'base64')
  return bytes.length <= 1024 && bytes.toString('base64') === entry.handle && createHash('sha256').update(bytes).digest('hex') === entry.id
}

export function remoteCredential(publicKey:string,username:string,remote:RemoteLogin):StoredResidentCredential {
  const {application}=publicKeyPreview(publicKey)
  if(!['mac','smartcard'].includes(remote)||typeof username!=='string'||!username||username.length>256||/[\p{C}\p{Z}]/u.test(username))
    throw new Error('请输入有效的 SSH 登录账号')
  const id=createHash('sha256').update(JSON.stringify(['rdp-login',remote,publicKey,username])).digest('hex')
  const name=(remote==='mac'?'Mac 授权':'智能卡触摸')+' · '+username+' · '+application
  return {id,name,application,username,publicKey,remote}
}

export const fidoDocument = 'fido-credentials-v1.json'

export function parseFidoCredentials(text: string): StoredResidentCredential[] {
  const data = JSON.parse(text)
  if (data?.version !== 1 || !Array.isArray(data.entries) || Object.keys(data).length !== 2)
    throw new Error('FIDO2 凭据记录无效')
  const ids = new Set<string>()
  for (const entry of data.entries) {
    if (!entry || Object.keys(entry).some(key => !['id','application','name','username','publicKey','handle','requiresPin','deviceSerial','remote'].includes(key)) || typeof entry.id !== 'string' ||
        !/^[a-f0-9]{64}$/.test(entry.id) || ids.has(entry.id) ||
        typeof entry.application !== 'string' || !entry.application ||
        (entry.publicKey !== undefined && (typeof entry.publicKey !== 'string' || entry.publicKey.length > 16384 ||
          !/^(?:sk-(?:ecdsa-sha2-nistp256|ssh-ed25519)@openssh\.com [A-Za-z0-9+/]+=*|-----BEGIN PUBLIC KEY-----\n[A-Za-z0-9+/=\n]+\n-----END PUBLIC KEY-----)$/.test(entry.publicKey))) ||
        (entry.requiresPin !== undefined && typeof entry.requiresPin !== 'boolean') || !validHandle(entry) || !validSerial(entry.deviceSerial) ||
        typeof entry.name !== 'string' || typeof entry.username !== 'string')
      throw new Error('FIDO2 凭据记录无效')
    if(entry.remote!==undefined){
      const expected=remoteCredential(entry.publicKey,entry.username,entry.remote)
      if(entry.handle!==undefined||entry.deviceSerial!==undefined||entry.requiresPin!==undefined||
         expected.id!==entry.id||expected.application!==entry.application||expected.name!==entry.name)
        throw new Error('远程登录公钥记录无效')
    }
    ids.add(entry.id)
  }
  return data.entries
}

export function listFidoCredentials(store: DocumentStore): StoredResidentCredential[] {
  const document = store.read(fidoDocument)
  return document === undefined ? [] : parseFidoCredentials(document)
}

export function rememberFidoCredentials(store: DocumentStore, entries: StoredResidentCredential[]) {
  const saved = listFidoCredentials(store)
  const merged = new Map(saved.map(entry => [entry.id, entry]))
  let changed = false
  for (const entry of entries) {
    const {id, application, name, username, publicKey} = entry
    if (!validHandle(entry) || !validSerial(entry.deviceSerial)) throw new Error('FIDO2 凭据引用无效')
    const previous = merged.get(id)
    if(entry.remote){
      const key=remoteCredential(entry.publicKey!,username,entry.remote)
      if(key.id!==id || previous && previous.remote!==key.remote)throw new Error('远程登录公钥记录无效')
      merged.set(id,key)
      changed=true
      continue
    }
    if(previous?.remote)throw new Error('凭据来源冲突')
    const key = publicKey ?? previous?.publicKey
    const handle = entry.handle ?? previous?.handle
    const requiresPin = entry.requiresPin ?? previous?.requiresPin
    const deviceSerial = entry.deviceSerial ?? previous?.deviceSerial
    if (previous && previous.deviceSerial === deviceSerial && previous.handle === handle && previous.requiresPin === requiresPin && previous.publicKey === key && previous.application === application && previous.name === name && previous.username === username) continue
    merged.set(id, {id, application, name, username, publicKey:key, handle, requiresPin, deviceSerial})
    changed = true
  }
  if (changed) store.write(fidoDocument, JSON.stringify({version: 1, entries: [...merged.values()]}))
}

export function withoutLocalFidoCredential(store: DocumentStore, expected: ResidentCredential) {
  const entries = listFidoCredentials(store)
  const current = entries.find(entry => entry.id === expected.id)
  if (!current) return undefined
  if (current.application !== expected.application || current.username !== expected.username ||
      current.name !== expected.name || current.publicKey !== expected.publicKey)
    throw new Error('凭据已更改，请重新确认移除')
  return JSON.stringify({version: 1, entries: entries.filter(entry => entry.id !== expected.id)})
}
