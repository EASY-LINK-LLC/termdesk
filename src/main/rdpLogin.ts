import { createHash } from 'node:crypto'
import ssh2 from 'ssh2'
import { publicKeyPreview } from './rdpPublicKeys'
import { sudoChallenge, sudoNamespace, sudoSigningData } from './sudoAgent'

export type HostProof = {session:string;hostKey:string;algorithm:string;signature:string}
export type HostKeyProof = Omit<HostProof,'session'>
export type ElevationProofs = [HostKeyProof, HostKeyProof]
export type LoginRequest = HostProof & {route:'mac'|'smartcard';address:string;port:number;username:string;mode:'terminal'|'sftp';publicKey:string}
export const invalidLogin = '无法验证 SSH 登录请求或服务器身份，已拒绝签名'
// Only fixed diagnostics may cross the SSH agent error boundary.
export const loginChannelErrors = new Map([
  ['rdp-login-unavailable','当前 RDP 签名通道不可用，请重新连接远程桌面'],
  ['rdp-login-open','Windows 无法打开 RDP 签名通道，请重新连接远程桌面'],
  ['rdp-login-write','Windows 未能通过 RDP 发送登录请求，请重新连接远程桌面'],
  ['rdp-login-read','Windows 等待客户端签名时读取通道失败，请重新连接远程桌面'],
  ['rdp-login-invalid','收到的 RDP 签名响应无效或与本次登录不匹配，请重新登录'],
  ['rdp-login-timeout','等待客户端授权或签名超时，请在 90 秒内完成授权和触摸'],
  ['rdp-login-cancelled','客户端已取消或未完成本次登录授权，请在客户端确认后重试'],
  ['rdp-login-ended','本次 SSH 登录已结束，请重新登录'],
])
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
  if(trusted && known[endpoint]!==fingerprint)throw new Error('SSH 服务器指纹与客户端信任记录不一致，已拒绝签名')
  const [kind,blob]=key.publicKey.split(' ')
  const data=Buffer.concat([field(session),Buffer.from([50]),field(username),field('ssh-connection'),
    field('publickey'),Buffer.from([1]),field(kind),field(Buffer.from(blob,'base64'))])
  return {key,endpoint,fingerprint,trusted,data,challenge:createHash('sha256').update(data).digest('base64')}
}

export type LoginKey=Pick<LoginRequest,'route'|'publicKey'>
export type LoginGroup=LoginRequest & {alternates?:LoginKey[]}
// Only new Windows clients understand the explicit touch-only response.
export function loginPayload(login:LoginGroup) {
  const packet=login.route==='mac'||login.alternates?.some(key=>key.route==='mac')?{purpose:'login',login}:login
  return Buffer.from(JSON.stringify(packet)).toString('base64')
}
export function pinRetryPayload(session:string) {
  return Buffer.from(JSON.stringify({purpose:'login-pin',session})).toString('base64')
}
export function verifyLoginGroup(group:LoginGroup,known:Record<string,string>) {
  valid(group && typeof group==='object' && !Array.isArray(group))
  const {alternates,...first}=group
  if(alternates===undefined)return [{request:first,...verifyLogin(first,known)}]
  valid(Array.isArray(alternates)&&alternates.length>0&&alternates.length<128)
  const seen=new Set([first.publicKey])
  const requests=[first,...alternates.map(item=>{
    valid(item && Object.keys(item).sort().join(',')==='publicKey,route' && !seen.has(item.publicKey))
    seen.add(item.publicKey)
    return {...first,route:item.route,publicKey:item.publicKey}
  })]
  return requests.map(request=>({request,...verifyLogin(request,known)}))
}

function parseAuthorization(payload:string):unknown {
  try {
    return JSON.parse(bytes(payload,16384).toString('utf8'))
  } catch { throw new Error(invalidLogin) }
}

