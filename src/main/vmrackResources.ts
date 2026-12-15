import {displayResourceField,diskAttachment,resourceTypes,relatedColumns,type ResourceKind,type ResourceRow} from '../shared/vmrackResources'
import type {VmrackKeys} from '../shared/vmrack'
import {metalAddresses} from './vmrackMetal'
import {backupRows} from './vmrackBackup'
import {collectPages,resourceRequest} from './vmrack'
import {ruleErrors} from '../shared/vmrackFirewall'

function kindOf(value:unknown):ResourceKind{
  if(typeof value!=='string'||!Object.hasOwn(resourceTypes,value))throw new Error('不支持的 VMRack 资源')
  return value as ResourceKind
}
function idOf(value:unknown){
  if(typeof value!=='string'||!/^[a-zA-Z0-9_-]{1,128}$/.test(value))throw new Error('平台资源 ID 无效')
  return value
}
const record=(v:unknown):Record<string,unknown>=>v!==null&&typeof v==='object'&&!Array.isArray(v)?v as Record<string,unknown>:{}
const text=(v:unknown)=>typeof v==='string'?v:typeof v==='number'&&Number.isFinite(v)?String(v):''
function firewallId(value:unknown){
  if(typeof value!=='string'||!/^[1-9]\d{0,19}$/.test(value))throw new Error('防火墙资源 ID 无效')
  return value
}
const groupPath=(id:unknown)=>'/v1/cloud/security-groups/'+firewallId(id)

