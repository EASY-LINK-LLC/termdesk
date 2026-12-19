import { createHash } from 'node:crypto'
import type { PublicKeyPreview, ResidentCredential } from '../shared/fido'

// Only the OpenSSH public wire format may cross the channel. Reconstruct the
// preview on each side. Never serialize a credential object or an account label.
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

export function outgoingPublicKeys(entries:ResidentCredential[]) {
  const keys = entries.filter(entry=>entry.application.startsWith('ssh:') && entry.publicKey?.startsWith('sk-'))
    .map(entry=>publicKeyPreview(entry.publicKey))
  if (!keys.length) throw new Error('这把 YubiKey 上没有可发送的 SSH 公钥')
  if (keys.length>128 || JSON.stringify(keys.map(key=>key.publicKey)).length>29960) throw new Error('公钥列表超过远程桌面通道限制')
  return keys
}
