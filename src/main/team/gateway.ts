import {createHash} from 'node:crypto'
import {Client, type ClientChannel} from 'ssh2'
import type {BrowserWindow} from 'electron'
import {teamActions,teamCommands,type TeamEvent,type TeamAction,type TeamGrant,type TeamFileRequest} from '../../shared/team'
import {fileDialogs,TeamFiles,type TeamDialogs} from './files'
import {DesktopProtocol} from './rdp'
import type {LocalLogin} from './localLogin'
import {TerminalReads} from './terminalReads'
import {proveCredential} from './proof'

export interface TeamTicket {
  session_id:string;ticket:string;expires_at:string
  gateway_id:string;gateway_host:string;gateway_port:number;gateway_host_key:string
  action?:TeamAction;credential_proof?:boolean;local_credential?:boolean;target_host_key?:string
}
export const validID=(value:unknown):value is string=>typeof value==='string'&&/^[A-Za-z0-9_.-]{1,128}$/.test(value)&&value!=='.'&&value!=='..'

export function checkGateway(ticket:TeamTicket,gateway:string){
  if(!ticket||!validID(ticket.session_id)||typeof ticket.ticket!=='string'||!ticket.ticket||
     ticket.ticket.length>65536||!(Date.parse(ticket.expires_at)>Date.now())||
     !validID(gateway)||ticket.gateway_id!==gateway||
     ticket.credential_proof!==undefined&&typeof ticket.credential_proof!=='boolean')
    throw new Error('团队票据无效或已过期，请重新连接')
  const {gateway_host:host,gateway_port:port,gateway_host_key:fingerprint}=ticket
  if(typeof host!=='string'||!/^[A-Za-z0-9.:-]{1,253}$/.test(host)||
     !Number.isInteger(port)||port<1||port>65535||
     typeof fingerprint!=='string'||!/^SHA256:[A-Za-z0-9+/]{43}$/.test(fingerprint))
    throw new Error('服务端返回的连接信息无效')
  return {host,port,fingerprint}
}

function size(cols:number,rows:number){
  if(![cols,rows].every(n=>Number.isInteger(n)&&n>0&&n<=2000))throw new Error('终端大小无效')
  return {cols,rows}
}

