import {resourceTypes,relatedColumns,type ResourceKind,type ResourceRow} from '../shared/vmrackResources'
import type {VmrackKeys} from '../shared/vmrack'
import {collectPages,resourceRequest} from './vmrack'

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
export async function listResources(keys:VmrackKeys,input:unknown,relatedId:unknown,signal:AbortSignal,send:typeof fetch=fetch){
  const kind=kindOf(input),spec=resourceTypes[kind]
  let path='/v1/cloud/'+spec.path,columns:string[]=[...Object.keys(spec.columns),...Object.keys(spec.extra),'created_at']
  const related=relatedId!==undefined
  if(related){
    if(kind!=='firewall'&&kind!=='ssh')throw new Error('此资源不支持关联查询')
    path+='/'+idOf(relatedId)+(kind==='firewall'?'/rules':'/bindings')
    columns=Object.keys(relatedColumns[kind])
  }
  const normalize=(raw:unknown):ResourceRow=>{
    const row=record(raw),values:Record<string,string>={}
    for(const key of columns){
      if(key==='public_ips')values[key]=Array.isArray(row.public_ips)?row.public_ips.filter(ip=>typeof ip==='string').join(', '):''
      else if(key==='disk_name'||key==='instance_name')values[key]=text(record(row[key==='disk_name'?'disk':'instance']).name)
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
  return collectPages(offset=>resourceRequest(keys,path+'?limit=100&offset='+offset+'&order=asc&sort=created_at',signal,send),normalize)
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
