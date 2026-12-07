import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createWriteStream } from 'node:fs'
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, unlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'
import { performance } from 'node:perf_hooks'
import { Readable, Writable } from 'node:stream'
import type { SFTPWrapper } from 'ssh2'
import { createTransferProgress, FileService } from '../src/main/files'
import { transferRemote } from '../src/main/remoteTransfer'
import type { Transfer } from '../src/shared/files'

let base:string,local:string,remote:string,sftp:SFTPWrapper,events:Transfer[],services:FileService[]
const done=(promise:Promise<unknown>,callback:(error?:unknown,value?:unknown)=>void)=>{void promise.then(value=>callback(undefined,value)).catch(error=>{if(error.code==='ENOENT')error.code=2;callback(error)})}
beforeEach(async()=>{
 base=await realpath(await mkdtemp(join(tmpdir(),'termdesk-stream-')));local=join(base,'local');remote=join(base,'remote');await mkdir(local);await mkdir(remote);events=[];services=[]
 const path=(value:string)=>join(remote,posix.normalize('/'+value))
 const attrs=async(value:string)=>{const valueStats=await lstat(path(value));return{size:valueStats.size,mtime:valueStats.mtimeMs/1000,isDirectory:()=>valueStats.isDirectory(),isFile:()=>valueStats.isFile(),isSymbolicLink:()=>valueStats.isSymbolicLink()}}
 sftp={lstat:(value:string,callback:any)=>done(attrs(value),callback),mkdir:(value:string,options:any,callback:any)=>done(mkdir(path(value)),callback),rename:(from:string,to:string,callback:any)=>done(rename(path(from),path(to)),callback),ext_openssh_rename:(from:string,to:string,callback:any)=>done(rename(path(from),path(to)),callback),unlink:(value:string,callback:any)=>done(unlink(path(value)),callback),createWriteStream:(value:string,options:any)=>createWriteStream(path(value),options)} as unknown as SFTPWrapper
})
afterEach(async()=>{vi.restoreAllMocks();for(const service of services){service.cancelAll();await vi.waitFor(()=>expect(service.list().every(job=>!['running','queued'].includes(job.state))).toBe(true))}await rm(base,{recursive:true,force:true})})
function service(){const value=new FileService(async()=>sftp,event=>events.push(event),async()=>true,base);services.push(value);return value}
const fileAttrs=(size:number)=>({size,mtime:1,isDirectory:()=>false,isFile:()=>true,isSymbolicLink:()=>false})
const directoryAttrs=()=>({size:0,isDirectory:()=>true,isFile:()=>false,isSymbolicLink:()=>false})

it('preserves counters above 4 GiB and throttles intermediate progress without dropping final values',()=>{
 let time=0;const state={done:0,total:0},published:{done:number;total:number}[]=[],total=5*1024**3+33
 const update=createTransferProgress(state,()=>published.push({...state}),()=>time)
 update(0,total);update(2**32+17,total);expect(state.done).toBe(2**32+17);expect(published).toHaveLength(1)
 time=150;update(2**32+31,total);expect(published.at(-1)?.done).toBe(2**32+31)
 time=151;update(total,total);update(total,total);expect(published).toHaveLength(3);expect(published.at(-1)).toEqual({done:total,total})
 for(const invalid of [-1,0.5,Number.MAX_SAFE_INTEGER+1,Infinity])expect(()=>update(0,invalid)).toThrow('文件大小')
 expect(()=>update(total+1,total)).toThrow('源文件')
})

it('limits directory upload IPC progress even when a tree contains many streaming chunks',async()=>{
 vi.spyOn(performance,'now').mockReturnValue(0)
 await mkdir(join(local,'tree'));for(let index=0;index<24;index++)await writeFile(join(local,'tree',String(index)),Buffer.alloc(8192,index))
 const files=service(),root=(await files.authorize(local)).token,id=await files.enqueue({session:'memory',direction:'upload',root,localDir:'',remoteDir:'/',name:'tree'})
 const result=await files.waitForTransfer(id);expect(result.state).toBe('completed');expect(result.done).toBe(24*8192);expect(result.total).toBe(24*8192)
 const running=events.filter(value=>value.id===id&&value.state==='running');expect(running).toHaveLength(3)
 expect(running.at(-1)?.done).toBe(24*8192);expect(await readFile(join(remote,'tree','23'))).toEqual(Buffer.alloc(8192,23))
})

