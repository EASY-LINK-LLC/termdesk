import { posix } from 'node:path'
import type { SFTPWrapper, Stats } from 'ssh2'
const LIMIT=256*1024
export function parseHistory(text:string,truncated=false):string[]{
 const lines=text.split(/\r?\n/);if(truncated)lines.shift()
 const commands=lines.map(line=>line.replace(/^: \d+:\d+;/,'')).filter(line=>line.trim()&&!/^#\d+$/.test(line)&&!/[\x00-\x08\x0b-\x1f\x7f]/.test(line)&&line.length<=8192)
 return [...new Set(commands.reverse())].slice(0,300)
}
function call<T>(work:(done:(error:Error|undefined|null,result:T)=>void)=>void):Promise<T>{return new Promise((yes,no)=>work((error,result)=>error?no(error):yes(result)))}
// Explicit request only. Fixed shell history names; never execute shell commands or record terminal keystrokes.
export async function readHistory(s:SFTPWrapper):Promise<string[]>{
 const home=await call<string>(done=>s.realpath('.',done));let found=false;const result:string[]=[]
 for(const name of ['.bash_history','.zsh_history']){
  const path=posix.join(home,name)
  let attrs:Stats
  try{attrs=await call<Stats>(done=>s.lstat(path,done))}catch(error){if((error as {code?:number}).code===2)continue;throw new Error('无法读取命令历史，请检查权限')}
  if(!attrs.isFile()||attrs.isSymbolicLink())continue
  found=true
  const handle=await call<Buffer>(done=>s.open(path,'r',done))
  try{
   const current=await call<Stats>(done=>s.fstat(handle,done));if(!current.isFile())continue
   const start=Math.max(0,current.size-LIMIT),buffer=Buffer.alloc(Math.min(LIMIT,current.size));let offset=0
   while(offset<buffer.length){const count=await new Promise<number>((yes,no)=>s.read(handle,buffer,offset,buffer.length-offset,start+offset,(error,bytes)=>error?no(error):yes(bytes)));if(!count)break;offset+=count}
   result.push(...parseHistory(buffer.subarray(0,offset).toString('utf8'),start>0));buffer.fill(0)
  }finally{await new Promise<void>(resolve=>s.close(handle,()=>resolve()))}
 }
 if(!found)return[]
 return [...new Set(result)].slice(0,300)
}