// The terminal login fixes the session, account and primary host key. A different
// enrollment key requires two OpenSSH proofs, rechecked independently on the Mac.
function elevationHost(login:LoginRequest,proofs?:ElevationProofs) {
  if(proofs===undefined)return Buffer.from(login.hostKey,'base64')
  valid(Array.isArray(proofs) && proofs.length===2 && proofs[0]?.hostKey===login.hostKey &&
    proofs[1]?.hostKey!==login.hostKey)
  const session=bytes(login.session,88)
  const verified=proofs.map(proof=>{
    valid(proof && Object.keys(proof).sort().join(',')==='algorithm,hostKey,signature')
    const {algorithm}=proof
    valid(typeof algorithm==='string' && /^(ssh-ed25519|ecdsa-sha2-nistp(256|384|521)|rsa-sha2-(256|512))$/.test(algorithm))
    const key=bytes(proof.hostKey,4096)
    const parsed=ssh2.utils.parseKey(key)
    const rsa=algorithm.startsWith('rsa-')
    valid(!(parsed instanceof Error) && !Array.isArray(parsed) && parsed.type===(rsa?'ssh-rsa':algorithm) && parsed.getPublicSSH().equals(key))
    const data=Buffer.concat([field('hostkeys-prove-00@openssh.com'),field(session),field(key)])
    valid(parsed.verify(data,bytes(proof.signature,2048),rsa?(algorithm==='rsa-sha2-256'?'sha256':'sha512'):undefined)===true)
    return key
  })
  return verified[1]
}

export function elevationPayload(login:LoginRequest,data:Buffer,proofs?:ElevationProofs) {
  const namespace=sudoNamespace(elevationHost(login,proofs),login.username)
  if(login.route!=='mac' || login.mode!=='terminal' || !sudoChallenge(data,namespace))
    throw new Error('提权请求与当前 SSH 登录不匹配')
  return Buffer.from(JSON.stringify({
    purpose:'sudo',session:login.session,digest:data.subarray(-64).toString('base64'),proofs
  })).toString('base64')
}

type ApprovedTerminal={request:LoginRequest;used:Set<string>}
export class RdpElevation {
  // The scope object belongs to one live RDP connection in the Mac main process.
  private readonly sessions=new WeakMap<object,Map<string,ApprovedTerminal>>()
  remember(scope:object,request:LoginRequest) {
    if(request.route!=='mac'||request.mode!=='terminal')return
    let terminals=this.sessions.get(scope)
    if(!terminals){terminals=new Map();this.sessions.set(scope,terminals)}
    if(terminals.has(request.session))return
    if(terminals.size>=128)terminals.delete(terminals.keys().next().value!)
    terminals.set(request.session,{request:{...request},used:new Set()})
  }
  // Each challenge is consumed even when the user rejects the prompt.
  resolve(scope:object,payload:string,known:Record<string,string>) {
    const packet=parseAuthorization(payload)
    valid(packet && typeof packet==='object')
    if(!('purpose' in packet))return {elevation:false as const,touchFirst:false,group:verifyLoginGroup(packet as LoginGroup,known)}
    if(packet.purpose==='login'){
      valid(Object.keys(packet).length===2 && 'login' in packet)
      return {elevation:false as const,touchFirst:true,group:verifyLoginGroup(packet.login as LoginGroup,known)}
    }
    valid(packet.purpose==='sudo' && ['digest,purpose,session','digest,proofs,purpose,session'].includes(Object.keys(packet).sort().join(',')))
    const {session,digest,proofs}=packet as {session:string;digest:string;purpose:'sudo';proofs?:ElevationProofs}
    const terminal=this.sessions.get(scope)?.get(session)
    if(!terminal)throw new Error('找不到本次远程桌面中已授权的 SSH 终端，请重新登录')
    const {request,used}=terminal
    const verified=verifyLogin(request,known)
    const host=elevationHost(request,proofs)
    const enrollmentFingerprint=proofs?'SHA256:'+createHash('sha256').update(host).digest('base64').replace(/=+$/,''):undefined
    const namespace=sudoNamespace(host,request.username)
    const data=sudoSigningData(namespace,bytes(digest,88))
    if(used.has(digest))throw new Error('本次提权请求已处理，请重新发起')
    if(used.size>=512)throw new Error('本次 SSH 会话授权次数已达上限，请重新登录')
    used.add(digest)
    return {elevation:true as const,touchFirst:false,group:[{...verified,request,data,enrollmentFingerprint,challenge:createHash('sha256').update(data).digest('base64')}]}
  }
}
