import {isIPv4} from 'node:net'
import type {MetalDetail,MetalIp,MetalWebAction,MetalWebResult,VmrackKeys} from '../shared/vmrack'
import {metalHardware,readMetalConfiguration} from '../shared/vmrackMetalHardware'
import {collectPages,resourceRequest,vmrackSites} from './vmrack'
import type {WebFetch} from './vmrackWebSession'

const obj=(v:unknown):Record<string,unknown>=>v&&typeof v==='object'&&!Array.isArray(v)?v as Record<string,unknown>:{}
const text=(v:unknown)=>typeof v==='string'?v.trim().slice(0,2048):typeof v==='number'&&Number.isSafeInteger(v)?String(v):''
const list=(v:unknown)=>Array.isArray(v)?v.map(obj):[]
function validId(v:unknown):v is string{return typeof v==='string'&&/^[1-9]\d{0,19}$/.test(v)}
export function metalId(v:unknown){
  if(!validId(v))throw new Error('裸金属资源 ID 无效')
  return v
}
export function metalUrl(raw:unknown,page:unknown,region:VmrackKeys['region']='la'){
  const sites=vmrackSites(region)
  const base=sites.console+'/dedicated-servers/'+metalId(raw)
  if(page==='guide')return sites.website+'/zh-CN/docs/dedicated/ip-change-guide'
  if(page==='overview'||page==='ip'||page==='logs')return base+{overview:'',ip:'/ip-address',logs:'/latest-actions'}[page]
  throw new Error('不支持的裸金属页面')
}
export function metalAddresses(raw:unknown):string[]{
  return Array.isArray(raw)?[...new Set(raw.map(text).filter(isIPv4))]:[]
}
export async function metalDetail(keys:VmrackKeys,raw:unknown,signal:AbortSignal,send:typeof fetch=fetch):Promise<MetalDetail>{
  const id=metalId(raw)
  const row=obj((await resourceRequest(keys,'/v1/cloud/bare-metals/'+id,signal,send)).server)
  if(text(row.id)!==id)throw new Error('返回的裸金属实例不匹配，请刷新列表')
  const addresses=metalAddresses(row.public_ips)
  return {serverId:id,name:text(row.name)||id,status:Number(row.status)||0,region:text(row.region_name),regionId:text(row.region_id),
    spec:text(row.spec_name),os:text(row.os),created:text(row.created_at),expires:text(row.expire_at),
    autoRenew:typeof row.auto_renew==='boolean'?row.auto_renew:undefined,addresses,address:addresses[0]||'',
    lineId:text(row.bandwidth_type_id),bandwidth:text(row.bandwidth),hardware:metalHardware(readMetalConfiguration(row))}
}
function group(row:Record<string,unknown>):MetalIp['group']{
  if(row.is_main===true||text(row.ip_is_main)==='2')return 'base'
  if(row.is_main===false||text(row.ip_is_main)==='1')return 'extra'
  return 'unknown'
}
export async function metalIps(keys:VmrackKeys,raw:unknown,signal:AbortSignal,send:typeof fetch=fetch):Promise<MetalIp[]>{
  const id=metalId(raw)
  const rows=await collectPages(offset=>resourceRequest(keys,'/v1/cloud/ips?limit=100&offset='+offset+'&order=asc&server_id='+id+'&sort=created_at',signal,send),item=>{
    const row=obj(item)
    return {id:metalId(text(row.id)),server:text(row.server_id),type:text(row.resource_type),address:text(row.address),
      status:text(row.status),expires:text(row.expire_at),group:group(row)}
  })
  return rows.filter(r=>r.type==='2'&&r.server===id&&isIPv4(r.address)).map(({server,type,...ip})=>ip)
}

