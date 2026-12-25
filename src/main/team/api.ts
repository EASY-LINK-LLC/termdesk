import {randomUUID} from 'node:crypto'
import {connectionKey,connectionChoices,type TeamHost,type TeamIdentity,type TeamSnapshot,type TeamEnvelope} from '../../shared/team'
import {planPath,prepareSignature,summary,type PlanResponse} from './operations'
import {sessionKey} from './device'
import {validID} from './gateway'
import type {TeamTicket} from './gateway'

export {teamOrigin} from './profiles'
type Account={supports_commands?:boolean;local_credential?:boolean;account_id:string;username:string;protocol:string}
type Asset={address:string;port:number;host_key:string;asset_id:string;name:string;enabled:boolean;gateway_id:string;gateway_status:string;access_grant_id?:string;access_until?:string;accounts:Account[]}
type Fetch=(url:string,init:RequestInit)=>Promise<Response>

const errors:Record<number,string>={
  401:'团队登录已过期，请重新登录',403:'团队权限不足或已撤销',404:'团队资源不可用',
  409:'团队状态已变更，请刷新后重试',422:'提交的团队信息无效',429:'操作过于频繁，请稍后重试',503:'团队连接服务暂不可用'
}

const ticketErrors:Record<string,string>={
  GATEWAY_UNAVAILABLE:'连接服务暂不可用，请稍后重试',
  WORKSTATION_REQUIRED:'此连接需要已登记的管理设备，请核对设备证书',
  GATEWAY_SOURCE_DENIED:'当前网络不在允许的连接范围内',
  GATEWAY_CREDENTIAL_UNSUPPORTED:'连接服务不支持该账号的凭据或连接方式',
  EXTERNAL_CREDENTIAL_REQUIRED:'该账号需要独立凭据服务，请选择本地或托管账号',
  GATEWAY_TARGET_INVALID:'目标账号或协议不可用，请联系管理员核对资产',
  RDP_ADAPTER_UNAVAILABLE:'远程桌面服务尚未就绪，请联系管理员',
  SSH_HOST_KEY_UNAVAILABLE:'无法读取目标主机指纹，请核对主机地址、端口和协议',
  HOST_KEY_SAVE_FAILED:'未能保存目标主机指纹，请稍后重试',
}

