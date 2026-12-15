import {createHash,createHmac,randomUUID} from 'node:crypto'
import {isIP} from 'node:net'
import {vmrackDev,type VmrackRegion,type VmrackKeys,type VmrackServer,type VmrackUserInfo,type VmrackAccountSummary} from '../shared/vmrack'

export const vmrackDocument='vmrack-v1.json'
const production={openapi:'https://openapi-la.vmrack.net',api:'https://api.vmrack.net',sso:'https://sso.vmrack.net',console:'https://console.vmrack.net',website:'https://www.vmrack.net'}
export function vmrackSites(region:VmrackRegion){
  if(region==='la')return production
  if(vmrackDev&&region==='la-test')return {
    openapi:'http://openapi-la.global.test.com',api:'http://api.global.test.com',sso:'http://sso.global.test.com',
    console:'http://console.global.test.com',website:'http://www.global.test.com'
  }
  throw new Error('当前版本不支持该 VMRack 环境')
}
export const vmrackAccountKey=({region,accessKey}:VmrackKeys)=>region+'/'+accessKey
const listPath='/v1/cloud/servers'
const limit=100
const sha256=(value:string)=>createHash('sha256').update(value).digest('hex')
const hmac=(key:Buffer|string,value:string)=>createHmac('sha256',key).update(value).digest()

