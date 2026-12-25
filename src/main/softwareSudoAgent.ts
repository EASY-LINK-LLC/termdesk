import { randomUUID, sign } from 'node:crypto'
import ssh2, { type GetStreamCallback, type IdentityCallback, type ParsedKey, type SignCallback, type SigningRequestOptions } from 'ssh2'
import { sudoChallenge } from './sudoAgent'
import type { WorkspaceDatabase } from './workspaceDatabase'
import { WorkspacePasswordError } from '../shared/security'

const { AgentProtocol, BaseAgent, utils } = ssh2

export type ElevationKeys = Pick<WorkspaceDatabase,'storeElevationKey'|'clearElevationKey'|'withElevationKey'|'assertUnlocked'>

function mpint(integer:Buffer) {
  let start=0
  while (start<integer.length && integer[start]===0) start++
  const bytes=integer.subarray(start)
  const padding=bytes[0]&128 ? 1 : 0
  const result=Buffer.alloc(4+padding+bytes.length)
  result.writeUInt32BE(padding+bytes.length)
  bytes.copy(result,4+padding)
  return result
}

function signChallenge(pem:Buffer,type:string,data:Buffer,hash?:string) {
  if (type==='ssh-ed25519') return sign(null,data,pem)
  if (type==='ssh-rsa' && (hash==='sha256'||hash==='sha512')) return sign(hash,data,pem)
  const digest:Record<string,string>={'ecdsa-sha2-nistp256':'sha256','ecdsa-sha2-nistp384':'sha384','ecdsa-sha2-nistp521':'sha512'}
  if (!digest[type]) throw new Error('不支持此提权签名算法')
  const pair=sign(digest[type],data,{key:pem,dsaEncoding:'ieee-p1363'})
  return Buffer.concat([mpint(pair.subarray(0,pair.length/2)),mpint(pair.subarray(pair.length/2))])
}

export class SoftwareSudoAgent extends BaseAgent {
  private paused=false
  private closed=false
  private pending?: {id:string; confirm:(password:string)=>Promise<void | {passwordError:string}>; finish:()=>void}
  private constructor(private session:string,private publicKey:ParsedKey,private keys:ElevationKeys,
    private namespace:()=>string|string[]|undefined,private notify:(requestId:string|null)=>void) { super() }

  static prepare(session:string,privateKey:Buffer,passphrase:string|undefined,keys:ElevationKeys,
    namespace:()=>string|string[]|undefined,notify:(requestId:string|null)=>void) {
    const parsed=utils.parseKey(privateKey,passphrase)
    if (parsed instanceof Error || Array.isArray(parsed) || !parsed.isPrivateKey()) throw new Error('私钥格式或口令无效')
    const publicKey=SoftwareSudoAgent.store(session,parsed,keys)
    if(publicKey)return new SoftwareSudoAgent(session,publicKey,keys,namespace,notify)
  }

  private static store(session:string,parsed:ParsedKey,keys:ElevationKeys) {
    if (!/^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(256|384|521))$/.test(parsed.type)) return
    const publicKey=utils.parseKey(parsed.getPublicSSH())
    if (publicKey instanceof Error || Array.isArray(publicKey)) throw new Error('无法读取登录公钥')
    const pem=Buffer.from(parsed.getPrivatePEM())
    try { keys.storeElevationKey(session,pem) } finally { pem.fill(0) }
    return publicKey
  }

  // Login is performed by ssh2's publickey method. Only a forwarded SSHSIG can request a signature.
  getIdentities(callback:IdentityCallback) { callback(null,[]) }
  sign(_key:unknown,_data:Buffer,options:SigningRequestOptions|SignCallback,cb?:SignCallback) {
    const callback=typeof options==='function'?options:cb
    callback?.(new Error('仅允许此会话的提权签名'))
  }
  pause() {
    if(this.pending) throw new Error('请先完成当前提权验证')
    this.paused=true
  }
  resume(){this.paused=false}
  cancel(){this.pending?.finish()}
  close(){this.closed=true;this.cancel();this.keys.clearElevationKey(this.session)}
  answer(id:string,password:string|null) {
    if (!this.pending || this.pending.id!==id) throw new Error('本次提权请求已结束')
    if(password===null){this.cancel();return}
    return this.pending.confirm(password)
  }
  getStream(cb:GetStreamCallback) {
    const stream=new AgentProtocol(false)
    stream.on('error',()=>{})
    stream.on('identities',req=>stream.getIdentitiesReply(req,this.closed?[]:[this.publicKey]))
    stream.on('sign',(req,key,data,flags)=>{
      const ns=this.namespace()
      if(this.closed || this.paused || this.pending || !ns || !key.getPublicSSH().equals(this.publicKey.getPublicSSH())
        || !sudoChallenge(data,ns) || key.type==='ssh-rsa' && !flags.hash) {stream.failureReply(req);return}
      try {this.keys.assertUnlocked()} catch {stream.failureReply(req);return}
      const challenge=Buffer.from(data), id=randomUUID()
      const operation=new AbortController()
      let busy=false
      const cancel=()=>{operation.abort();finish()}
      const finish=(signature?:Buffer)=>{
        if(this.pending?.id!==id)return
        this.pending=undefined
        clearTimeout(timer)
        stream.off('close',cancel)
        stream.off('finish',cancel)
        this.notify(null)
        if(!stream.destroyed){if(signature)stream.signReply(req,signature);else stream.failureReply(req)}
      }
      const timer=setTimeout(cancel,90000)
      this.pending={id,finish:cancel,confirm:async password=>{
        if(busy)throw new Error('正在验证此次提权请求')
        busy=true
        try {
          await this.keys.withElevationKey(this.session,password,pem=>{
            const current=this.namespace()
            if(this.pending?.id!==id || !current || !sudoChallenge(challenge,current))throw new Error('本次提权请求已结束')
            finish(signChallenge(pem,key.type,challenge,flags.hash))
          },operation.signal)
        } catch (error) {
          if(error instanceof WorkspacePasswordError && this.pending?.id===id && !operation.signal.aborted)
            return {passwordError:error.message}
          cancel()
          throw error
        } finally {busy=false}
      }}
      stream.once('close',cancel)
      stream.once('finish',cancel)
      this.notify(id)
    })
    cb(null,stream)
  }
}
