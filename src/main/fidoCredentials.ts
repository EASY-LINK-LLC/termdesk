import { createHash } from 'node:crypto'
import { keyIdentity, publicKeyPreview } from './rdpPublicKeys'
import { publicKeyName, type KeyIdentity, type PublicKeyPreview, type RemoteReadResult, type ResidentCredential } from '../shared/fido'
import type { DocumentStore } from './workspaceDatabase'

type LegacyRoute = 'mac'|'smartcard'
export interface StoredResidentCredential extends ResidentCredential {
  remote?:LegacyRoute
  deviceSerial?: number
  handle?: string
  requiresPin?: boolean
}

export function fidoDisplayName(entry:StoredResidentCredential){
  return entry.remote && !entry.credentialIdHash ? publicKeyName(entry.application) : entry.name
}

// Legacy records include their former route in the ID. It never selects
// a transport. Keep the account and duplicate checks for old bindings.
export function validateLoginGroup(entries:StoredResidentCredential[],username:string) {
  if(entries.some(entry=>entry.remote && entry.username!==username))throw new Error('登录公钥与主机登录账号不匹配')
  if(entries.some(entry=>entry.remote) && new Set(entries.map(entry=>entry.publicKey)).size!==entries.length)
    throw new Error('备用钥匙不能重复使用同一把公钥')
}

export function accountLoginHardware(available:StoredResidentCredential[],ids:string[],username:string) {
  const byId=new Map(available.map(entry=>['fido:'+entry.id,entry]))
  const entries=ids.map(id=>{
    const entry=byId.get(id)
    if(!entry?.publicKey || !entry.application.startsWith('ssh:'))throw new Error('所选 SSH 登录钥匙已变更，请重新选择')
    return entry
  })
  validateLoginGroup(entries,username)
  return entries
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

function validLoginAccount(username:unknown):username is string {
  return typeof username==='string' && username.length>0 && username.length<=256 && !/[\p{C}\p{Z}]/u.test(username)
}

export function remoteCredential(publicKey:string,username:string,remote:LegacyRoute,identity?:KeyIdentity):StoredResidentCredential {
  const {application}=publicKeyPreview(publicKey)
  if(!['mac','smartcard'].includes(remote)||!validLoginAccount(username))
    throw new Error('钥匙中的用户名不能用作 SSH 登录账号')
  const id=createHash('sha256').update(JSON.stringify(['rdp-login',remote,publicKey,username])).digest('hex')
  if(identity){
    const info=keyIdentity(identity)
    if(info.username!==username)throw new Error('SSH 用户名与钥匙不一致')
    return {id,application,publicKey,remote,...info}
  }
  // Reconstruct pre-metadata records exactly so their stored names still validate.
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
    if (!entry || Object.keys(entry).some(key => !['id','application','name','username','publicKey','handle','requiresPin','deviceSerial','remote','credentialIdHash'].includes(key)) || typeof entry.id !== 'string' ||
        !/^[a-f0-9]{64}$/.test(entry.id) || ids.has(entry.id) ||
        typeof entry.application !== 'string' || !entry.application ||
        (entry.publicKey !== undefined && (typeof entry.publicKey !== 'string' || entry.publicKey.length > 16384 ||
          !/^(?:sk-(?:ecdsa-sha2-nistp256|ssh-ed25519)@openssh\.com [A-Za-z0-9+/]+=*|-----BEGIN PUBLIC KEY-----\n[A-Za-z0-9+/=\n]+\n-----END PUBLIC KEY-----)$/.test(entry.publicKey))) ||
        (entry.requiresPin !== undefined && typeof entry.requiresPin !== 'boolean') || !validHandle(entry) || !validSerial(entry.deviceSerial) ||
        typeof entry.name !== 'string' || typeof entry.username !== 'string')
      throw new Error('FIDO2 凭据记录无效')
    if(entry.credentialIdHash!==undefined && !entry.remote)throw new Error('FIDO2 凭据记录无效')
    if(entry.remote!==undefined){
      const expected=remoteCredential(entry.publicKey,entry.username,entry.remote,entry.credentialIdHash!==undefined?entry:undefined)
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
    if(previous?.publicKey && publicKey && previous.publicKey!==publicKey)
      throw new Error('凭据 ID 与已有公钥不一致，未保存本次读取结果')
    if(entry.remote){
      const key=remoteCredential(entry.publicKey!,username,entry.remote,entry.credentialIdHash!==undefined?{name,username,credentialIdHash:entry.credentialIdHash}:undefined)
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

// A repeated client read must preserve the user's existing host bindings.
export function rememberRemoteKeys(store:DocumentStore,keys:PublicKeyPreview[]):RemoteReadResult {
  const saved=listFidoCredentials(store)
  const updates:StoredResidentCredential[]=[]
  const digests=new Set<string>()
  const result:RemoteReadResult={savedIds:[],previews:[]}
  for(const key of new Map(keys.map(k=>[k.publicKey,k])).values()){
    const {publicKey,username,name='',credentialIdHash}=key
    if(!credentialIdHash||!validLoginAccount(username)){
      result.previews.push(key)
      continue
    }
    const identity=keyIdentity({name,username,credentialIdHash})
    const {application}=publicKeyPreview(publicKey)
    if(digests.has(credentialIdHash) || saved.some(e=>!e.remote && e.publicKey===publicKey && e.id!==credentialIdHash))
      throw new Error('钥匙的凭据 ID 摘要与已有记录不一致，未保存本次读取结果')
    digests.add(credentialIdHash)
    const local=saved.find(e=>!e.remote && e.id===credentialIdHash)
    if(local && (local.application!==application || local.username!==username || local.publicKey!==publicKey))
      throw new Error('钥匙的凭据 ID 摘要与已有记录不一致，未保存本次读取结果')
    const routes=saved.filter(e=>e.remote && e.publicKey===publicKey && e.username===username)
    if(!routes.length){
      // Use the same stable ID as a reader scan. A preview never supplies
      // or replaces a local handle, serial or PIN policy.
      updates.push({id:credentialIdHash,application,publicKey,name,username})
      result.savedIds.push(credentialIdHash)
      continue
    }
    for(const entry of routes){
      if(entry.credentialIdHash && entry.credentialIdHash!==credentialIdHash)
        throw new Error('钥匙的凭据 ID 摘要与已有记录不一致，未保存本次读取结果')
      if(entry.name!==name || !entry.credentialIdHash)
        updates.push(remoteCredential(publicKey,username,entry.remote!,identity))
    }
    result.savedIds.push(routes[0].id)
  }
  if(updates.length)rememberFidoCredentials(store,updates)
  return result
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
