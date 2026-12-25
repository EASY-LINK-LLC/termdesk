import { randomUUID } from 'node:crypto'
import type { AgentInboundRequest, AgentProtocol, ParsedKey } from 'ssh2'
import type { ForwardingState, ForwardingRequest } from '../shared/ssh'
import { FidoAgent, type HardwareIdentity } from './fidoAgent'
import { sshFingerprint, verifyForwardedLogin, verifySessionBinding, type SessionBinding } from './sshSessionBinding'

type Pending={
  request:ForwardingRequest
  stream:AgentProtocol
  start:()=>void
  finish:(signature?:Buffer,error?:string)=>void
  signer:FidoAgent
}

// One instance per authenticated PTY. The destination proof belongs to an
// individual agent socket, not the session or another socket on that host.
export class ForwardingAgent {
  private enabled=false
  private closed=false
  private epoch=0
  private pending?:Pending
  private lastWarning=0
  constructor(private identity:HardwareIdentity,
    private publish:(state:ForwardingState,error?:string)=>void){}
  get busy(){return !!this.pending}
  get waitingForKey(){return !!this.pending?.signer.waitingForKey}
  private update(error?:string){
    this.publish({available:!this.closed,enabled:this.enabled,request:this.pending?.request},error)
  }
  private warn(message:string){
    if(!this.enabled || Date.now()-this.lastWarning<3000)return
    this.lastWarning=Date.now()
    this.update(message)
  }
  setEnabled(value:boolean){
    if(this.closed)throw new Error('当前会话已结束')
    if(this.enabled!==value){
      this.epoch++
      this.enabled=value
    }
    if(!value && this.pending)this.pending.finish()
    else this.update()
  }
  close(){
    this.closed=true
    this.enabled=false
    this.epoch++
    this.pending?.finish()
  }
  answer(id:string,answer:'confirm'|'cancel'|'pin',pin?:string){
    const pending=this.pending
    if(!pending || id!==pending.request.requestId || !this.enabled)throw new Error('本次 SSH 登录授权已结束')
    if(answer==='cancel')return pending.finish()
    if(answer==='confirm' && pending.request.stage==='confirm')return pending.start()
    if(answer==='pin' && pending.request.stage==='pin' && pin)return pending.signer.submitPin(pin)
    throw new Error('当前授权步骤已变化')
  }
  attach(stream:AgentProtocol,key:ParsedKey){
    const epoch=this.epoch
    let binding:SessionBinding|undefined
    let attempted=false,used=false
    const current=()=>this.enabled && epoch===this.epoch && !stream.destroyed && !stream.writableEnded
    stream.addListener('extension',(packet:Buffer,accept:()=>void)=>{
      // Never extend a chain or downgrade a rejected binding to generic sign.
      const first=!attempted && !used
      attempted=true
      binding=undefined
      if(!first || !current()){
        if(this.pending?.stream===stream)this.pending.finish()
        return
      }
      try{
        binding=verifySessionBinding(packet)
        accept()
      }catch{this.warn('无法验证目标 SSH 会话，已拒绝硬件钥匙转发')}
    })
    return {
      list:()=>{
        used=true
        return !attempted || (!!binding && current())
      },
      sign:(req:AgentInboundRequest,data:Buffer)=>{
        used=true
        if(!attempted)return false
        if(!current() || !binding || this.pending){stream.failureReply(req);return true}
        const verified=binding
        binding=undefined
        try{
          const username=verifyForwardedLogin(data,verified,key.type,key.getPublicSSH())
          this.authorize(stream,req,key,data,{username,fingerprint:verified.fingerprint,
            keyFingerprint:sshFingerprint(key.getPublicSSH()),requestId:randomUUID(),stage:'confirm'},current)
        }catch{
          stream.failureReply(req)
          this.warn('目标 SSH 登录未通过主机绑定校验，已拒绝签名')
        }
        return true
      },
      unsupported:()=>this.warn('SSH 客户端没有提供会话绑定证明，已拒绝转发登录签名')
    }
  }
  private authorize(stream:AgentProtocol,req:AgentInboundRequest,key:ParsedKey,data:Buffer,
    request:ForwardingRequest,current:()=>boolean){
    const stage=(value:ForwardingRequest['stage'])=>{
      if(this.pending?.request!==request || request.stage===value)return
      request.stage=value
      this.update()
    }
    const signer=new FidoAgent(this.identity,()=>stage('pin'),()=>stage('touch'),()=>stage('insert'))
    const cancel=()=>finish()
    const timer=setTimeout(()=>finish(undefined,'SSH 登录授权已超时'),90000)
    const finish=(signature?:Buffer,error?:string)=>{
      if(this.pending?.request!==request)return
      this.pending=undefined
      clearTimeout(timer)
      stream.off('close',cancel)
      stream.off('finish',cancel)
      signer.cancel()
      if(!stream.destroyed && !stream.writableEnded){
        if(signature && current() && signature.length>5 && (signature[signature.length-5]&1))
          stream.signReply(req,signature)
        else{
          stream.failureReply(req)
          if(signature)error='未确认硬件触摸或会话已失效，已拒绝签名'
        }
      }
      this.update(error)
    }
    const start=()=>{
      if(!current())return finish(undefined,'当前 SSH 会话已失效，已取消授权')
      stage('insert')
      signer.sign(key,data,(err,signature)=>finish(err?undefined:signature,err?'硬件钥匙未完成 SSH 登录签名':undefined))
    }
    this.pending={request,stream,signer,start,finish}
    stream.once('close',cancel)
    stream.once('finish',cancel)
    this.update()
  }
}
