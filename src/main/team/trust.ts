import {createHash,randomUUID} from 'node:crypto'
import {existsSync,lstatSync,mkdirSync,readFileSync,renameSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'

interface Storage{
  encryptString(value:string):Buffer
  decryptString(value:Buffer):string
  isEncryptionAvailable():boolean
}
export type Identity={instance:string; public_key:string}
export function fingerprint(key:string){
  return 'SHA256:'+createHash('sha256').update(Buffer.from(key,'base64')).digest('base64').replace(/=$/,'')
}
export function discovery(value:unknown):Identity|undefined{
  const info=value as Record<string,unknown>
  if(!info||info.protocol!=='Noise_NK_25519_ChaChaPoly_SHA256'||typeof info.instance!=='string'||!/^[a-f0-9]{32}$/.test(info.instance))
    throw new Error('服务器没有返回有效的通信配置')
  if(info.enabled===false && info.public_key===undefined)return
  const key=info.public_key
  if(info.enabled!==true||typeof key!=='string'||Buffer.from(key,'base64').length!==32||
    Buffer.from(key,'base64').toString('base64')!==key||fingerprint(key)!==info.fingerprint)
    throw new Error('服务器 Noise 公钥或指纹无效')
  return {instance:info.instance,public_key:key}
}
export function trustStore(dir:string,store:Storage,address:string){
  return sealedStore<Identity>(dir,store,address,data=>{
    if(!data.public_key||!data.instance)throw Error()
    return {instance:data.instance,public_key:data.public_key}
  })
}
export function certificateStore(dir:string,store:Storage,site:string){
  return sealedStore<{sha256:string}>(dir,store,site,data=>{
    if(typeof data.sha256!=='string'||!/^([A-F0-9]{2}:){31}[A-F0-9]{2}$/.test(data.sha256))throw Error()
    return {sha256:data.sha256}
  })
}
function sealedStore<T>(dir:string,store:Storage,address:string,parse:(data:Record<string,string>)=>T){
  const file=join(dir,createHash('sha256').update(address).digest('hex')+'.sealed')
  let previous:T|undefined
  if(existsSync(file)){
    try{
      const stat=lstatSync(file)
      if(!stat.isFile()||stat.size>8192)throw Error()
      const data=JSON.parse(store.decryptString(readFileSync(file)))
      if(data.address!==address)throw Error()
      previous=parse(data)
    }catch{throw new Error('无法读取已信任的服务器身份，已停止连接')}
  }
  return {previous,save(identity:T){
    if(!store.isEncryptionAvailable())throw new Error('系统安全存储不可用')
    mkdirSync(dir,{recursive:true,mode:0o700})
    const tmp=file+randomUUID()
    writeFileSync(tmp,store.encryptString(JSON.stringify({...identity,address})),{flag:'wx',mode:0o600})
    renameSync(tmp,file)
  }}
}
