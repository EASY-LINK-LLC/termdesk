import {createHash,createHmac,randomUUID} from 'node:crypto'
import {isIP} from 'node:net'
import type {VmrackKeys,VmrackServer} from '../shared/vmrack'

export const vmrackDocument='vmrack-v1.json'
const endpoint='https://openapi-la.vmrack.net'
const listPath='/v1/cloud/servers'
const limit=100
const sha256=(value:string)=>createHash('sha256').update(value).digest('hex')
const hmac=(key:Buffer|string,value:string)=>createHmac('sha256',key).update(value).digest()

export function parseVmrackKeys(value:unknown):VmrackKeys {
  const keys=value as Partial<VmrackKeys>|null
  if(keys?.region!=='la'||typeof keys.accessKey!=='string'||!/^[-A-Za-z0-9_]{1,128}$/.test(keys.accessKey)
    ||typeof keys.secretKey!=='string'||!/^\S{1,512}$/.test(keys.secretKey))throw new Error('请检查地域、Access Key ID 和 Secret Key')
  return {region:keys.region,accessKey:keys.accessKey,secretKey:keys.secretKey}
}
interface Profile extends VmrackKeys { revision:string; alias?:string }
// Newly saved credentials are returned first after a successful connection.
interface SavedAccounts { version:2; revision:string; accounts:Profile[] }
const validRevision=(value:unknown):value is string=>typeof value==='string'&&/^[-a-f0-9]{36}$/.test(value)
function aliasOf(value:unknown) {
  if(value===undefined)return ''
  if(typeof value!=='string'||value.length>64)throw new Error('账号备注无效')
  return value.trim()
}
function readProfile(value:Profile):Profile {
  if(!validRevision(value?.revision))throw new Error('VMRack 连接记录无效')
  return {...parseVmrackKeys(value),alias:aliasOf(value.alias),revision:value.revision}
}
export function readVmrackRecord(text:string|undefined):SavedAccounts {
  const value=text===undefined?null:JSON.parse(text)
  if(value===null)return {version:2,revision:'',accounts:[]}
  if(value.version===undefined){
    const legacy=readProfile(value)
    return {version:2,revision:legacy.revision,accounts:[legacy]}
  }
  if(value.version!==2||!validRevision(value.revision)||!Array.isArray(value.accounts))throw new Error('VMRack 账号列表无效')
  const accounts:Profile[]=value.accounts.map(readProfile)
  if(new Set(accounts.map(a=>a.revision)).size!==accounts.length||new Set(accounts.map(a=>a.accessKey)).size!==accounts.length)
    throw new Error('VMRack 账号记录重复')
  return {version:2,revision:value.revision,accounts}
}
export function makeProfile(input:unknown,saved:SavedAccounts):Profile {
  const keys=parseVmrackKeys(input)
  const previous=saved.accounts.find(a=>a.region===keys.region&&a.accessKey===keys.accessKey)
  const alias=aliasOf((input as Profile).alias)||previous?.alias
  return {...keys,alias,revision:previous?.revision??randomUUID()}
}
export function savedProfile(saved:SavedAccounts,id:unknown):Profile {
  const profile=saved.accounts.find(account=>account.revision===id)
  if(!profile)throw new Error('找不到已保存的 VMRack 账号')
  return profile
}
export function saveAccount(saved:SavedAccounts,profile:Profile):SavedAccounts {
  const others=saved.accounts.filter(account=>account.revision!==profile.revision)
  return {version:2,revision:randomUUID(),accounts:[profile,...others]}
}
export function removeAccount(saved:SavedAccounts,id:unknown):SavedAccounts {
  const target=savedProfile(saved,id)
  return {version:2,revision:randomUUID(),accounts:saved.accounts.filter(account=>account!==target)}
}
export function connectionInfo(profile:Profile) {
  const masked=profile.accessKey.slice(0,3)+'••••'+profile.accessKey.slice(-3)
  return {revision:profile.revision,region:profile.region,alias:profile.alias??'',maskedAccessKey:masked,account:profile.alias?profile.alias+' · '+masked:masked}
}
export function accountInfo(saved:SavedAccounts) {
  return {revision:saved.revision,accounts:saved.accounts.map(connectionInfo)}
}
export function signList(keys:VmrackKeys,offset:number,now=new Date()) {
  const url=new URL(listPath,endpoint)
  url.search=new URLSearchParams({limit:String(limit),offset:String(offset),order:'asc',sort:'created_at'}).toString()
  const date=now.toISOString().replace(/[-:]/g,'').replace(/\.\d{3}/,'')
  const day=date.slice(0,8), scope=[day,keys.region,'v3','vm4_request'].join('/')
  const empty=sha256(''), signed='host;x-vm-content-sha256;x-vm-date'
  const canonical=['GET',url.pathname,url.search.slice(1),'host:'+url.host,'x-vm-content-sha256:'+empty,'x-vm-date:'+date,'',signed,empty].join('\n')
  const key=hmac(hmac(hmac(hmac('VM4'+keys.secretKey,day),keys.region),'v3'),'vm4_request')
  const signature=hmac(key,['VM4-HMAC-SHA256',date,scope,sha256(canonical)].join('\n')).toString('hex')
  return {url,headers:{'x-vm-date':date,'x-vm-content-sha256':empty,Authorization:'VM4-HMAC-SHA256 Credential='+keys.accessKey+'/'+scope+', SignedHeaders='+signed+', Signature='+signature}}
}
const record=(value:unknown):Record<string,unknown>=>typeof value==='object'&&value!==null&&!Array.isArray(value)?value as Record<string,unknown>:{}
const label=(value:unknown)=>typeof value==='string'?value.trim().slice(0,256):''
function normalize(value:unknown):VmrackServer {
  const row=record(value), raw=row.id
  if(!(typeof raw==='string'&&raw.trim()!=='')&&!(typeof raw==='number'&&Number.isSafeInteger(raw)&&raw>0))
    throw new Error('平台实例 ID 无效，大整数 ID 需以字符串返回')
  const network=record(row.network)
  const entries=Array.isArray(network.public_ips)?network.public_ips.map(record).filter(ip=>isIP(label(ip.address))):[]
  const main=entries.find(ip=>ip.is_main===true)
  const addresses=Array.isArray(row.public_ips)?row.public_ips.map(label):[]
  const address=label(main?.address)||addresses.find(ip=>isIP(ip))||label(entries[0]?.address)
  // Deterministic local UUID keeps a refreshed or concurrently imported instance linked.
  const hex=sha256('vmrack/la/'+raw)
  const id=[hex.slice(0,8),hex.slice(8,12),'8'+hex.slice(13,16),'a'+hex.slice(17,20),hex.slice(20,32)].join('-')
  return {id,name:label(row.name)||String(raw),address,
    imageId:label(row.image_id),status:Number(row.status)||0}
}
async function pageJson(response:Response) {
  const status=['HTTP',response.status,response.statusText].filter(Boolean).join(' ')
  const reader=response.body?.getReader()
  if(!reader)throw new Error(response.ok?status+' · 空响应':status)
  const chunks:Uint8Array[]=[]
  let size=0
  try {
    for(;;){
      const {done,value}=await reader.read()
      if(done)break
      size+=value.byteLength
      if(size>4*1024*1024){await reader.cancel();throw new Error(status+' · 单页响应超过 4 MiB')}
      chunks.push(value)
    }
  }finally{reader.releaseLock()}
  const body=Buffer.concat(chunks).toString('utf8').trim()
  const responseError=()=>new Error(body?status+'\n'+body:status)
  if(!response.ok)throw responseError()
  let envelope:Record<string,unknown>
  try{
    // Some responses encode 64-bit image IDs as JSON numbers. Preserve the wire digits.
    envelope=record(JSON.parse(body,(key,value,context?:{source:string})=>
      key==='image_id'&&typeof value==='number'?context?.source??(Number.isSafeInteger(value)?String(value):''):value))
  }catch{throw responseError()}
  if(!Object.hasOwn(envelope,'code')){
    if(Array.isArray(envelope.list)||Object.hasOwn(envelope,'total'))return envelope
    throw responseError()
  }
  if(envelope.code!==12156200)throw responseError()
  return record(envelope.data)
}
export async function listVmrack(keys:VmrackKeys,signal:AbortSignal,send:typeof fetch=fetch) {
  const servers=new Map<string,VmrackServer>()
  for(let offset=0;offset<10000;){
    signal.throwIfAborted()
    const {url,headers}=signList(keys,offset)
    let response:Response
    try{response=await send(url,{headers,redirect:'error',signal})}
    catch(error){
      signal.throwIfAborted()
      if(error instanceof Error&&error.cause instanceof Error)
        throw new Error(error.message+' · '+error.cause.message)
      throw error
    }
    const data=await pageJson(response)
    const total=typeof data.total==='number'||typeof data.total==='string'&&/^\d+$/.test(data.total)?Number(data.total):NaN
    const rows=data.list??(total===0?[]:null)
    const hasTotal=data.total!==undefined
    if(!Array.isArray(rows)||(hasTotal&&(!Number.isSafeInteger(total)||total<0||total>10000))||rows.length>limit)
      throw new Error('平台实例列表分页格式无效或超过 10000 台')
    for(const value of rows){
      const server=normalize(value)
      if(servers.has(server.id))throw new Error('平台分页数据已变化，请重新刷新')
      servers.set(server.id,server)
    }
    offset+=rows.length
    if(hasTotal?offset===total:rows.length<limit)return [...servers.values()]
    if(!rows.length||offset>total)break
  }
  throw new Error('平台分页结果不完整，请重新刷新')
}