export async function firewallDetail(keys:VmrackKeys,id:unknown,signal:AbortSignal,send:typeof fetch=fetch):Promise<ResourceRow>{
  const data=await resourceRequest(keys,groupPath(id),signal,send)
  const group=record(data.security_group)
  if(firewallId(group.id)!==id)throw new Error('返回的安全组 ID 不匹配')
  return {id,values:{name:text(group.name),description:text(group.description),created_at:text(group.created_at)}}
}
export async function firewallBindings(keys:VmrackKeys,id:unknown,signal:AbortSignal,send:typeof fetch=fetch):Promise<ResourceRow[]>{
  const data=await resourceRequest(keys,groupPath(id)+'/bindings?order=desc&sort=created_at',signal,send)
  const list=data.list??(String(data.total)==='0'?[]:null)
  if(!Array.isArray(list)||list.length>10000||(data.total!==undefined&&String(data.total)!==String(list.length)))
    throw new Error('安全组绑定关系不完整，请刷新')
  const seen=new Set<string>()
  return list.map(raw=>{
    const row=record(raw),resourceId=firewallId(row.resource_id)
    if(seen.has(resourceId)||row.security_group_id!=null&&row.security_group_id!==id)throw new Error('安全组绑定关系异常，请刷新')
    seen.add(resourceId)
    return {id:resourceId,values:{resource_name:text(row.resource_name),resource_type:text(row.resource_type),
      region_name:text(row.region_name),linked_at:text(row.linked_at??row.bound_at??row.created_at)}}
  })
}
export async function firewallCommand(keys:VmrackKeys,id:unknown,input:unknown,signal:AbortSignal,send:typeof fetch=fetch){
  const path=groupPath(id),command=record(input)
  if(command.type==='unbind'||command.type==='delete'){
    if(command.type==='unbind'&&command.resourceType!=='1')throw new Error('仅支持解绑 VPS 云服务器')
    const target=firewallId(command.id)
    const suffix=command.type==='unbind'?'/bindings/'+target+'?resource_type=1':'/rules/'+target
    await resourceRequest(keys,path+suffix,signal,send,undefined,'DELETE')
    return
  }
  if(command.type!=='create'&&command.type!=='update')throw new Error('不支持的防火墙操作')
  const {direction,protocol,port_range,cidr,description}=record(command.rule)
  if((direction!=='1'&&direction!=='2')||typeof protocol!=='string'||typeof port_range!=='string'||typeof cidr!=='string'||typeof description!=='string')
    throw new Error('防火墙规则格式无效')
  const error=Object.values(ruleErrors({direction,protocol,port_range,cidr,description}))[0]
  if(error)throw new Error(error)
  const body=JSON.stringify({direction:Number(direction),protocol:Number(protocol),port_range,cidr,action:1,description})
  const create=command.type==='create'
  await resourceRequest(keys,path+'/rules'+(create?'':'/'+firewallId(command.id)),signal,send,body,create?'POST':'PUT')
}
export async function listResources(keys:VmrackKeys,input:unknown,relatedId:unknown,signal:AbortSignal,send:typeof fetch=fetch){
  const kind=kindOf(input),spec=resourceTypes[kind]
  let path='/v1/cloud/'+spec.path,columns:string[]=[...Object.keys(spec.columns),...Object.keys(spec.extra),'created_at']
  const related=relatedId!==undefined
  if(related&&kind==='snapshot'){
    if(!validId(relatedId))throw new Error('来源硬盘 ID 无效')
  }else if(related){
    if(kind!=='firewall'&&kind!=='ssh')throw new Error('此资源不支持关联查询')
    path=kind==='firewall'?groupPath(relatedId)+'/rules':path+'/'+idOf(relatedId)+'/bindings'
    columns=Object.keys(relatedColumns[kind])
  }
  if(kind==='backup')return backupRows(keys,signal,send)
  const normalize=(raw:unknown):ResourceRow=>{
    const row=record(raw),values:Record<string,string>={}
    if(related&&kind==='firewall'){
      firewallId(row.id)
      if(row.security_group_id!=null&&row.security_group_id!==relatedId)throw new Error('规则所属安全组不匹配')
    }
    for(const key of columns){
      if(key==='auto_renew')values[key]=typeof row[key]==='boolean'?String(row[key]):''
      else if(key==='public_ips')values[key]=metalAddresses(row.public_ips).join(', ')
      else values[key]=text(row[key])
    }
    return {id:idOf(row[related&&kind==='ssh'?'resource_id':'id']),values}
  }
  if(related&&kind==='ssh'){
    const data=await resourceRequest(keys,path+'?order=asc&sort=created_at',signal,send)
    const list=data.list??(String(data.total)==='0'?[]:null)
    if(!Array.isArray(list)||list.length>10000||(data.total!==undefined&&String(data.total)!==String(list.length)))throw new Error('密钥绑定关系不完整，请刷新')
    return list.map(normalize)
  }
  const query=kind==='snapshot'&&related?'?disk_id='+relatedId+'&':'?'
  const rows=await collectPages(offset=>resourceRequest(keys,path+query+'limit=100&offset='+offset+'&order=asc&sort=created_at',signal,send),normalize)
  return kind==='snapshot'&&related?rows.filter(row=>row.values.disk_id===relatedId):rows
}
const validId=(v:unknown):v is string=>typeof v==='string'&&/^[1-9]\d{0,19}$/.test(v)
export interface SnapshotTarget {id:string;name:string;time:string;diskId:string;serverId?:string}
export async function snapshotCommand(keys:VmrackKeys,id:unknown,input:unknown,confirm:(target:SnapshotTarget)=>Promise<boolean>,
  verify:()=>void,signal:()=>AbortSignal,send:typeof fetch=fetch){
  const {type,diskId,serverId}=record(input)
  if(!validId(id)||!validId(diskId)||(type!=='rollback'&&type!=='delete')||(type==='rollback'&&!validId(serverId)))
    throw new Error('快照操作或资源 ID 无效')
  const rollback=type==='rollback'
  const rows=await listResources(keys,'snapshot',diskId,signal(),send)
  verify()
  const snapshot=rows.find(row=>row.id===id)?.values
  if(!snapshot||snapshot.status!=='1')throw new Error('快照不存在或状态已变化，请刷新列表')
  const time=displayResourceField('snapshot','created_at',snapshot.created_at)
  if(!await confirm({id,name:snapshot.name||'未命名',time,diskId,serverId:rollback?String(serverId):undefined}))return false
  verify()
  const path='/v1/cloud/snapshots/'+id
  if(rollback){
    // Rollback only takes a snapshot ID. Recheck the source disk and its current owner after confirmation.
    const disk=record((await resourceRequest(keys,'/v1/cloud/disks/'+diskId,signal(),send)).disk)
    verify()
    if(text(disk.id)!==diskId||text(disk.server_id)!==serverId||text(disk.disk_type)!=='1'||text(disk.status)!=='4')
      throw new Error('系统盘状态或所属实例已变化，请刷新后重试')
    if(Number(snapshot.expire_at)>0&&Number(snapshot.expire_at)*1000<=Date.now())throw new Error('快照已过期，请刷新列表')
    await resourceRequest(keys,path+'/rollback',signal(),send,'{}','POST')
  }else await resourceRequest(keys,path,signal(),send,undefined,'DELETE')
  return true
}

