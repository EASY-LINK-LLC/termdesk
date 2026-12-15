import type {VmrackKeys} from '../shared/vmrack'
import {backupActions,validDays,type BackupCommand,type BackupResult} from '../shared/vmrackBackup'
import {displayResourceField,type ResourceRow} from '../shared/vmrackResources'
import {collectPages,resourceRequest,vmrackSites} from './vmrack'
import type {WebFetch} from './vmrackWebSession'

const record=(v:unknown):Record<string,unknown>=>v&&typeof v==='object'&&!Array.isArray(v)?v as Record<string,unknown>:{}
const text=(v:unknown)=>typeof v==='string'?v:typeof v==='number'&&Number.isSafeInteger(v)?String(v):''
const validId=(v:unknown):v is string=>typeof v==='string'&&/^[1-9]\d{0,19}$/.test(v)
const base='/v1/cloud/backups'
function normalize(raw:unknown):ResourceRow{
  const row=record(raw),disk=record(row.disk),instance=record(row.instance)
  const id=text(row.id),diskId=text(row.disk_id)||text(disk.id)
  if(!validId(id)||validId(text(disk.id))&&text(disk.id)!==diskId)throw new Error('备份或来源磁盘 ID 异常，请刷新列表')
  return {id,values:{
    disk_id:diskId,disk_name:text(disk.name),disk_type:text(disk.type),size_gb:text(disk.size),disk_status:text(disk.status),
    server_id:text(instance.id),instance_name:text(instance.name),region_name:text(row.region_name),os_name:text(row.os_name),
    status:text(row.status),remark:text(row.remark),created_at:text(row.created_at),expired_at:text(row.expired_at),
    auto_renew:typeof row.auto_renew==='boolean'?String(row.auto_renew):''
  }}
}
export async function backupRows(keys:VmrackKeys,signal:AbortSignal,send:typeof fetch,serverId?:string,time?:string){
  const query=new URLSearchParams()
  if(serverId)query.set('instance_id',serverId)
  if(time){query.set('created_at_ge',time);query.set('created_at_lt',String(Number(time)+1))}
  query.set('limit','100')
  const rows=await collectPages(offset=>resourceRequest(keys,base+'?'+query+'&offset='+offset+'&order=desc&sort=created_at',signal,send),normalize)
  return serverId?rows.filter(row=>row.values.server_id===serverId):rows
}
export function parseBackupCommand(id:unknown,input:unknown):{id:string;command:BackupCommand}{
  const {type,diskId,serverId,createdAt,expires,days}=record(input)
  if(!validId(id)||!validId(diskId)||typeof serverId!=='string'||serverId&&serverId!=='0'&&!validId(serverId)
    ||typeof createdAt!=='string'||!/^\d{1,11}$/.test(createdAt)||typeof expires!=='string'||!/^\d{1,11}$/.test(expires)
    ||(type!=='restore'&&type!=='delete'&&type!=='renew'))throw new Error('备份操作或资源信息无效，请刷新列表')
  const target={diskId,serverId,createdAt,expires}
  if(type!=='renew')return {id,command:{...target,type}}
  if(typeof days!=='string'||!validDays(days))throw new Error('续费时长须为 7 至 999 天')
  return {id,command:{...target,type,days}}
}

