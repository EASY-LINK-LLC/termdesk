// Team IPC contains no personal Host, local path, asset credential or jump host.
export interface TeamIdentity {
  user_id:string; name:string; org_id:string; role:string; can_sign?:boolean; device_id:string
  expires_at:string
}
export const teamActions={
  'ssh.connect':'SSH 终端','ssh.exec':'SSH 指定命令','sftp.list':'SFTP 浏览目录',
  'sftp.upload':'SFTP 上传','sftp.download':'SFTP 下载','sftp.rename':'SFTP 改名',
  'sftp.delete':'SFTP 删除','rdp.connect':'RDP 远程桌面'
} as const
export const operationLabels:Record<string,string>={...teamActions,
  'mode.open':'开启或续期模式','website.publish':'发布网站','service.start':'启动服务','service.stop':'停止服务','service.restart':'重启服务',
  'package.install':'安装软件','package.upgrade':'升级软件','package.remove':'卸载软件','component.update':'更新组件',
  'certificate.renew':'更新证书','container.start':'启动容器','container.stop':'停止容器','container.restart':'重启容器',
  'container.create':'创建容器','container.host.create':'创建宿主机权限容器','database.create':'创建实例','database.alter':'调整实例',
  'database.grant':'授权数据库账号','database.rotate':'轮换数据库凭据','database.disable':'停用数据库账号','backup.run':'备份',
  'backup.restore':'隔离恢复','backup.overwrite':'覆盖恢复','os.patch':'安全补丁','os.upgrade':'操作系统升级',
  'kernel.upgrade':'内核升级','host.reboot':'重启主机','host.shutdown':'关机'
}
export type TeamAction=keyof typeof teamActions
export type TeamFileAction=Extract<TeamAction,`sftp.${string}`>
export const teamCommands={
  uptime:'运行时间',disk_usage:'磁盘使用',memory:'内存使用',kernel:'运行内核',failed_services:'失败的服务'
} as const
export type TeamCommand=keyof typeof teamCommands
export type TeamLocalInput =
  | {method:'vault';id:string;revision:number}
  | {method:'password';password:string}
  | {method:'key';privateKey:string;passphrase:string}
