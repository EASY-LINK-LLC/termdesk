import type { ToolFields } from '../../../shared/toolbox'

const encoder = new TextEncoder()
const utf8 = (bytes: Uint8Array) => new TextDecoder('utf-8', { fatal: true }).decode(bytes)
function base64(bytes: Uint8Array) {
  let result = ''
  for (let i = 0; i < bytes.length; i += 8192) result += String.fromCharCode(...bytes.subarray(i, i + 8192))
  return btoa(result)
}
function decode(input: string) {
  return Uint8Array.from(atob(input.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0))
}
export function integer(text: string, min: number, max: number) {
  if (!/^\d+$/.test(text) || +text < min || +text > max) throw Error('请输入 ' + min + ' 到 ' + max + ' 的整数')
  return +text
}
function password(f: ToolFields) {
  const pool = [...new Set(f.chars)]
  if (pool.length < 2 || pool.length > 1024) throw Error('请提供 2–1024 个不同字符')
  const length = integer(f.length, 8, 256)
  const limit = 65536 - (65536 % pool.length)
  const result: string[] = []
  while (result.length < length) {
    for (const value of crypto.getRandomValues(new Uint16Array(length))) {
      if (value < limit) result.push(pool[value % pool.length])
      if (result.length === length) break
    }
  }
  return result.join('')
}
async function aes(f: ToolFields) {
  if (!f.secret || !f.input) throw Error('请输入口令和内容')
  const encrypt = f.mode === '加密'
  const prefix = 'TD1.'
  if (!encrypt && !f.input.trim().startsWith(prefix)) throw Error('请输入 TD1. 开头的完整密文')
  const data = encrypt ? encoder.encode(f.input) : decode(f.input.trim().slice(prefix.length))
  if (!encrypt && data.length < 44) throw Error('密文不完整')
  const salt = encrypt ? crypto.getRandomValues(new Uint8Array(16)) : data.slice(0, 16)
  const iv = encrypt ? crypto.getRandomValues(new Uint8Array(12)) : data.slice(16, 28)
  const material = await crypto.subtle.importKey('raw', encoder.encode(f.secret), 'PBKDF2', false, ['deriveKey'])
  const key = await crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: 600000, hash: 'SHA-256' },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  )
  const algorithm = { name: 'AES-GCM', iv }
  if (!encrypt) {
    try {
      return utf8(new Uint8Array(await crypto.subtle.decrypt(algorithm, key, data.subarray(28))))
    } catch {
      throw Error('口令错误或密文已损坏')
    }
  }
  const bytes = new Uint8Array(await crypto.subtle.encrypt(algorithm, key, data))
  const packed = new Uint8Array(bytes.length + 28)
  packed.set(salt)
  packed.set(iv, 16)
  packed.set(bytes, 28)
  return prefix + base64(packed)
}
async function generateKey(bits: string) {
  if (!['2048', '3072', '4096'].includes(bits)) throw Error('不支持的密钥长度')
  const keys = await crypto.subtle.generateKey(
    { name: 'RSA-OAEP', modulusLength: +bits, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['encrypt', 'decrypt'],
  )
  async function pem(key: CryptoKey, format: 'spki' | 'pkcs8', type: string) {
    const bytes = await crypto.subtle.exportKey(format, key)
    return (
      '-----BEGIN ' +
      type +
      ' KEY-----\n' +
      base64(new Uint8Array(bytes))
        .match(/.{1,64}/g)!
        .join('\n') +
      '\n-----END ' +
      type +
      ' KEY-----'
    )
  }
  return (await pem(keys.publicKey, 'spki', 'PUBLIC')) + '\n\n' + (await pem(keys.privateKey, 'pkcs8', 'PRIVATE'))
}
export async function securityTool(id: string, f: ToolFields, file?: File) {
  switch (id) {
    case 'base64':
      return f.mode === '编码' ? base64(encoder.encode(f.input)) : utf8(decode(f.input))
    case 'password':
      return password(f)
    case 'uuid':
      return Array.from({ length: integer(f.count, 1, 100) }, () => crypto.randomUUID()).join('\n')
    case 'jwt': {
      const parts = f.input.trim().split('.')
      if (parts.length !== 3) throw Error('JWT 应由三段组成')
      const [header, payload] = parts.slice(0, 2).map((part) => JSON.parse(utf8(decode(part))))
      return JSON.stringify({ header, payload }, null, 2)
    }
    case 'aes':
      return aes(f)
    case 'rsa':
      return generateKey(f.bits)
    case 'checksum':
    case 'hash': {
      if (id === 'checksum' && !file) throw Error('请先选择文件')
      if (file && file.size > 128 * 1024 * 1024) throw Error('文件不能超过 128 MiB')
      const buf = file ? await file.arrayBuffer() : encoder.encode(f.input)
      const hash = Array.from(new Uint8Array(await crypto.subtle.digest(f.algorithm, buf)), (x) =>
        x.toString(16).padStart(2, '0'),
      ).join('')
      const expected = f.expected?.trim().toLowerCase()
      if (!expected) return hash
      if (!/^[a-f0-9]+$/.test(expected) || expected.length !== hash.length)
        throw Error('请检查预期摘要的长度和格式')
      return (hash === expected ? '一致' : '不一致') + '\n' + hash
    }
    default:
      throw Error('未知工具')
  }
}