type Confirm=(details:string,price?:string)=>Promise<boolean>
// The web renewal API uses a different status enum from the signed cloud API.
// Use it only for ownership verification, pricing and the confirmed order.
async function renew(region:VmrackKeys['region'],row:ResourceRow,days:string,send:WebFetch,signal:AbortSignal,confirm:Confirm,check:()=>Promise<void>,verify:()=>void):Promise<BackupResult>{
  const v=row.values
  async function request(path:string,body?:object){
    signal.throwIfAborted()
    const response=await send(vmrackSites(region).api+'/v1/'+path,{
      method:body?'POST':'GET',credentials:'include',redirect:'error',cache:'no-store',
      signal:AbortSignal.any([signal,AbortSignal.timeout(30000)]),
      headers:{'Content-Type':'application/json','Accept-Language':'zh-CN'},body:body?JSON.stringify(body):undefined
    })
    if(!response.ok)throw Error()
    const result=JSON.parse(await response.text(),(key,value,ctx?:{source:string})=>
      (key==='id'||key.endsWith('_id')||key==='price')&&typeof value==='number'?ctx?.source??text(value):value)
    if(String(result?.code)!=='12156200')throw Error()
    return record(result.data)
  }
  const query=new URLSearchParams({disk_id:v.disk_id,created_at_ge:v.created_at,created_at_lt:String(Number(v.created_at)+1),limit:'500',offset:'0',order:'desc',sort:'created_at'})
  const {list}=await request('compute/backup/list?'+query).catch(()=>{throw new Error('无法核对备份，请检查网络和官网登录账号')})
  if(!Array.isArray(list)||!list.some(item=>text(item?.id)===row.id&&text(item?.disk_id)===v.disk_id&&text(item?.expired_at)===v.expired_at))
    throw new Error('登录账号下未找到匹配的备份，或到期时间已变更，请刷新后重试')
  const common={backup_order:{disk_id:v.disk_id,resource_id:row.id,retention:Number(days)},use_eb_amount:0}
  async function quote(){
    const data=await request('product/price/backup',{...common,is_renewal:true}).catch(()=>{throw new Error('获取备份续费报价失败，请检查备份状态后重试')})
    const price=text(record(data.backup_price).price)
    if(!/^\d{1,19}$/.test(price))throw new Error('平台未返回有效的备份续费报价')
    return price
  }
  const price=await quote()
  if(!await confirm(targetLabel(row)+'\n当前到期时间  '+displayResourceField('backup','expired_at',v.expired_at),price))return {submitted:false}
  await check()
  if(await quote()!==price)throw new Error('备份续费报价已变化，未下单，请重新询价')
  verify()
  try{
    const order=await request('product/order/backup',{...common,renewal:1,pay_channel:1,price})
    const orderId=text(order.id)
    if(!validId(orderId))throw Error()
    return {submitted:true,orderId,payment:text(order.pay_init_status)}
  }catch{throw new Error('未能确认续费结果，请先在官网核对订单和到期时间，避免重复扣款')}
}
function targetLabel({id,values:v}:ResourceRow){
  return ['备份 ID  '+id,'备份时间  '+displayResourceField('backup','created_at',v.created_at),
    '来源磁盘  '+[v.disk_name,v.disk_id].filter(Boolean).join(' · '),v.instance_name?'实例  '+v.instance_name:''].filter(Boolean).join('\n')
}
export async function backupCommand(keys:VmrackKeys,id:string,cmd:BackupCommand,confirm:Confirm,verify:()=>void,
  signal:AbortSignal,send:typeof fetch=fetch,site?:WebFetch):Promise<BackupResult>{
  async function current(){
    verify()
    const rows=await backupRows(keys,AbortSignal.any([signal,AbortSignal.timeout(30000)]),send,undefined,cmd.createdAt)
    verify()
    const row=rows.find(item=>item.id===id),v=row?.values
    if(!row||!v||v.disk_id!==cmd.diskId||v.server_id!==cmd.serverId||v.created_at!==cmd.createdAt||v.expired_at!==cmd.expires)
      throw new Error('备份或来源磁盘已变化，请刷新列表')
    if(cmd.type!=='renew'&&!backupActions(row)[cmd.type])throw new Error('备份或磁盘状态已变化，请刷新列表')
    return row
  }
  const row=await current()
  if(cmd.type==='renew'){
    if(!site)throw new Error('请登录 VMRack 官网后续费')
    return renew(keys.region,row,cmd.days,site,signal,async(label,price)=>{verify();return confirm(label,price)},async()=>{await current()},verify)
  }
  if(!await confirm(targetLabel(row)))return {submitted:false}
  const latest=await current()
  if(cmd.type==='restore'){
    const {disk}=await resourceRequest(keys,'/v1/cloud/disks/'+cmd.diskId,signal,send)
    const live=record(disk),status=text(live.status)
    if(status!==row.values.disk_status||text(live.id)!==cmd.diskId||status!==latest.values.disk_status||text(live.disk_type)!==latest.values.disk_type||
      (status==='4'?(!validId(cmd.serverId)||text(live.server_id)!==cmd.serverId):!['','0'].includes(text(live.server_id))))
      throw new Error('来源磁盘状态或挂载实例已变化，请刷新列表后再恢复')
    verify()
    await resourceRequest(keys,base+'/'+id+'/restore',signal,send,'{}','POST')
  }else await resourceRequest(keys,base+'/'+id,signal,send,undefined,'DELETE')
  return {submitted:true}
}
