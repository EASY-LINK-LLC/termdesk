import type {BrowserWindow} from 'electron'
import {withVmrackLogin,type WebFetch} from './vmrackWebSession'
import type {VmrackKeys} from '../shared/vmrack'
import {serverDetail} from './vmrackDetail'
import {vmrackSites} from './vmrack'

type Result='submitted'|'cancelled'|'enabled'

async function webRequest(send:WebFetch,signal:AbortSignal,id:string,region:VmrackKeys['region'],write=false){
  const compute=vmrackSites(region).api+'/v1/compute/instance/'
  const path=write?'vpc_create_status':'info?instance_id='+id
  const response=await send(compute+path,{
    credentials:'include',redirect:'error',cache:'no-store',signal:AbortSignal.any([signal,AbortSignal.timeout(30000)]),
    method:write?'PUT':'GET',headers:{'Content-Type':'application/json','Accept-Language':'zh-CN'},
    ...(write?{body:JSON.stringify({instance_id:id,create_private_ip:true})}:{})
  })
  if(!response.ok)throw new Error('HTTP '+response.status)
  const result=JSON.parse(await response.text(),(key,value,context?:{source:string})=>
    key==='instance_id'&&typeof value==='number'?context?.source??(Number.isSafeInteger(value)?String(value):''):value)
  if(String(result?.code)!=='12156200')throw new Error('VMRack 请求失败')
  return result.data
}

export async function requestPrivateIp(id:string,send:WebFetch,signal:AbortSignal,verify:()=>void,region:VmrackKeys['region']='la'):Promise<Result>{
  if(!/^[1-9]\d{0,19}$/.test(id))throw new Error('服务器 ID 无效')
  // Only the official session may authorize this PUT. Do not forward the
  // instance info response (which can contain credentials) or raw errors.
  const data=await webRequest(send,signal,id,region).catch(()=>{throw new Error('无法核实当前实例，请检查网络和 VMRack 登录账号')})
  const info=data?.info??data
  if(String(info?.instance_id)!==id)throw new Error('登录账号与当前实例不匹配，未启用内网 IP')
  if(info.create_private_ip===true)return 'enabled'
  if(info.is_support_multi_ip!==true)throw new Error('当前实例不支持添加内网 IP')
  verify()
  signal.throwIfAborted()
  try{await webRequest(send,signal,id,region,true)}
  catch{throw new Error('未能确认内网 IP 启用结果，请刷新服务器详情后再操作')}
  return 'submitted'
}

export async function enablePrivateIp(parent:BrowserWindow,keys:VmrackKeys,id:string,signal:AbortSignal,verify:()=>void):Promise<Result>{
  return await withVmrackLogin<Result>(parent,keys.region,signal,async send=>{
    verify()
    const detail=await serverDetail(keys,id,AbortSignal.any([signal,AbortSignal.timeout(30000)]))
    verify()
    if(detail.ips.some(ip=>ip.private))return 'enabled'
    if(detail.status!==1)throw new Error('请先启动服务器，再启用内网 IP')
    return await requestPrivateIp(id,send,signal,verify,keys.region)
  })??'cancelled'
}
