import { createHash } from 'node:crypto'
import { BaseAgent, type GetStreamCallback, type ParsedKey, type IdentityCallback, type SignCallback, type SigningRequestOptions } from 'ssh2'

export class FidoPinRequired extends Error {}

export interface HardwareIdentity {
  remoteRoute?:'mac'|'smartcard'
  remoteMessage?:string
  remoteSelect?:(request:import('./rdpLogin').LoginRequest,signal:AbortSignal)=>Promise<HardwareIdentity>
  remoteLogin?:(request:import('./rdpLogin').LoginRequest,data:Buffer,signal:AbortSignal,pinRetry:boolean)=>Promise<Buffer>
  remoteSudo?:(request:import('./rdpLogin').LoginRequest,data:Buffer,signal:AbortSignal,proofs?:import('./rdpLogin').ElevationProofs)=>Promise<Buffer>
  beforePrompt?:()=>void
  select?:(pin:string|undefined,signal:AbortSignal)=>Promise<HardwareIdentity>
  publicKey:string
  sudo?: boolean
  waitForDevice?: (signal: AbortSignal) => Promise<void>
  touchOnly?:boolean
  signCard?:(challenge:string,signal:AbortSignal,requestPin:()=>Promise<string>,touch:()=>void,forcePin:boolean)=>Promise<Buffer>
  sign:(pin:string|undefined,challenge:string,signal:AbortSignal,onTouch:()=>void)=>Promise<Buffer>
}

export class FidoAgent extends BaseAgent {
  selectRemote?: HardwareIdentity['select']
  signRequest?: (data:Buffer,signal:AbortSignal)=>Promise<Buffer>
  private blob:Buffer
  private pinRevision=0
  private matchedPin?:Buffer
  get selectedIdentity(){return this.identity}
  private readonly operation=new AbortController()
  private resolvePin?: (pin:string)=>void
  private started=false
  private waiting=false
  private insertionShown=false
  get waitingForKey(){return this.waiting && !this.operation.signal.aborted}
  private beginPrompt(){
    this.operation.signal.throwIfAborted()
    this.identity.beforePrompt?.()
    this.waiting=true
    if(!this.insertionShown){
      this.insertionShown=true
      this.promptInsert()
    }
  }

  private completedSignature=false
  get signed(){return this.completedSignature}
  private signedWithoutUV=false
  private pinRetry=false
  get retryingWithPin(){return this.pinRetry}
  private offered=false
  nextAuthentication(methods:string[]|null, partial:boolean) {
    if (!this.offered) { this.offered=true; return 'agent' }
    // The server must accept a fresh public-key probe before this can prompt.
    if (!partial && (!methods || methods.includes('publickey')) && this.signedWithoutUV && !this.pinRetry) {
      this.pinRetry=true
      this.started=false
      return 'agent'
    }
    return false
  }

  constructor(private identity:HardwareIdentity,private promptPin:()=>void,private promptTouch:()=>void,private promptInsert:()=>void=()=>{}) {
    super()
    this.blob=Buffer.from(identity.publicKey.split(' ')[1],'base64')
  }
  getStream?: (cb: GetStreamCallback) => void
  getIdentities(callback:IdentityCallback){
    // A second public-key probe must offer exactly the identity already signed.
    const select=this.pinRetry?undefined:this.selectRemote??this.identity.select
    if(!select){callback(null,[this.blob]);return}
    const signal=this.operation.signal
    const match=async()=>{
      this.beginPrompt()
      let selected:HardwareIdentity
      try{selected=await select(undefined,signal)}
      catch(error){
        if(!(error instanceof FidoPinRequired))throw error
        const pin=await this.requestPin()
        const revision=this.pinRevision
        selected=await select(pin,signal)
        signal.throwIfAborted()
        if(revision===this.pinRevision)this.matchedPin=Buffer.from(pin)
      }
      signal.throwIfAborted()
      this.identity=selected
      this.blob=Buffer.from(selected.publicKey.split(' ')[1],'base64')
      return [this.blob]
    }
    void match().finally(()=>{this.waiting=false}).then(keys=>{if(!signal.aborted)callback(null,keys)},error=>{if(!signal.aborted)callback(error)})
  }
  private requestPin(){
    const signal=this.operation.signal
    signal.throwIfAborted()
    return new Promise<string>((resolve,reject)=>{
      const abort=()=>{this.resolvePin=undefined;reject(new Error('已取消 YubiKey 登录'))}
      this.resolvePin=pin=>{signal.removeEventListener('abort',abort);resolve(pin)}
      signal.addEventListener('abort',abort,{once:true})
      this.promptPin()
    })
  }
  submitPin(pin:string){
    if(!this.resolvePin)throw new Error('当前连接没有等待 PIN')
    if(typeof pin!=='string'||!pin||Buffer.byteLength(pin)>63)throw new Error('请输入有效的 FIDO2 PIN')
    this.resolvePin(pin)
    this.resolvePin=undefined
  }
  clearPin(){this.pinRevision++;this.matchedPin?.fill(0);this.matchedPin=undefined}
  cancel(){this.clearPin();this.operation.abort()}
  sign(key:ParsedKey|string|Buffer,data:Buffer,options:SigningRequestOptions|SignCallback,callback?:SignCallback){
    const done=typeof options==='function'?options:callback!
    if(this.started||this.operation.signal.aborted||typeof key!=='object'||Buffer.isBuffer(key)||!key.getPublicSSH().equals(this.blob)){
      done(new Error('YubiKey 签名请求已失效'));return
    }
    const signal=this.operation.signal
    void this.signLogin(data).then(signature=>{if(!signal.aborted)done(null,signature)},error=>{if(!signal.aborted)done(error)})
  }
  // The team proof channel validates the SSH request before calling this method.
  async signLogin(data:Buffer):Promise<Buffer>{
    if(this.started||this.operation.signal.aborted)throw new Error('YubiKey 签名请求已失效')
    this.started=true
    const signal=this.operation.signal
    const challenge=createHash('sha256').update(data).digest('base64')
    const sign=async()=>{
      this.beginPrompt()
      if(this.signRequest){
        const signature=await this.signRequest(data,signal)
        if(this.identity.remoteRoute==='mac')this.signedWithoutUV=(signature[signature.length-5]&4)===0
        return signature
      }
      if(this.matchedPin){
        const pin=this.matchedPin.toString()
        this.clearPin()
        return this.identity.sign(pin,challenge,signal,this.promptTouch)
      }
      if(this.identity.signCard){
        const signature=await this.identity.signCard(challenge,signal,()=>this.requestPin(),this.promptTouch,this.pinRetry)
        this.signedWithoutUV=(signature[signature.length-5]&4)===0
        return signature
      }
      if(this.identity.touchOnly&&!this.pinRetry){
        try{
          const signature=await this.identity.sign(undefined,challenge,signal,this.promptTouch)
          this.signedWithoutUV=(signature[signature.length-5]&4)===0
          return signature
        }catch(error){if(!(error instanceof FidoPinRequired))throw error}
      } else {
        await this.identity.waitForDevice?.(signal)
      }
      signal.throwIfAborted()
      const pin=await this.requestPin()
      signal.throwIfAborted()
      return this.identity.sign(pin,challenge,signal,this.promptTouch)
    }
    try{
      const signature=await sign()
      signal.throwIfAborted()
      this.completedSignature=true
      return signature
    }finally{this.waiting=false}
  }
}
