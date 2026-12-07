import type { WorkspaceDatabase } from './workspaceDatabase'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile, rename, stat, unlink } from 'node:fs/promises'
import { dirname } from 'node:path'
import { MAX_SNIPPETS, normalizeSnippetInput, parseSnippets, snippetId, type Snippet } from '../shared/snippets'
import type { Protector } from './vault'

interface SnippetData { version:1; entries:Snippet[] }
const MAX_PLAINTEXT=16_000_000,MAX_ENVELOPE=32_000_000
export class Snippets {
 private queue:Promise<void>=Promise.resolve()
 constructor(private file:string,private protector:Protector,private database?:WorkspaceDatabase){}
 private serial<T>(operation:()=>Promise<T>):Promise<T>{const task=this.queue.then(operation);this.queue=task.then(()=>{},()=>{});return task}
 whenIdle(){return this.queue}
 private async requireEncryption(){
  if(this.database){this.database.assertUnlocked();return}
  try{if(await this.protector.available())return}catch{/* Report a stable user-facing storage error. */}
  throw new Error('本地安全存储不可用，不能读取或保存命令片段')
 }
 private async read():Promise<SnippetData>{
  await this.requireEncryption()
  if(this.database){
   const content=this.database.read('snippets-v1.json')
   return {version:1,entries:content?parseSnippets(JSON.parse(content).entries):[]}
  }
  let contents:string
  try{const info=await stat(this.file);if(!info.isFile()||info.size>MAX_ENVELOPE)throw Error();contents=await readFile(this.file,'utf8')}
  catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return{version:1,entries:[]};throw new Error('命令片段库读取失败，原文件已保留')}
  let data:SnippetData,reEncrypt=false
  try{
   const envelope=JSON.parse(contents)
   if(envelope.version!==1||typeof envelope.encrypted!=='string'||!/^[A-Za-z0-9+/]+={0,2}$/.test(envelope.encrypted))throw Error()
   const decoded=await this.protector.decrypt(Buffer.from(envelope.encrypted,'base64'))
   if(Buffer.byteLength(decoded.result)>MAX_PLAINTEXT)throw Error()
   const value=JSON.parse(decoded.result)
   if(value.version!==1)throw Error()
   data={version:1,entries:parseSnippets(value.entries)};reEncrypt=Boolean(decoded.shouldReEncrypt)
  }catch{throw new Error('命令片段库无法解密或格式损坏，原文件已保留')}
  if(reEncrypt)await this.write(data)
  return data
 }
 private async write(data:SnippetData){
  await this.requireEncryption()
  const plain=JSON.stringify(data)
  if(Buffer.byteLength(plain)>MAX_PLAINTEXT)throw new Error('命令片段库超过容量限制')
  if(this.database){this.database.write('snippets-v1.json',plain);return}
  let encrypted:Buffer
  try{encrypted=await this.protector.encrypt(plain)}catch{throw new Error('本地加密失败，未保存命令片段')}
  const temporary=this.file+'.'+randomUUID()+'.tmp'
  try{
   const envelope=JSON.stringify({version:1,encrypted:encrypted.toString('base64')})
   if(Buffer.byteLength(envelope)>MAX_ENVELOPE)throw new Error('命令片段库超过容量限制')
   await mkdir(dirname(this.file),{recursive:true})
   await writeFile(temporary,envelope,{mode:0o600,flag:'wx'})
   await rename(temporary,this.file)
  }catch{throw new Error('命令片段保存失败，请检查本地目录权限')}
  finally{encrypted.fill(0);await unlink(temporary).catch(()=>{})}
 }
 list(){return this.serial(async()=>{const data=await this.read();return data.entries.sort((a,b)=>b.updatedAt-a.updatedAt||a.id.localeCompare(b.id)).map(entry=>({...entry}))})}
 save(value:unknown){return this.serial(async()=>{
  const input=normalizeSnippetInput(value),data=await this.read()
  const existing=input.id?data.entries.find(entry=>entry.id===input.id):undefined
  if(input.id&&!existing)throw new Error('命令片段已不存在，请刷新后重试')
  if(input.expectedUpdatedAt!==undefined&&input.expectedUpdatedAt!==existing?.updatedAt)throw new Error('命令片段已更改，请重新打开后编辑')
  const duplicate=data.entries.find(entry=>entry.command===input.command&&entry.id!==input.id)
  if(duplicate){if(input.id)throw new Error('该命令已保存到其他片段');return{...duplicate}}
  if(!existing&&data.entries.length>=MAX_SNIPPETS)throw new Error('最多保存 1000 条命令片段')
  const now=Math.max(Date.now(),(existing?.updatedAt??0)+1)
  const entry:Snippet={id:existing?.id||randomUUID(),name:input.name,command:input.command,createdAt:existing?.createdAt??now,updatedAt:now}
  if(existing)data.entries[data.entries.indexOf(existing)]=entry;else data.entries.push(entry)
  await this.write(data);return{...entry}
 })}
 remove(value:unknown,expectedUpdatedAt?:number){return this.serial(async()=>{const id=snippetId(value),data=await this.read();if(!data.entries.some(entry=>entry.id===id))throw new Error('命令片段已不存在，请刷新后重试');if(expectedUpdatedAt!==undefined&&expectedUpdatedAt!==data.entries.find(entry=>entry.id===id)?.updatedAt)throw new Error('命令片段已更改，请重新确认删除');data.entries=data.entries.filter(entry=>entry.id!==id);await this.write(data)})}
}