export type TakeLocalInput=()=>TeamLocalInput|undefined
export interface TeamGrant {
  local?:{address:string;port:number;host_key:string}
  grant_id:string; asset_id:string; name:string; account_id:string; username:string
  action:TeamAction; command_id?:TeamCommand
  gateway_id:string; gateway_status:string; expires_at:string
}
// A grant covers a host. A connection picks one of its available accounts
// and a protocol for this session. The server rechecks both at ticket issue.
export interface TeamHost {
  grant_id:string; asset_id:string; name:string; expires_at:string
  gateway_id:string; gateway_status:string
  accounts:{account_id:string;username:string;protocol:'ssh'|'rdp';supports_commands:boolean;local?:TeamGrant['local']}[]
}
export function connectionKey(g:TeamGrant){
  return [g.grant_id,g.account_id,g.action,g.command_id||''].join('/')
}
export function connectionChoices(host:TeamHost,accountId:string):TeamGrant[]{
  const account=host.accounts.find(a=>a.account_id===accountId)
  if(!account)return []
  const {grant_id,asset_id,name,expires_at,gateway_id,gateway_status}=host
  const {account_id,username,local}=account
  const base={grant_id,asset_id,name,expires_at,gateway_id,gateway_status,account_id,username,local}
  if(account.protocol==='rdp')return [{...base,action:'rdp.connect'}]
  const choices:TeamGrant[]=[]
  for(const action of Object.keys(teamActions) as TeamAction[]){
    if(action==='rdp.connect')continue
    if(action==='ssh.exec'){
      if(account.supports_commands&&!local){
        for(const command_id of Object.keys(teamCommands) as TeamCommand[])choices.push({...base,action,command_id})
      }
    }else choices.push({...base,action})
  }
  return choices
}
export interface TeamProfile {
  id:string; site:string; user:string; note:string; lastLogin:number; hasPassword:boolean
}
export interface TeamSnapshot {
  saveFailed?:boolean
  resumed?:boolean
  server:string; me:TeamIdentity; grants:TeamHost[]
}
export interface TeamEnvelope {payload:string;key_id:string;signature:string}
export interface TeamEntry {name:string;type:'file'|'directory'|'other';size:number;mtime:number}
export interface TeamFileRequest {action:TeamFileAction;path:string;destination?:string}
export interface TeamFileResult {cancelled?:boolean;items?:TeamEntry[];bytes?:number}
export interface TeamRdpPolicy {clipboard:boolean;files:boolean;devices:boolean}
export interface PlanTarget {
  asset_id:string; task_id:string; authorization_id:string; batch:number; target:string; impact:string
  asset_revision:number; policy_version:number; resource_id:string; version:string; base_revision:string; digest:string; preflight:string
  state:string; reason_code:string
}
export interface TeamPlan {
  plan_id:string; user_id:string; purpose:'mode.open'|'operation.execute'; mode:'operations'|'management'|'full'
  action:string; reason:string; not_before:string; expires_at:string; batch_size:number; dual:boolean
  assigned_signer?:string; operator_key:string; reviewer_key:string; reviewer_id:string; sign_before:string; state:string; targets:PlanTarget[]
}
export function needsOriginal(purpose:string,action:string){
  return purpose==='operation.execute'&&['component.update','os.upgrade','kernel.upgrade','host.reboot','host.shutdown'].includes(action)
}
export const evidenceHint='每份实际签署的清单都要单独保留，升级与重启分别保存。原文不含信封和签名，请勿重新排版或追加换行。签署人可在 Web「主机运维」的对应计划详情中选择「保存核验原文」。'
export type SignedPlan=TeamPlan & {local_copy?:'saved'|'cancelled'|'failed'}
export function maySignPlan(plan:TeamPlan,me:TeamIdentity,now:number){
  const sign=Date.parse(plan.sign_before),start=Date.parse(plan.not_before),end=Date.parse(plan.expires_at)
  if(!(sign>now&&sign>start&&sign<=end&&sign<=now+605000&&start<=now+300000&&end-start<=1800000)||
    plan.reviewer_key||plan.reviewer_id||!plan.targets.every(t=>t.state==='challenged'))return false
  if(!['system','admin'].includes(me.role)&&!(me.role==='member'&&me.can_sign))return false
  if(plan.user_id===me.user_id)return plan.user_id===me.user_id&&plan.state==='awaiting_operator'&&!plan.operator_key
  return plan.assigned_signer===me.user_id&&plan.user_id!==me.user_id&&plan.dual&&plan.state==='awaiting_review'&&!!plan.operator_key
}
export type TeamEvent =
  | {type:'data';id:string;data:Uint8Array}
  | {type:'closed';id:string}
  | {type:'rdp';id:string;data:Uint8Array}
  | {type:'rdp-policy';id:string;policy:TeamRdpPolicy}
  | {type:'progress';id:string;bytes:number;total:number}
  | {type:'key-removed';id:string;confirmed:boolean}
  | {type:'logout'}
export type TeamLoginPolicy={id:string;site:string;mode:'account'|'hardware';piv:boolean;binding?:string;saveFailed?:boolean}
export type TeamCredentials={method:'password';user:string;password:string}|{method:'piv'|'hardware'|'enroll'}
export interface TeamApi {
  profiles():Promise<{items:TeamProfile[];hasSession:boolean}>
  renameProfile(id:string,note:string):Promise<TeamProfile[]>
  removeProfile(id:string):Promise<TeamProfile[]>
  enterProfile(id:string,manual?:boolean):Promise<TeamSnapshot|TeamLoginPolicy>
  login(server:string):Promise<TeamSnapshot|TeamLoginPolicy>
  authenticate(id:string,credentials:TeamCredentials):Promise<TeamSnapshot|TeamLoginPolicy>
  logout():Promise<boolean>
  refresh():Promise<TeamSnapshot>
  connect(id:string,grantId:string,cols:number,rows:number,local?:TeamLocalInput):Promise<void>
  write(id:string,data:string):Promise<void>
  resize(id:string,cols:number,rows:number):Promise<void>
  history(id:string):Promise<string[]>
  performance(id:string):Promise<import('./machinePerformance').Snapshot>
  close(id:string):Promise<void>
  file(id:string,request:TeamFileRequest):Promise<TeamFileResult>
  rdp(id:string,instruction:string[]):Promise<void>
  saveDesktopFile(id:string,name:string,type:string,data:Uint8Array):Promise<boolean>
  sign(payload:string):Promise<TeamEnvelope>
  plans():Promise<TeamPlan[]>
  signPlan(id:string):Promise<SignedPlan>
  stopPlan(id:string):Promise<TeamPlan>
  onEvent(callback:(event:TeamEvent)=>void):()=>void
}