async function web(region:VmrackKeys['region'],send:WebFetch,path:string,signal:AbortSignal,body?:object){
  try{
    signal.throwIfAborted()
    const response=await send(vmrackSites(region).api+'/v1/'+path,{credentials:'include',redirect:'error',cache:'no-store',
      method:body?'POST':'GET',headers:{'Content-Type':'application/json','Accept-Language':'zh-CN'},
      signal:AbortSignal.any([signal,AbortSignal.timeout(30000)]),body:body?JSON.stringify(body):undefined})
    if(!response.ok)throw Error()
    const payload=JSON.parse(await response.text(),(key,value,ctx?:{source:string})=>
      typeof value==='number'&&(key==='id'||key.endsWith('_id')||key==='bandwidth_type'||key==='price')?ctx?.source??text(value):value)
    if(String(payload?.code)!=='12156200')throw Error()
    return obj(payload.data)
  }catch{throw new Error('官网请求失败，请检查网络和 VMRack 登录账号')}
}
export async function metalLimits(detail:MetalDetail,signal:AbortSignal,send:typeof fetch=fetch,region:VmrackKeys['region']='la'){
  const data=await web(region,(url,init)=>send(url,{...init,headers:undefined,credentials:'omit'}),'product/product/baremetal/bandwidth/list',signal)
  const lines=list(data.list).filter(r=>text(r.bandwidth_type_id)===detail.lineId&&(!detail.regionId||text(r.region_id)===detail.regionId))
  if(lines.length!==1)throw new Error('未找到当前区域和线路的带宽升级规格')
  const {bandwidth_min:min,bandwidth_max:max,bandwidth_step:step}=lines[0]
  const limits={min:Number(min),max:Number(max),step:Number(step)}
  if(!Object.values(limits).every(Number.isSafeInteger)||limits.step<=0||limits.min<0||limits.max<=limits.min)throw new Error('带宽升级规格无效')
  return limits
}
export function parseMetalAction(input:unknown):MetalWebAction{
  const {type,ipId,address,lineId,current,bandwidth}=obj(input)
  if(type==='groups'||type==='logs')return {type}
  if(type==='delete'&&validId(ipId)&&typeof address==='string'&&isIPv4(address))return {type,ipId,address}
  if(type==='upgrade'&&validId(lineId)&&validId(current)&&validId(bandwidth)&&Number.isSafeInteger(Number(bandwidth))&&Number(bandwidth)>Number(current))
    return {type,lineId,current,bandwidth}
  throw new Error('裸金属操作参数无效')
}
type Confirm=(target:string,price?:string)=>Promise<boolean>
export async function metalWebAction(keys:VmrackKeys,id:string,cmd:MetalWebAction,signal:AbortSignal,sendWeb:WebFetch,
  confirm:Confirm,verify:()=>void,send:typeof fetch=fetch):Promise<MetalWebResult|null>{
  metalId(id)
  const deadline=()=>AbortSignal.any([signal,AbortSignal.timeout(30000)])
  async function current(){
    verify()
    const [detail,data]=await Promise.all([metalDetail(keys,id,deadline(),send),web(keys.region,sendWeb,'baremetal/instance?server_id='+id,signal)])
    verify()
    const info=obj(data.info)
    if(text(info.id)!==id)throw new Error('官网登录账号与当前裸金属不匹配')
    return {detail,info}
  }
  const {detail,info}=await current()
  const target=detail.name+' · '+id
  if(cmd.type==='logs'){
    const rows=await collectPages(offset=>web(keys.region,sendWeb,'compute/instance/action_log?instance_type=2&instance_id='+id+'&limit=100&offset='+offset+'&order=desc&sort=created_at',signal),item=>{
      const r=obj(item)
      if(r.instance_id!=null&&text(r.instance_id)!==id)throw new Error('操作日志实例不匹配')
      return {id:metalId(text(r.id)),values:{action:text(r.action_type),message:text(r.content),ip:text(r.ip),trace_id:text(r.req_id),created_at:text(r.created_at)}}
    })
    return {type:'logs',rows}
  }
  if(cmd.type==='upgrade'){
    const {lineId,current:before,bandwidth}=cmd
    function check(d:MetalDetail,i:Record<string,unknown>){
      if(d.lineId!==lineId||d.bandwidth!==before||text(i.bandwidth_type)!==lineId||text(i.bandwidth)!==before)
        throw new Error('裸金属带宽或线路已变化，请刷新详情')
    }
    check(detail,info)
    const {min,max,step}=await metalLimits(detail,deadline(),send,keys.region)
    const n=Number(bandwidth)
    if(n<min||n>max||(n-min)%step!==0||n<=Number(before))throw new Error('请选择有效的升级带宽')
    const base={instance_id:id,type:2,bandwidth_id:lineId,bandwidth:n,use_eb_amount:0}
    async function price(){
      const data=await web(keys.region,sendWeb,'product/price/upgrade/baremetal',signal,base)
      const amount=text(obj(data.upgrade_price).price)
      if(!/^\d{1,19}$/.test(amount))throw new Error('平台未返回有效的带宽升级报价')
      return amount
    }
    const amount=await price()
    verify()
    if(!await confirm(target+'\n带宽  '+before+' → '+bandwidth+' Mbps',amount))return null
    const fresh=await current()
    check(fresh.detail,fresh.info)
    if(await price()!==amount)throw new Error('带宽报价已变化，未下单，请重新询价')
    verify()
    try{
      const order=await web(keys.region,sendWeb,'product/order/upgrade/baremetal',signal,{...base,price:amount,pay_channel:1})
      const orderId=text(order.id)
      if(!validId(orderId))throw Error()
      return {type:'ordered',orderId,payment:text(order.pay_init_status)}
    }catch{throw new Error('未能确认升级结果，请先在官网核对订单，避免重复扣款')}
  }
  async function classified(record:Record<string,unknown>){
    const ips=await metalIps(keys,id,deadline(),send)
    const network=list(record.network_info)
    return ips.map(ip=>{
      const match=network.filter(r=>text(r.address)===ip.address&&(!r.id||text(r.id)===ip.id))
      const row=match.length===1?match[0]:undefined
      return {...ip,group:row&&!row.is_abuse?group(row):'unknown' as const}
    })
  }
  const ips=await classified(info)
  if(cmd.type==='groups')return {type:'groups',ips}
  if(cmd.type!=='delete')throw new Error('不支持的裸金属操作')
  const {ipId,address}=cmd
  function canDelete(rows:MetalIp[]){
    const matches=rows.filter(ip=>ip.address===address)
    if(matches.length!==1||matches[0].id!==ipId||matches[0].group!=='extra'||matches[0].status!=='2')
      throw new Error('无法核实该地址为当前实例使用中的附加 IP，请刷新列表')
    if(!rows.some(ip=>ip.address!==address&&ip.status==='2'))throw new Error('不能删除最后一个使用中的公网 IP')
  }
  canDelete(ips)
  verify()
  if(!await confirm(target+'\n附加 IPv4  '+address))return null
  canDelete(await classified((await current()).info))
  verify()
  await resourceRequest(keys,'/v1/cloud/ips/'+metalId(ipId),deadline(),send,undefined,'DELETE')
  return {type:'deleted'}
}