// Recheck the current attachment before detaching: the DELETE endpoint has no server parameter.
export async function diskCommand(keys:VmrackKeys,rawId:unknown,input:unknown,signal:AbortSignal,send:typeof fetch=fetch,verify=()=>{}){
  const cmd=record(input)
  if(!validId(rawId))throw new Error('云硬盘 ID 无效')
  if(cmd.type==='attach'||cmd.type==='detach'){
    if(!validId(cmd.serverId))throw new Error('挂载实例 ID 无效')
  }else if(cmd.type!=='autoRenew'||typeof cmd.enabled!=='boolean')throw new Error('云硬盘操作无效')
  const path='/v1/cloud/disks/'+rawId
  const disk=record((await resourceRequest(keys,path,signal,send)).disk)
  if(text(disk.id)!==rawId||text(disk.disk_type)!=='2')throw new Error('请刷新列表并选择数据盘')
  verify()
  if(cmd.type==='autoRenew'){
    if(typeof disk.auto_renew!=='boolean'||disk.auto_renew===cmd.enabled)throw new Error('自动续费状态已变化，请刷新列表')
    await resourceRequest(keys,path+'/auto-renew',signal,send,JSON.stringify({auto_renew:cmd.enabled}))
    return
  }
  const values={disk_type:text(disk.disk_type),server_id:text(disk.server_id),status:text(disk.status)}
  if(diskAttachment(values)!==cmd.type||cmd.type==='detach'&&values.server_id!==cmd.serverId)
    throw new Error('云硬盘状态或挂载实例已变化，请刷新列表后重试')
  if(cmd.type==='attach')await resourceRequest(keys,path+'/attach',signal,send,JSON.stringify({server_id:cmd.serverId}),'POST')
  else await resourceRequest(keys,path+'/attachment',signal,send,undefined,'DELETE')
}

export async function editResource(keys:VmrackKeys,input:unknown,rawId:unknown,edit:unknown,signal:AbortSignal,send:typeof fetch=fetch){
  const kind=kindOf(input),id=idOf(rawId),fields=record(edit)
  if(typeof fields.value!=='string')throw new Error('请输入名称或备注')
  const value=fields.value.trim()
  if((kind==='metal'||kind==='disk')&&!/^[\p{Script=Han}A-Za-z0-9_.-]{1,20}$/u.test(value))throw new Error('名称限 1 至 20 个汉字、字母、数字、点、下划线或短横线')
  if(!value&&kind!=='backup')throw new Error('请输入资源名称')
  if((kind==='backup'||kind==='firewall')&&[...value].length>20)throw new Error('名称或备注最多 20 个字符')
  const body:Record<string,string>=kind==='backup'?{remark:value}:{name:value}
  if(kind==='firewall'&&typeof fields.description==='string')body.description=fields.description
  const path='/v1/cloud/'+resourceTypes[kind].path+'/'+id+(kind==='metal'||kind==='disk'?'/name':'')
  await resourceRequest(keys,path,signal,send,JSON.stringify(body))
}

export async function createResource(keys:VmrackKeys,input:unknown,raw:unknown,signal:AbortSignal,send:typeof fetch=fetch){
  if(input!=='ssh'&&input!=='firewall')throw new Error('此资源不支持创建')
  const fields=record(raw),name=text(fields.name).trim(),max=input==='ssh'?64:20
  if(!name||[...name].length>max)throw new Error('名称须为 1 至 '+max+' 个字符')
  const body:Record<string,string>={name}
  if(input==='ssh'){
    const key=text(fields.publicKey).trim()
    if(key.length>32768||!(/^(?:ssh-(?:rsa|ed25519|dss)|ecdsa-sha2-nistp(?:256|384|521)|sk-(?:ssh-ed25519|ecdsa-sha2-nistp256)@openssh\.com) [A-Za-z0-9+/]+={0,2}(?: [^\r\n]*)?$/.test(key)))throw new Error('请输入单行 OpenSSH 公钥')
    body.public_key=key
  }else if(typeof fields.description==='string')body.description=fields.description
  await resourceRequest(keys,'/v1/cloud/'+resourceTypes[input].path,signal,send,JSON.stringify(body),'POST')
}