export function parseVmrackKeys(value:unknown):VmrackKeys {
  const keys=storedKeys(value)
  vmrackSites(keys.region)
  return keys
}
// Retain hidden profiles on a production save without authorizing their use.
function storedKeys(value:unknown):VmrackKeys {
  const keys=value as Partial<VmrackKeys>|null
  if((keys?.region!=='la'&&keys?.region!=='la-test')||typeof keys.accessKey!=='string'||!/^[-A-Za-z0-9_]{1,128}$/.test(keys.accessKey)
    ||typeof keys.secretKey!=='string'||!/^\S{1,512}$/.test(keys.secretKey))throw new Error('请检查地域、Access Key ID 和 Secret Key')
  return {region:keys.region,accessKey:keys.accessKey,secretKey:keys.secretKey}
}
interface Profile extends VmrackKeys { revision:string; alias?:string; summary?:VmrackAccountSummary; transferToken?:string }
// Newly saved credentials are returned first after a successful connection.
interface SavedAccounts { version:2; revision:string; accounts:Profile[] }
const validRevision=(value:unknown):value is string=>typeof value==='string'&&/^[-a-f0-9]{36}$/.test(value)
function aliasOf(value:unknown) {
  if(value===undefined)return ''
  if(typeof value!=='string'||value.length>64)throw new Error('账号备注无效')
  return value.trim()
}
function cachedSummary(info:VmrackAccountSummary):VmrackAccountSummary{
  if(!info||typeof info.email!=='string'||typeof info.balanceCents!=='string'||(info.balanceCents!==''&&!/^-?\d+$/.test(info.balanceCents)))throw new Error('VMRack 账号缓存无效')
  const {updatedAt}=info
  if(updatedAt!==undefined&&(typeof updatedAt!=='string'||!Number.isFinite(Date.parse(updatedAt))||new Date(updatedAt).toISOString()!==updatedAt))throw new Error('VMRack 账号缓存时间无效')
  return {email:info.email,balanceCents:info.balanceCents,...(updatedAt?{updatedAt}:{})}
}
export function newAccountCache({email,balanceCents,transferToken}:VmrackUserInfo){
  return {summary:cachedSummary({email,balanceCents,updatedAt:new Date().toISOString()}),transferToken}
}
function readProfile(value:Profile):Profile {
  if(!validRevision(value?.revision))throw new Error('VMRack 连接记录无效')
  const {transferToken}=value
  if(transferToken!==undefined&&typeof transferToken!=='string')throw new Error('VMRack 账号缓存无效')
  return {...(transferToken!==undefined?{transferToken}:{}),...storedKeys(value),alias:aliasOf(value.alias),revision:value.revision,...(value.summary!==undefined?{summary:cachedSummary(value.summary)}:{})}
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
  if(new Set(accounts.map(a=>a.revision)).size!==accounts.length||new Set(accounts.map(vmrackAccountKey)).size!==accounts.length)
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
  if(!profile||(!vmrackDev&&profile.region!=='la'))throw new Error('找不到已保存的 VMRack 账号')
  return profile
}
export function saveAccount(saved:SavedAccounts,profile:Profile):SavedAccounts {
  const others=saved.accounts.filter(account=>account.revision!==profile.revision)
  return {version:2,revision:randomUUID(),accounts:[profile,...others]}
}
export function renameAccount(saved:SavedAccounts,id:unknown,alias:unknown):SavedAccounts {
  if(typeof alias!=='string')throw new Error('账号备注无效')
  const profile=savedProfile(saved,id)
  return saveAccount(saved,{...profile,alias:aliasOf(alias)})
}
export function removeAccount(saved:SavedAccounts,id:unknown):SavedAccounts {
  const target=savedProfile(saved,id)
  return {version:2,revision:randomUUID(),accounts:saved.accounts.filter(account=>account!==target)}
}
export function connectionInfo(profile:Profile) {
  const masked=profile.accessKey.slice(0,3)+'••••'+profile.accessKey.slice(-3)
  return {...(profile.summary?{summary:cachedSummary(profile.summary)}:{}),revision:profile.revision,region:profile.region,alias:profile.alias??'',maskedAccessKey:masked,account:profile.alias?profile.alias+' · '+masked:masked}
}
export function accountInfo(saved:SavedAccounts) {
  return {revision:saved.revision,accounts:saved.accounts.filter(a=>vmrackDev||a.region==='la').map(connectionInfo)}
}
export function signList(keys:VmrackKeys,offset:number,now=new Date()) {
  const url=new URL(listPath,vmrackSites(keys.region).openapi)
  url.search=new URLSearchParams({limit:String(limit),offset:String(offset),order:'asc',sort:'created_at'}).toString()
  return signRequest(keys,url,now)
}
function signRequest(keys:VmrackKeys,url:URL,now=new Date(),method:"GET"|"PUT"|"POST"|"DELETE"="GET",body=""){
  const date=now.toISOString().replace(/[-:]/g,'').replace(/\.\d{3}/,'')
  // Both LA endpoints use the same signing region. The host is signed separately.
  const signingRegion='la'
  const day=date.slice(0,8), scope=[day,signingRegion,'v3','vm4_request'].join('/')
  const payloadHash=sha256(body), signed='host;x-vm-content-sha256;x-vm-date'
  const canonical=[method,url.pathname,url.search.slice(1),'host:'+url.host,'x-vm-content-sha256:'+payloadHash,'x-vm-date:'+date,'',signed,payloadHash].join('\n')
  const key=hmac(hmac(hmac(hmac('VM4'+keys.secretKey,day),signingRegion),'v3'),'vm4_request')
  const signature=hmac(key,['VM4-HMAC-SHA256',date,scope,sha256(canonical)].join('\n')).toString('hex')
  return {url,headers:{'x-vm-date':date,'x-vm-content-sha256':payloadHash,Authorization:'VM4-HMAC-SHA256 Credential='+keys.accessKey+'/'+scope+', SignedHeaders='+signed+', Signature='+signature}}
}
const record=(value:unknown):Record<string,unknown>=>typeof value==='object'&&value!==null&&!Array.isArray(value)?value as Record<string,unknown>:{}
const label=(value:unknown)=>typeof value==='string'?value.trim().slice(0,256):''
export function normalizeServer(value:unknown,region:VmrackRegion='la'):VmrackServer {
  const row=record(value), raw=row.id
  if(!(typeof raw==='string'&&raw.trim()!=='')&&!(typeof raw==='number'&&Number.isSafeInteger(raw)&&raw>0))
    throw new Error('平台实例 ID 无效，大整数 ID 需以字符串返回')
  const network=record(row.network)
  function publicIps(raw:unknown){
    if(!Array.isArray(raw))return []
    return raw.map(item=>{
      const ip=record(item)
      return {address:label(ip.address??item),main:ip.is_main===true}
    }).filter(ip=>isIP(ip.address))
  }
  const entries=publicIps(network.public_ips),legacy=publicIps(row.public_ips)
  const ips=[...entries,...legacy]
  const address=ips.find(ip=>ip.main)?.address||legacy[0]?.address||entries[0]?.address||''
  const additionalAddresses=[...new Set(ips.map(ip=>ip.address))].filter(ip=>ip!==address)
  // Deterministic local UUID keeps a refreshed or concurrently imported instance linked.
  const hex=sha256('vmrack/'+region+'/'+raw)
  const id=[hex.slice(0,8),hex.slice(8,12),'8'+hex.slice(13,16),'a'+hex.slice(17,20),hex.slice(20,32)].join('-')
  return {id,serverId:String(raw),name:label(row.name)||String(raw),address,additionalAddresses,
    ...(label(row.region_name)?{regionName:label(row.region_name)}:{}),...(label(row.os_name)?{osName:label(row.os_name)}:{}),
    imageId:label(row.image_id),status:Number(row.status)||0,...(row.region_id?{regionId:String(row.region_id)}:{})}
}
// Only expose the provider's short explanation, never the full response body.
export class VmrackResponseError extends Error {}
export class VmrackBusinessError extends VmrackResponseError {}
function platformFailure(response:Response,envelope:Record<string,unknown>,secrets:unknown[],fallback:string){
  const status='HTTP '+response.status
  const code=envelope.code
  const reference=(Number.isSafeInteger(code)||(typeof code==='string'&&/^\d{1,16}$/.test(code)))?' · VMRack 业务码 '+code:''
  const raw=[envelope.message,envelope.msg].find((v):v is string=>typeof v==='string'&&!!v.trim())
  let detail=raw?.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g,' ').trim()??''
  for(const secret of secrets)if(typeof secret==='string'&&secret)detail=detail.replaceAll(secret,'[已隐藏]')
  if(/authorization\s*[:=]|(?:credential|signature|token|secret[_-]?key|password)\s*["']?\s*[:=]|-----BEGIN |(?:ssh-(?:ed25519|rsa)|ecdsa-sha2-\S+) [A-Za-z0-9+/]{16}|^\s*(?:\{|\[\s*\{|<!doctype|<html)/i.test(detail))detail=''
  const Failure=response.ok&&code!=null&&String(code)!=='12156200'?VmrackBusinessError:VmrackResponseError
  return new Failure(detail?detail.slice(0,300):reference?fallback+'（'+status+reference+'）':status+' · '+fallback)
}
async function readResult(response:Response,kind:'servers'|'account'|'resource'|'edit'|'purchase'|'quote',keys?:VmrackKeys,password?:unknown) {
  const status='HTTP '+response.status
  const fallback=kind==='quote'?'询价失败':kind==='account'?'获取 VMRack 账号信息失败':'VMRack 资源请求失败'
  const reader=response.body?.getReader()
  if(kind==='edit'&&response.ok&&!reader)return {}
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
  if(kind==='edit'&&response.ok&&!body)return {}
  const responseError=()=>new Error(status+' · '+fallback)
  let parsed:unknown
  try{
    // Some responses encode 64-bit image IDs as JSON numbers. Preserve the wire digits.
    parsed=JSON.parse(body,(key,value,context?:{source:string})=>
      (key==='image_id'||key==='region_id'||((kind==='resource'||kind==='purchase'||kind==='quote')&&(key==='id'||key.endsWith('_id')))||((kind==='purchase'||kind==='quote')&&(['amount','total','subtotal','discount'].includes(key)||!Number.isSafeInteger(value))))&&typeof value==='number'?context?.source??(Number.isSafeInteger(value)?String(value):''):value)
  }catch{throw responseError()}
  if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))throw responseError()
  const envelope=record(parsed)
  const wrapped=Object.hasOwn(envelope,'code')
  if(!response.ok||(wrapped&&String(envelope.code)!=='12156200')){
    throw platformFailure(response,envelope,[keys?.accessKey,keys?.secretKey,(keys as Profile|undefined)?.transferToken,password],fallback)
  }
  if(kind==='edit'&&wrapped)return {}
  const data=wrapped?envelope.data:envelope
  if(!data||typeof data!=='object'||Array.isArray(data))throw responseError()
  const fields=record(data)
  if(kind==='account'){
    // All three fields are optional. Never forward raw account responses in errors.
    if(Object.keys(fields).length&&!['email','balance','transfer_token'].some(key=>Object.hasOwn(fields,key)))throw responseError()
  }else if(kind!=='edit'&&kind!=='purchase'&&kind!=='quote'&&!wrapped&&!(kind==='resource'&&(fields.server||fields.security_group||fields.disk))&&!Array.isArray(fields.list)&&!Object.hasOwn(fields,'total'))throw responseError()
  if(kind==='edit'&&Object.keys(fields).length&&!['security_group','key_pair','snapshot','rule'].some(k=>Object.hasOwn(fields,k)))throw responseError()
  return fields
}
async function request({url,headers}:ReturnType<typeof signRequest>,signal:AbortSignal,send:typeof fetch,body?:string,method:"PUT"|"POST"|"DELETE"="PUT"){
  signal.throwIfAborted()
  try{return await send(url,{...(method==='DELETE'?{method,headers}:body===undefined?{headers}:{method,body,headers:{...headers,'content-type':'application/json'}}),redirect:'error',signal})}
  catch(error){
    signal.throwIfAborted()
    if(error instanceof Error&&error.cause instanceof Error)throw new Error(error.message+' · '+error.cause.message)
    throw error
  }
}
export async function getVmrackUserInfo(keys:VmrackKeys,signal:AbortSignal,send:typeof fetch=fetch):Promise<VmrackUserInfo>{
  const signed=signRequest(keys,new URL('/v1/cloud/user/info',vmrackSites(keys.region).openapi))
  const data=await readResult(await request(signed,signal,send),'account',keys)
  function field(key:string){
    const value=data[key]
    if(value==null)return ''
    if(typeof value!=='string')throw new Error('VMRack 账号信息字段格式无效')
    return value
  }
  const balanceCents=field('balance')
  if(balanceCents&&!/^-?\d+$/.test(balanceCents))throw new Error('VMRack 账户余额格式无效')
  return {email:field('email'),balanceCents,transferToken:field('transfer_token')}
}
export async function listVmrack(keys:VmrackKeys,signal:AbortSignal,send:typeof fetch=fetch) {
  return collectPages(async offset=>{
    const signed=signList(keys,offset)
    return readResult(await request(signed,signal,send),'servers',keys)
  },item=>normalizeServer(item,keys.region))
}
export async function purchaseRequest(keys:VmrackKeys,path:string,signal:AbortSignal,send:typeof fetch,fields?:Record<string,unknown>){
  const body=fields===undefined?undefined:JSON.stringify(fields)
  const signed=signRequest(keys,new URL(path,vmrackSites(keys.region).openapi),new Date(),body===undefined?'GET':'POST',body)
  return readResult(await request(signed,signal,send,body,'POST'),path.startsWith('/v1/cloud/quotes/')?'quote':'purchase',keys,fields?.password)
}
// The storefront is public and hosted separately from the signed account API.
export async function storefrontCatalog(keys:VmrackKeys,which:'vpsProducts'|'metalProducts'|'lines',signal:AbortSignal,send:typeof fetch){
  const path={vpsProducts:'/v1/product/product/compute/list?offset=0&limit=500',metalProducts:'/v1/product/product/baremetal/list?offset=0&limit=500',lines:'/v1/bandwidth_type/list'}[which]
  const data=await storefrontRead(keys,path,signal,send)
  return Array.isArray(data?.list)?data.list.map(record):[]
}
async function storefrontRead(keys:VmrackKeys,path:string,signal:AbortSignal,send:typeof fetch){
  const deadline=AbortSignal.any([signal,AbortSignal.timeout(6000)])
  try{return await readResult(await send(vmrackSites(keys.region).api+path,{method:'GET',credentials:'omit',redirect:'error',signal:deadline}),'resource')}
  catch{signal.throwIfAborted();return undefined}
}
export async function storefrontTrafficSteps(keys:VmrackKeys,region:string,id:string,signal:AbortSignal,send:typeof fetch){
  const params=new URLSearchParams({region_id:region,bandwidth_type_id:id})
  const data=await storefrontRead(keys,'/v1/product/product/bandwidth?'+params,signal,send)
  const info=record(data?.info)
  if(info.region_id!==region||info.bandwidth_type_id!==id||!Array.isArray(info.traffic_steps))return []
  const steps=info.traffic_steps.map(record).map(s=>({traffic:Number(s.traffic),bandwidth:Number(s.bandwidth)}))
  return steps.every(s=>Number.isSafeInteger(s.traffic)&&s.traffic>0&&Number.isSafeInteger(s.bandwidth)&&s.bandwidth>0)
    ?steps.sort((a,b)=>a.traffic-b.traffic):[]
}
export async function resourceRequest(keys:VmrackKeys,path:string,signal:AbortSignal,send:typeof fetch,body?:string,method:"PUT"|"POST"|"DELETE"="PUT",password?:string){
  const url=new URL(path,vmrackSites(keys.region).openapi)
  const read=body===undefined&&method!=='DELETE'
  const signed=signRequest(keys,url,new Date(),read?'GET':method,body)
  return readResult(await request(signed,signal,send,body,method),read?'resource':'edit',keys,password)
}
export async function collectPages<T extends {id:string}>(page:(offset:number)=>Promise<Record<string,unknown>>,normalize:(row:unknown)=>T){
  const servers=new Map<string,T>()
  for(let offset=0;offset<10000;){
    const data=await page(offset)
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