it('accepts metadata above 4 GiB without truncation and rejects a short stream before replacing a target',async()=>{
 const total=5*1024**3+33;await writeFile(join(local,'large.bin'),'keep')
 sftp.lstat=(_path:string,callback:any)=>callback(null,fileAttrs(total))
 sftp.createReadStream=(()=>Readable.from([Buffer.alloc(1024,7)])) as unknown as typeof sftp.createReadStream
 const files=service(),root=(await files.authorize(local)).token,id=await files.enqueue({session:'memory',direction:'download',root,localDir:'',remoteDir:'/',name:'large.bin'})
 const result=await files.waitForTransfer(id);expect(result.state).toBe('failed');expect(result.message).toContain('源文件');expect(result.total).toBe(total);expect(result.done).toBe(1024)
 expect(events.some(value=>value.id===id&&value.state==='running'&&value.total===total&&value.done===0)).toBe(true)
 expect(await readFile(join(local,'large.bin'),'utf8')).toBe('keep');expect(await readdir(local)).toEqual(['large.bin'])
})

it('rejects an uploaded source changed at stream completion even if its byte count is unchanged',async()=>{
 const path=join(local,'changed.txt');await writeFile(path,'same bytes');const before=await lstat(path),remove=vi.fn((_path:string,callback:any)=>callback(null)),commit=vi.fn((_from:string,_to:string,callback:any)=>callback(null))
 sftp.unlink=remove;sftp.rename=commit
 sftp.createWriteStream=((_path:string)=>{const writer=new Writable({write(_chunk,_encoding,next){next()},final(next){void utimes(path,before.atime,new Date(before.mtimeMs+10_000)).then(()=>next(),next)}});queueMicrotask(()=>writer.emit('open'));return writer}) as unknown as typeof sftp.createWriteStream
 const files=service(),root=(await files.authorize(local)).token,id=await files.enqueue({session:'memory',direction:'upload',root,localDir:'',remoteDir:'/',name:'changed.txt'})
 const result=await files.waitForTransfer(id);expect(result.state).toBe('failed');expect(result.done).toBe(result.total);expect(result.message).toContain('源文件');expect(commit).not.toHaveBeenCalled();expect(remove).toHaveBeenCalledTimes(1)
})

it('does not delete an unowned partial when exclusive upload stream creation fails',async()=>{
 await writeFile(join(local,'source.txt'),'source');const remove=vi.fn((_path:string,callback:any)=>callback(null));sftp.unlink=remove
 sftp.createWriteStream=((_path:string)=>new Writable({construct(next){next(Object.assign(new Error('exists'),{code:'EEXIST'}))},write(_chunk,_encoding,next){next()}})) as unknown as typeof sftp.createWriteStream
 const files=service(),root=(await files.authorize(local)).token,id=await files.enqueue({session:'memory',direction:'upload',root,localDir:'',remoteDir:'/',name:'source.txt'})
 expect((await files.waitForTransfer(id)).state).toBe('failed');expect(remove).not.toHaveBeenCalled()
})

it('keeps simulated remote-copy reads bounded while the target writer applies backpressure',async()=>{
 const chunk=Buffer.alloc(64*1024,7),count=128,total=chunk.length*count;let reads=0,writes=0,release!:(error?:Error|null)=>void,started!:()=>void,committed=false
 const blocked=new Promise<void>(resolve=>{started=resolve})
 const sourceSftp={lstat:(path:string,callback:any)=>callback(null,path==='/'?directoryAttrs():fileAttrs(total)),realpath:(path:string,callback:any)=>callback(null,path),createReadStream:()=>new Readable({highWaterMark:chunk.length,read(){if(reads<count){reads++;this.push(chunk)}else this.push(null)}})} as unknown as SFTPWrapper
 const targetSftp={lstat:(path:string,callback:any)=>path==='/'?callback(null,directoryAttrs()):callback(Object.assign(new Error('missing'),{code:2})),realpath:(path:string,callback:any)=>callback(null,path),createWriteStream:()=>{const writer=new Writable({highWaterMark:1,write(_chunk,_encoding,next){writes++;if(writes===1){release=next;started()}else setImmediate(next)}});queueMicrotask(()=>writer.emit('open'));return writer},rename:(_from:string,_to:string,callback:any)=>{committed=true;callback(null)},unlink:(_path:string,callback:any)=>callback(null)} as unknown as SFTPWrapper
 const progress=vi.fn(),copy=transferRemote({sourceSftp,targetSftp,sourcePath:'/item',targetPath:'/item',signal:new AbortController().signal,confirm:async()=>true,progress})
 await blocked;await new Promise<void>(resolve=>setImmediate(resolve));expect(reads).toBeLessThan(16);expect(writes).toBe(1);release()
 await copy;expect(reads).toBe(count);expect(writes).toBe(count);expect(committed).toBe(true);expect(progress).toHaveBeenLastCalledWith(total,total)
})
