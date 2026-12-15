import {metalDetail} from './vmrackMetal'
import {backupRows} from './vmrackBackup'
import {isIP} from 'node:net'
import type {VmrackDetail,VmrackKeys,ServerWebPage} from '../shared/vmrack'
import type {ResourceRow} from '../shared/vmrackResources'
import {purchaseCatalog} from './vmrackPurchase'
import {validServerPassword} from '../shared/vmrackPurchase'
import {vmrackSites,collectPages,normalizeServer,resourceRequest,VmrackResponseError,VmrackBusinessError} from './vmrack'

const obj=(v:unknown):Record<string,unknown>=>v!==null&&typeof v==='object'&&!Array.isArray(v)?v as Record<string,unknown>:{}
const list=(v:unknown):unknown[]=>Array.isArray(v)?v:[]
const text=(v:unknown)=>typeof v==='string'?v.trim().slice(0,512):typeof v==='number'&&Number.isFinite(v)?String(v):''
const bool=(v:unknown)=>typeof v==='boolean'?v:undefined
function resourceId(v:unknown){
  if(typeof v!=='string'||!/^[1-9]\d{0,19}$/.test(v))throw new Error('VMRack 资源 ID 无效')
  return v
}
const webPaths:Record<ServerWebPage,string>={overview:'',ip:'/ip-address',disk:'/disk',snapshot:'/snapshots',ssh:'/ssh-keys'}
export function serverWebUrl(id:unknown,page:unknown,region:VmrackKeys['region']='la'){
  if(typeof page!=='string'||!Object.hasOwn(webPaths,page))throw new Error('无效的服务器页面')
  return vmrackSites(region).console+'/vps-hosting/'+resourceId(id)+webPaths[page as ServerWebPage]
}

export async function serverDetail(keys:VmrackKeys,rawId:unknown,signal:AbortSignal,send:typeof fetch=fetch):Promise<VmrackDetail>{
  const id=resourceId(rawId)
  const data=await resourceRequest(keys,'/v1/cloud/servers/'+id,signal,send)
  const row=obj(data.server)
  if(text(row.id)!==id)throw new Error('返回的服务器与当前实例不匹配，请刷新列表')
  const server=normalizeServer(row,keys.region),network=obj(row.network),traffic=obj(network.traffic)
  const ips:VmrackDetail['ips']=[]
  for(const key of ['public_ips','private_ips']){
    const seen=new Set<string>()
    for(const item of [...list(network[key]),...list(row[key])]){
      const ip=obj(item),address=text(ip.address??item)
      if(!isIP(address)||seen.has(address))continue
      seen.add(address)
      ips.push({address,private:key==='private_ips',main:key==='public_ips'&&address===server.address,nic:text(ip.interface_name),
        bandwidth:text(ip.bandwidth),line:text(ip.bandwidth_type_name),status:text(ip.status),expires:text(ip.expire_at)})
    }
  }
  const disks=list(row.disks).map(obj).filter(d=>text(d.id)).map(d=>({
    id:resourceId(text(d.id)),name:text(d.name),type:text(d.disk_type),size:text(d.size_gb),expires:text(d.expire_at),autoRenew:bool(d.auto_renew)
  }))
  const bytes=Number(traffic.used)
  return {...server,region:text(row.region_name),created:text(row.created_at),expires:text(row.expire_at),autoRenew:bool(row.auto_renew),
    cpu:text(row.cpu),memory:text(row.memory),systemDisk:text(row.system_disk_gb)||disks.find(d=>d.type==='1')?.size||'',os:text(row.os_name),
    bandwidth:text(network.bandwidth),line:text(network.bandwidth_type_name),bandwidthExpires:text(network.bandwidth_expire_at),
    traffic:{quota:text(traffic.quota),unit:text(traffic.unit),reset:text(traffic.reset_at),
      usedGB:text(traffic.used_gb)||(text(traffic.used)&&Number.isFinite(bytes)?String(+(bytes/1024**3).toFixed(3)):'')},disks,ips}
}

export async function serverRows(keys:VmrackKeys,rawId:unknown,kind:unknown,signal:AbortSignal,send:typeof fetch=fetch,metal=false):Promise<ResourceRow[]>{
  if(metal&&kind!=='logs')throw new Error('不支持的裸金属资源')
  const id=resourceId(rawId),base=(metal?'/v1/cloud/bare-metals/':'/v1/cloud/servers/')+id
  function project(item:unknown,fields:string[]){
    const row=obj(item)
    return {id:resourceId(text(row.id)),values:Object.fromEntries(fields.map(k=>[k,text(row[k])]))}
  }
  if(kind==='ssh'||kind==='firewall'){
    const path=kind==='ssh'?'/key-pairs?order=desc&sort=created_at':'/security-groups'
    const data=await resourceRequest(keys,base+path,signal,send)
    const rows=data.list??(String(data.total)==='0'?[]:null)
    if(!Array.isArray(rows)||rows.length>10000||(data.total!==undefined&&Number(data.total)!==rows.length))throw new Error('实例关联信息不完整')
    return rows.map(item=>project(item,['name','fingerprint','created_at','description']))
  }
  if(kind==='logs')return collectPages(offset=>resourceRequest(keys,base+'/action-logs?limit=100&offset='+offset+'&order=desc',signal,send),
    item=>project(item,['action','message','ip','trace_id','created_at']))
  if(kind==='backup')return backupRows(keys,signal,send,id)
  if(kind==='disk'){
    const path='/v1/cloud/disks?limit=100&offset='
    const rows=await collectPages(offset=>resourceRequest(keys,path+offset+'&order=desc&server_id='+id+'&sort=created_at',signal,send),item=>{
      const row=obj(item)
      const result=project(item,['name','status','disk_type','size_gb','expire_at','expired_at','created_at','remark','disk_id'])
      result.values.disk_name=text(obj(row.disk).name)
      result.values.auto_renew=String(bool(row.auto_renew)??'')
      result.values.server_id=text(row.server_id)
      return result
    })
    return rows.filter(r=>r.values.server_id===id)
  }
  throw new Error('不支持的服务器资源')
}

