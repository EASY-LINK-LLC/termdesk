import type { ForwardingAgent } from './forwardingAgent'
import { createHash } from 'node:crypto'
import ssh2, { type GetStreamCallback } from 'ssh2'
import type { ElevationStage } from '../shared/ssh'
import { FidoAgent, type HardwareIdentity } from './fidoAgent'

const { AgentProtocol, utils } = ssh2

export function sudoNamespace(hostKey: Buffer, username: string) {
  return 'termdesk-sudo-' + createHash('sha256').update(hostKey).update('\0').update(username).digest('hex')
}

function field(value: string) {
  const bytes = Buffer.from(value), length = Buffer.alloc(4)
  length.writeUInt32BE(bytes.length)
  return Buffer.concat([length, bytes])
}

function sudoPrefix(namespace:string) {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(64)
  return Buffer.concat([Buffer.from('SSHSIG'), field(namespace), field(''), field('sha512'), length])
}

export function sudoSigningData(namespace:string, digest:Buffer) {
  if(digest.length!==64)throw new Error('提权验证摘要长度无效')
  return Buffer.concat([sudoPrefix(namespace),digest])
}

// Only SSHSIG requests in the verified host/account namespace are eligible.
// SSH logins have a separate opt-in, host-bound verification path.
export function sudoChallenge(data: Buffer, namespace: string | string[]):boolean {
  if(Array.isArray(namespace))return namespace.some(value=>sudoChallenge(data,value))
  const prefix = sudoPrefix(namespace)
  return data.length === prefix.length + 64 && data.subarray(0,prefix.length).equals(prefix)
}

export class SudoAgent {
  private pending?: {signer: FidoAgent; cancel: () => void}
  get waitingForKey(){return !!this.pending?.signer.waitingForKey}
  private paused = false
  pause() {
    if (this.pending || this.forwarding?.busy) throw new Error('请先完成当前终端的签名验证，再重试新端口登录')
    this.paused=true
  }
  resume() { this.paused=false }
  private enabled = true
  constructor(private identity: HardwareIdentity, private namespace: () => string | string[], private progress: (stage:ElevationStage) => void,
    private remoteSign?:FidoAgent['signRequest'],private report?:(reason:'namespace'|'sign',error?:Error)=>void, private forwarding?:ForwardingAgent) {}
  submitPin(pin:string) {
    if (!this.pending) throw new Error('当前没有等待验证的 sudo 请求')
    if (pin) this.pending.signer.submitPin(pin)
    else this.pending.cancel()
  }
  cancel() { this.pending?.cancel() }
  close() { this.enabled = false; this.cancel() }
  stream(cb: GetStreamCallback) {
    if (!this.enabled) { cb(new Error('会话已结束')); return }
    const key = utils.parseKey(Buffer.from(this.identity.publicKey.split(' ')[1], 'base64'))
    if (key instanceof Error || Array.isArray(key)) { cb(new Error('无效的 FIDO2 公钥')); return }
    const stream = new AgentProtocol(false)
    stream.on('error', () => {})
    const login=this.forwarding?.attach(stream,key)
    stream.on('identities', req => stream.getIdentitiesReply(req, login && !login.list()?[]:[key]))
    stream.on('sign', (req, requested, data) => {
      if (!this.enabled || this.paused || this.pending || this.forwarding?.busy || !requested.getPublicSSH().equals(key.getPublicSSH())) {
        stream.failureReply(req); return
      }
      if(login?.sign(req,data))return
      if (!sudoChallenge(data, this.namespace())) {
        if(data[0]===0)login?.unsupported()
        if (data.subarray(0,6).toString()==='SSHSIG')
          this.report?.('namespace')
        stream.failureReply(req); return
      }
      const signer = new FidoAgent(this.identity,()=>this.progress('pin'),()=>this.progress('touch'),()=>this.progress('insert'))
      signer.signRequest=this.remoteSign
      const cancel = () => finish()
      const finish = (signature?:Buffer) => {
        if (this.pending?.signer !== signer) return
        this.pending = undefined
        clearTimeout(timer)
        stream.off('close',cancel)
        stream.off('finish',cancel)
        signer.cancel()
        this.progress('closed')
        if (stream.destroyed) return
        const required=this.remoteSign?5:1
        if (signature && signature.length >= 6 && (signature[signature.length-5] & required)===required) stream.signReply(req,signature)
        else stream.failureReply(req)
      }
      const timer = setTimeout(cancel,90000)
      this.pending = {signer,cancel}
      stream.once('close',cancel)
      stream.once('finish',cancel)
      signer.sign(requested,data,(error,signature)=>{
        if (error && this.remoteSign && this.pending?.signer===signer) this.report?.('sign',error)
        finish(error ? undefined : signature)
      })
    })
    cb(null,stream)
  }
}
