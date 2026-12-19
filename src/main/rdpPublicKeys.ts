import { createHash } from 'node:crypto'
import type { KeyIdentity, PublicKeyPreview, ResidentCredential } from '../shared/fido'

// Derive the RP and fingerprint from the OpenSSH public key on both ends.
export function publicKeyPreview(value:unknown):PublicKeyPreview {
  const invalid = new Error('远程桌面返回的 SSH 公钥格式无效')
  if (typeof value !== 'string' || value.length > 1024) throw invalid
  const match = /^(sk-(?:ecdsa-sha2-nistp256|ssh-ed25519)@openssh\.com) ([A-Za-z0-9+/]+={0,2})$/.exec(value)
  if (!match || match[0] !== value) throw invalid
  const blob = Buffer.from(match[2],'base64')
  if (blob.toString('base64') !== match[2]) throw invalid
  let offset = 0
  function field() {
    if (offset + 4 > blob.length) throw invalid
    const size = blob.readUInt32BE(offset)
    offset += 4
    if (!size || offset + size > blob.length) throw invalid
    const result = blob.subarray(offset,offset+size)
    offset += size
    return result
  }
  if (!field().equals(Buffer.from(match[1]))) throw invalid
  if (match[1].startsWith('sk-ecdsa')) {
    if (!field().equals(Buffer.from('nistp256'))) throw invalid
    const point = field()
    if (point.length !== 65 || point[0] !== 4) throw invalid
  } else if (field().length !== 32) throw invalid
  const app = field()
  const application = app.toString('utf8')
  if (offset !== blob.length || app.length > 256 || !application.startsWith('ssh:') ||
      !Buffer.from(application).equals(app) || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(application)) throw invalid
  const fingerprint = 'SHA256:' + createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')
  return {publicKey:value, application, fingerprint}
}

export function keyIdentity(value:KeyIdentity):KeyIdentity {
  const {name,username,credentialIdHash}=value
  if(typeof credentialIdHash!=='string'||!/^[a-f0-9]{64}$/.test(credentialIdHash)||
    [name,username].some(s=>typeof s!=='string'||Buffer.byteLength(s)>256||/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(s)))
    throw new Error('SSH 凭据名称、用户名或摘要无效')
  return {name,username,credentialIdHash}
}

export function receivedPublicKey(value:unknown):PublicKeyPreview {
  if(typeof value==='string')return publicKeyPreview(value)
  if(!value||typeof value!=='object'||Object.keys(value).some(k=>!['publicKey','name','username','credentialIdHash'].includes(k)))
    throw new Error('远程桌面返回的 SSH 凭据信息无效')
  const entry=value as KeyIdentity & {publicKey:string}
  return {...publicKeyPreview(entry.publicKey),...keyIdentity(entry)}
}

// Project only approved fields. Handles, serials and PIN data stay on the client.
export function outgoingPublicKeys(entries:ResidentCredential[],includeIdentity=false) {
  const keys = entries.filter(entry=>entry.application.startsWith('ssh:') && entry.publicKey?.startsWith('sk-'))
    .map(entry=>{
      const key=publicKeyPreview(entry.publicKey)
      if(!includeIdentity)return key
      if(key.application!==entry.application)throw new Error('SSH 公钥与应用标识不匹配')
      return {...key,...keyIdentity({name:entry.name,username:entry.username,credentialIdHash:entry.id})}
    })
  if (!keys.length) throw new Error('这把 YubiKey 上没有可发送的 SSH 公钥')
  if (keys.length>128) throw new Error('公钥列表超过远程桌面通道限制')
  return keys
}

export function publicKeyPacket(keys:PublicKeyPreview[]) {
  const fields=keys.map(({publicKey,name,username,credentialIdHash})=>credentialIdHash?
    {publicKey,name,username,credentialIdHash}:publicKey)
  // TDPUB carries printable ASCII. Escape UTF-16 code units, including surrogate pairs.
  const packet=JSON.stringify(fields).replace(/[^ -~]/g,c=>'\\u'+c.charCodeAt(0).toString(16).padStart(4,'0'))
  if(packet.length>29960)throw new Error('公钥列表超过远程桌面通道限制')
  return packet
}