export async function serverCommand(keys:VmrackKeys,rawId:unknown,input:unknown,signal:AbortSignal,send:typeof fetch=fetch,metal=false){
  const path=(metal?'/v1/cloud/bare-metals/':'/v1/cloud/servers/')+resourceId(rawId),cmd=obj(input)
  if(metal&&(cmd.type==='firewall'||cmd.type==='bind'))throw new Error('不支持的裸金属操作')
  async function submit(suffix:string,body:object,method:'PUT'|'POST'='PUT'){
    await resourceRequest(keys,path+suffix,signal,send,JSON.stringify(body),method)
  }
  switch(cmd.type){
    case 'rename':
      if(typeof cmd.name!=='string'||!/^([\p{Script=Han}A-Za-z0-9_.-]){1,20}$/u.test(cmd.name))throw new Error('服务器名称格式不正确')
      return submit('/name',{name:cmd.name})
    case 'start': case 'stop': case 'reboot':
      return submit('/action',{action:{start:1,stop:2,reboot:3}[cmd.type]},'POST')
    case 'firewall':return submit('/security-group',{security_group_id:resourceId(cmd.group)})
    case 'bind':return submit('/key-pairs',{key_pair_id:resourceId(cmd.key)},'POST')
    case 'renew':
      if(typeof cmd.enabled!=='boolean')throw new Error('自动续费设置无效')
      return submit('/auto-renew',{auto_renew:cmd.enabled})
    default:throw new Error('不支持的服务器操作')
  }
}

type ReinstallSummary={server:string;image:string;login:string}
export async function reinstallServer(keys:VmrackKeys,rawId:unknown,input:unknown,
  confirm:(summary:ReinstallSummary)=>Promise<boolean>,verify:()=>void,signal:()=>AbortSignal,send:typeof fetch=fetch,metal=false){
  const id=resourceId(rawId),cmd=obj(input),imageId=cmd.imageId
  if(typeof imageId!=='string'||!imageId||imageId.length>256)throw new Error('请选择系统镜像')
  let password:{type:1;user:'root';password:string}|{type:2;user:'root';ssh_key:string}
  if(cmd.mode==='password'&&validServerPassword(cmd.password)&&cmd.keyId===undefined){
    password={type:1,user:'root',password:cmd.password}
  }else if(cmd.mode==='key'&&cmd.password===undefined){
    password={type:2,user:'root',ssh_key:resourceId(cmd.keyId)}
  }else throw new Error('请检查重装后的登录凭据')

  // Re-read the target and catalog in the main process. The confirmation must
  // describe the exact IDs sent to VMRack and must never include the password.
  const [server,images,options]=await Promise.all([
    metal?metalDetail(keys,id,signal(),send):serverDetail(keys,id,signal(),send),
    purchaseCatalog(keys,metal?'metalImages':'vpsImages',signal(),send),
    password.type===2?purchaseCatalog(keys,'keys',signal(),send):[]
  ])
  verify()
  const image=images.find(item=>item.value===imageId)
  if(!image)throw new Error('所选镜像已不可用，请重新选择')
  let login='自定义密码'
  if(password.type===2){
    const key=options.find(option=>option.value===password.ssh_key)
    if(!key)throw new Error('所选 SSH 密钥已不可用，请重新选择')
    login='SSH 密钥 '+key.label+' · '+key.value
  }
  if(!await confirm({server:[server.name,server.address,id].filter(Boolean).join(' · '),image:image.label+' · '+imageId,login}))return false
  verify()
  try{
    await resourceRequest(keys,(metal?'/v1/cloud/bare-metals/':'/v1/cloud/servers/')+id+'/reinstall',signal(),send,
      JSON.stringify({image_id:imageId,password}),'POST',password.type===1?password.password:undefined)
    return true
  }catch(e){
    if(e instanceof VmrackBusinessError)throw e
    throw new Error('未能确认重装结果，请先查看服务器状态和最近操作，避免重复提交。'+(e instanceof VmrackResponseError?e.message:''))
  }
}
