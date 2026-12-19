import { createHash } from 'node:crypto'
import ssh2 from 'ssh2'
import { publicKeyPreview } from './rdpPublicKeys'

export type HostProof = {session:string;hostKey:string;algorithm:string;signature:string}
export type LoginRequest = HostProof & {route:'mac'|'smartcard';address:string;port:number;username:string;mode:'terminal'|'sftp';publicKey:string}
export const invalidLogin = '无法验证 SSH 登录请求或服务器身份，已拒绝签名'
function valid(condition: unknown): asserts condition {
  if (!condition) throw new Error(invalidLogin)
}
function bytes(value:string, max:number) {
  valid(typeof value==='string' && value.length>0 && value.length<=max)
  const data=Buffer.from(value,'base64')
  valid(data.toString('base64')===value)
  return data
}
function field(value:string|Buffer) {
  const data=Buffer.from(value)
  const size=Buffer.alloc(4)
  size.writeUInt32BE(data.length)
  return Buffer.concat([size,data])
}

// Rebuild RFC 4252 section 7 locally. Neither the challenge nor free-form
// bytes to sign are accepted from a remote desktop.
export function verifyLogin(request:LoginRequest, known:Record<string,string>) {
  valid(request && Object.keys(request).sort().join(',')==='address,algorithm,hostKey,mode,port,publicKey,route,session,signature,username')
  valid(request.route==='mac'||request.route==='smartcard')
  const {address,port,username,mode,algorithm}=request
  valid(typeof address==='string' && /^[a-zA-Z0-9_.:-]{1,253}$/.test(address) &&
    Number.isInteger(port) && port>0 && port<=65535 && (mode==='terminal'||mode==='sftp'))
  valid(typeof username==='string' && username.length>0 && username.length<=256 &&
    !/[\p{C}\p{Z}]/u.test(username))
  const key=publicKeyPreview(request.publicKey)
  const session=bytes(request.session,88)
  valid([32,48,64].includes(session.length))
  const host=bytes(request.hostKey,4096), signature=bytes(request.signature,2048)
  valid(typeof algorithm==='string' && /^(ssh-ed25519|ecdsa-sha2-nistp(256|384|521)|rsa-sha2-(256|512))$/.test(algorithm))
  const rsa=algorithm.startsWith('rsa-')
  const type=rsa?'ssh-rsa':algorithm
  const parsed=ssh2.utils.parseKey(type+' '+request.hostKey)
  valid(!(parsed instanceof Error) && !Array.isArray(parsed) && parsed.type===type && parsed.getPublicSSH().equals(host))
  valid(parsed.verify(session,signature,rsa?(algorithm==='rsa-sha2-256'?'sha256':'sha512'):undefined)===true)
  const fingerprint='SHA256:'+createHash('sha256').update(host).digest('base64').replace(/=+$/,'')
  const endpoint='['+address.toLowerCase()+']:'+port
  valid(known && typeof known==='object' && !Array.isArray(known))
  const trusted=Object.hasOwn(known,endpoint)
  if(trusted && known[endpoint]!==fingerprint)throw new Error('SSH 服务器指纹与 Mac 信任记录不一致，已拒绝签名')
  const [kind,blob]=key.publicKey.split(' ')
  const data=Buffer.concat([field(session),Buffer.from([50]),field(username),field('ssh-connection'),
    field('publickey'),Buffer.from([1]),field(kind),field(Buffer.from(blob,'base64'))])
  return {key,endpoint,fingerprint,trusted,data,challenge:createHash('sha256').update(data).digest('base64')}
}

export function parseLogin(payload:string) {
  try {
    const request:LoginRequest=JSON.parse(bytes(payload,16384).toString('utf8'))
    return request
  } catch { throw new Error(invalidLogin) }
}