// One object per attempt. A stale close cannot revive or redirect this connection.
export class TeamTerminal {
  private readonly ssh=new Client()
  private readonly abort=new AbortController()
  get signal(){return this.abort.signal}
  private files?:TeamFiles
  private dialogs?:TeamDialogs
  private desktop?:DesktopProtocol
  private action?:TeamAction
  private stream?:ClientChannel
  private closed=false
  private settled=false
  private failed?: (error:Error)=>void
  private timer?:ReturnType<typeof setTimeout>
  constructor(private readonly id:string,private emit:(event:TeamEvent)=>void,private done:()=>void,private parent?:BrowserWindow){}
  connect(ticket:TeamTicket,gateway:string,deviceKey:Buffer,cols:number,rows:number,grant?:TeamGrant,dialogs?:TeamDialogs,local?:LocalLogin){
    const pin=checkGateway(ticket,gateway)
    const dimensions=size(cols,rows)
    if(this.closed)throw new Error('连接已取消')
    const action=this.action=grant?.action??'ssh.connect'
    if(!Object.hasOwn(teamActions,action)||action!==(ticket.action??'ssh.connect')||grant&&grant.gateway_id!==gateway||
      !!grant?.local!==!!local||(ticket.local_credential===true)!==!!local||
      (action!=='ssh.connect'||!!local)&&ticket.credential_proof!==true||
      action==='ssh.exec'&&(!grant?.command_id||!Object.hasOwn(teamCommands,grant.command_id)))
      throw Error('连接方式与票据不一致')
    if(grant)this.dialogs=dialogs??(this.parent&&fileDialogs(this.parent,grant,this.abort.signal))
    const username=ticket.session_id
    let step=0
    return new Promise<void>((resolve,reject)=>{
      this.failed=reject
      const timeout=local?.hardware?Math.min(60000,Date.parse(ticket.expires_at)-Date.now()):25000
      this.timer=setTimeout(()=>this.close('团队连接超时'),timeout)
      this.ssh.on('error',()=>this.close('团队连接或会话密钥验证失败'))
      this.ssh.once('close',()=>this.close())
      this.ssh.once('ready',async()=>{
        if(step!==2||this.closed)return this.close('会话密钥验证未完成')
        if(ticket.credential_proof){
          try{await proveCredential(this.ssh,ticket,deviceKey,local)}
          catch{return this.close(local?.hardware?'YubiKey 登录未完成，请核对钥匙和目标账号的 SSH 公钥':
            local?'本地凭据认证失败，请核对目标、账号和凭据':'独立凭据服务未确认本次登录')}
        }
        if(this.closed||!(Date.parse(ticket.expires_at)>Date.now()))return this.close('团队票据已过期，请重新连接')
        const ready=()=>{
          this.settled=true
          clearTimeout(this.timer)
          resolve()
        }
        const opened=(error:Error|undefined,stream:ClientChannel)=>{
          if(error||!stream||this.closed)return this.close('未能建立授权会话')
          this.stream=stream
          stream.on('error',()=>this.close())
          stream.once('close',()=>this.close())
          if(action==='rdp.connect'){
            const desktop=this.desktop=new DesktopProtocol(policy=>{
              this.emit({type:'rdp-policy',id:this.id,policy})
              ready()
            },data=>this.emit({type:'rdp',id:this.id,data}))
            stream.stderr.resume()
            stream.on('data',(data:Buffer)=>{
              if(!this.closed)try{desktop.read(data)}catch{this.close('远程桌面策略无效')}
            })
            return
          }
          const receive=(data:Buffer)=>{if(!this.closed)this.emit({type:'data',id:this.id,data})}
          stream.on('data',receive)
          stream.stderr.on('data',receive)
          ready()
        }
        try{
          if(action==='ssh.connect')this.ssh.shell({...dimensions,term:'xterm-256color'},opened)
          else if(action==='ssh.exec')this.ssh.exec(grant!.command_id!,opened)
          else if(action==='rdp.connect')this.ssh.subsys('opsdesk-rdp-v1',opened)
          else if(action.startsWith('sftp.'))this.ssh.sftp((error,sftp)=>{
            if(error||!sftp||this.closed||!this.dialogs)return this.close('未能建立授权文件会话')
            sftp.on('error',()=>this.close())
            sftp.once('close',()=>this.close())
            this.files=new TeamFiles(sftp,action,this.abort.signal,
              (bytes,total)=>this.emit({type:'progress',id:this.id,bytes,total}),()=>this.close())
            ready()
          })
          else this.close('当前操作未获授权')
        }catch{this.close('未能建立授权会话')}
      })
      try{
        this.ssh.connect({
          host:pin.host,port:pin.port,username,readyTimeout:20000,keepaliveInterval:10000,keepaliveCountMax:3,
          hostVerifier:(key:Buffer)=>pin.fingerprint==='SHA256:'+createHash('sha256').update(key).digest('base64').replace(/=+$/,''),
          authHandler:(methods,partial,next)=>{
            if(step===0&&Date.parse(ticket.expires_at)>Date.now()){
              step=1
              next({type:'password',username,password:ticket.ticket})
            }else if(step===1&&partial&&methods?.includes('publickey')){
              step=2
              next({type:'publickey',username,key:deviceKey})
            }else this.close('票据或会话密钥验证失败')
          }
        })
      }catch{this.close('无法连接团队服务')}
    })
  }
  private reads?:TerminalReads
  tools(){
    if(this.action!=='ssh.connect'||!this.settled||!this.stream||this.closed)throw Error('团队 SSH 终端未连接')
    return this.reads??=new TerminalReads(this.ssh,this.signal)
  }
  write(data:string){
    if(this.action!=='ssh.connect'||!this.stream||this.closed||typeof data!=='string'||Buffer.byteLength(data)>1048576)throw new Error('会话不可用或输入过长')
    if(this.stream.writableLength>1048576)throw new Error('连接服务繁忙，请稍后重试')
    this.stream.write(data)
  }
  resize(cols:number,rows:number){
    size(cols,rows)
    if(this.action==='ssh.connect'&&!this.closed)this.stream?.setWindow(rows,cols,0,0)
  }
  file(request:TeamFileRequest){
    if(this.closed||!this.files||!this.dialogs)throw Error('请重新连接团队文件会话')
    return this.files.perform(request,this.dialogs)
  }
  rdp(instruction:string[]){
    if(this.closed||!this.stream||!this.desktop)throw Error('未建立桌面会话')
    if(this.stream.writableLength>1048576)throw Error('连接服务繁忙，请重新连接')
    this.stream.write(this.desktop.write(instruction))
  }
  saveDesktopFile(name:string,type:string,data:Uint8Array){
    if(this.closed||!this.desktop||!this.dialogs)throw Error('未建立桌面会话')
    return this.desktop.save(this.dialogs,this.abort.signal,name,type,data)
  }
  close(message='团队连接已断开'){
    if(this.closed)return
    this.closed=true
    this.abort.abort()
    clearTimeout(this.timer)
    this.ssh.destroy()
    this.done()
    if(this.settled)this.emit({type:'closed',id:this.id})
    else this.failed?.(new Error(message))
  }
}