export class TeamClient {
  private readonly session=sessionKey()
  get publicKey(){return this.session.publicKey}
  sshPrivate(){this.signal.throwIfAborted();return Buffer.from(this.session.key)}
  private snapshot?:TeamSnapshot
  private readonly issuing=new Set<string>()
  private readonly cancellation=new AbortController()
  constructor(readonly origin:string,private send:Fetch,private expired:()=>void){}
  get signal(){return this.cancellation.signal}
  stop(){this.session.key.fill(0);this.cancellation.abort();this.snapshot=undefined;this.issuing.clear()}
  get active(){
    const s=this.snapshot
    if(this.signal.aborted||!s||!(Date.parse(s.me.expires_at)>Date.now()))throw new Error('请先登录团队工作区')
    return s
  }
  private async api<T>(path:string,body?:unknown,cleanup=false):Promise<T>{
    const headers:Record<string,string>={'X-OpsDesk-Client':'desktop','Accept':'application/json'}
    if(body!==undefined){
      headers['Content-Type']='application/json'
      headers['Idempotency-Key']=randomUUID()
    }
    const deadline=AbortSignal.timeout(cleanup?3000:15000)
    const signal=cleanup?deadline:AbortSignal.any([this.signal,deadline])
    let response:Response
    try{
      signal.throwIfAborted()
      response=await this.send(this.origin+'/api/v1'+path,{
        headers,method:body===undefined?'GET':'POST',body:JSON.stringify(body),signal,
        redirect:'error',cache:'no-store',credentials:'include'
      })
    }catch{throw new Error('团队服务连接失败，请检查网络及服务证书')}
    signal.throwIfAborted()
    if(response.status===401&&!cleanup)this.expired()
    const ticketFailure=!response.ok&&path==='/session-tickets'
    const fallback=ticketFailure&&response.status===403?'连接请求被拒绝，请刷新授权主机并核对登录设备':errors[response.status]||'团队服务请求失败'
    if(!response.ok&&!ticketFailure)throw new Error(fallback)
    if(path==='/auth/logout')return undefined as T
    const reader=response.body?.getReader()
    if(!reader)throw new Error(ticketFailure?fallback:'团队服务响应为空')
    const maxBytes=ticketFailure?8192:4*1024*1024
    const chunks:Buffer[]=[]
    let result
    try{
      let size=0
      while(true){
        const {value,done}=await reader.read()
        if(done)break
        if((size+=value.byteLength)>maxBytes){await reader.cancel();throw new Error()}
        chunks.push(Buffer.from(value))
      }
      signal.throwIfAborted()
      result=JSON.parse(Buffer.concat(chunks).toString())
    }catch{throw new Error(ticketFailure?fallback:'团队服务响应无效')}
    if(ticketFailure){
      const code=result?.code
      throw new Error(typeof code==='string'&&Object.hasOwn(ticketErrors,code)?ticketErrors[code]:fallback)
    }
    return result as T
  }
  private async list<T>(path:string){
    const items:T[]=[]
    let cursor=''
    for(let page=0;page<100;page++){
      const batch:{items:T[];next_cursor?:string}=await this.api(path+(cursor?(path.includes('?')?'&':'?')+'cursor='+encodeURIComponent(cursor):''))
      if(!Array.isArray(batch.items))throw new Error('团队列表无效')
      items.push(...batch.items)
      if(!batch.next_cursor)return items
      cursor=batch.next_cursor
    }
    throw new Error('团队列表过长，请联系管理员')
  }
  private async verifyIdentity(){
    const me=this.active.me
    const current=await this.api<TeamIdentity&{auth_mode?:string;instance_id?:string}>('/me')
    if(current.user_id!==me.user_id||current.device_id!==me.device_id||current.org_id!==me.org_id||
      current.role!==me.role||current.can_sign!==me.can_sign||!(Date.parse(current.expires_at)>Date.now()))throw new Error('团队身份已变更')
    return current
  }
  async checkConnection(){await this.verifyIdentity()}
  async verifiedPiv(instance:string){
    const actor=this.active.me
    const current=await this.verifyIdentity()
    if(this.active.me!==actor)throw Error('团队身份已变更')
    if(current.instance_id!==undefined&&current.instance_id!==instance)throw Error('团队实例已变更，请重新核对')
    return (['system','admin'].includes(current.role)||current.can_sign===true)&&current.auth_mode==='piv'&&current.instance_id===instance&&/^[a-f0-9]{32}$/.test(instance)
  }
  async load(){
    const previous=this.snapshot?.me
    const me=await this.api<TeamIdentity>('/me')
    if(![me.org_id,me.user_id,me.device_id].every(validID)||!(Date.parse(me.expires_at)>Date.now())||
       !['system','admin','member'].includes(me.role)||
       previous&&(previous.user_id!==me.user_id||previous.device_id!==me.device_id||
         previous.org_id!==me.org_id||previous.role!==me.role||previous.can_sign!==me.can_sign)){
      if(previous)this.expired()
      throw new Error('团队登录身份无效或已变更，请重新登录')
    }
    const grants:TeamHost[]=[]
    for(const asset of await this.list<Asset>('/assets')){
      const {access_grant_id:grant_id,access_until:expires_at,asset_id,name,gateway_id,gateway_status}=asset
      if(!asset.enabled||!validID(grant_id)||!validID(asset_id)||!validID(gateway_id)||
         !expires_at||!(Date.parse(expires_at)>Date.now())||!Array.isArray(asset.accounts))continue
      const accounts:TeamHost['accounts']=[]
      for(const a of asset.accounts){
        if(!validID(a.account_id)||!a.username||(a.protocol!=='ssh'&&a.protocol!=='rdp'))continue
        accounts.push({account_id:a.account_id,username:a.username,protocol:a.protocol,supports_commands:a.supports_commands===true,
          ...(a.local_credential===true?{local:{address:asset.address,port:asset.port,host_key:asset.host_key}}:{})})
      }
      grants.push({grant_id,asset_id,name,expires_at,gateway_id,gateway_status,accounts})
    }
    this.signal.throwIfAborted()
    const {user_id,name,org_id,role,can_sign,device_id,expires_at}=me
    return this.snapshot={server:new URL(this.origin).origin,me:{user_id,name,org_id,role,can_sign,device_id,expires_at},grants}
  }
  target(key:string){
    const [id,account]=key.split('/')
    const host=this.active.grants.find(g=>g.grant_id===id&&Date.parse(g.expires_at)>Date.now())
    return host&&account?connectionChoices(host,account).find(g=>connectionKey(g)===key):undefined
  }
  async ticket(key:string){
    const {me}=this.active
    if(this.issuing.has(key))throw Error('正在连接，请勿重复操作')
    const g=this.target(key)
    if(!g)throw new Error('授权无效或已过期，请刷新后重试')
    if(g.gateway_status!=='online')throw new Error('连接服务不可用，请刷新后重试')
    this.issuing.add(key)
    try{
      const ticket=await this.api<TeamTicket>('/session-tickets',{
        asset_id:g.asset_id,account_id:g.account_id,grant_id:g.grant_id,action:g.action,command_id:g.command_id,ssh_key:this.publicKey,device_id:me.device_id
      })
      if(this.active.me!==me||!(Date.parse(g.expires_at)>Date.now()))throw Error('授权已更新，请重新连接')
      if(ticket.action!==g.action||g.action!=='ssh.connect'&&ticket.credential_proof!==true)
        throw Error('票据与当前授权不符')
      return {ticket,gateway:g.gateway_id,grant:g}
    }finally{this.issuing.delete(key)}
  }
  private get operator(){
    const {me}=this.active
    if(!['system','admin'].includes(me.role)&&!me.can_sign)throw Error('当前角色无权签署运维计划')
    return me
  }
  async plans(){
    const me=this.operator
    const records=await this.list<PlanResponse>('/operations/plans')
    if(me!==this.active.me)throw Error('团队身份已变更')
    return records.map(p=>summary(p,me))
  }
  async preparePlan(id:string){
    const me=this.operator
    const p=await this.api<PlanResponse>(planPath(id))
    if(me!==this.active.me)throw Error('团队身份已变更')
    return prepareSignature(p,me,id)
  }
  async submitPlan(id:string,signature:TeamEnvelope){
    const me=this.operator
    const p=await this.api<PlanResponse>(planPath(id)+'/sign',{signature})
    if(p.plan_id!==id||me!==this.active.me)throw Error('签署回执与计划不匹配，请核对计划状态')
    return summary(p,me)
  }
  async stopPlan(id:string){
    const me=this.operator
    const path=planPath(id)
    const p=summary(await this.api<PlanResponse>(path),me)
    if(p.plan_id!==id||me!==this.active.me)throw Error('请重新核对计划和登录身份')
    const verb=p.purpose==='mode.open'?'/close':'/cancel'
    const result=summary(await this.api<PlanResponse>(path+verb,{}),me)
    if(result.plan_id!==id||me!==this.active.me)throw Error('计划回执不匹配，请核对当前状态')
    return result
  }
  async closeMode(id:string,org:string){
    // Issued only for a mode signed in this login. Still allow this one
    // cleanup request after stopping other desktop activity on lock.
    const receipt=await this.api<PlanResponse>(planPath(id)+'/close',{},true)
    if(receipt?.org_id!==org||receipt.plan_id!==id||receipt.purpose!=='mode.open'||
      !['cancelled','closing','closed','expired','failed'].includes(receipt.state))throw Error('关闭模式回执待核实')
  }
  cancelBinding(){return this.api('/auth/piv/cancel-upgrade',{},true)}
  logout(){return this.api<void>('/auth/logout',{},true)}
}
