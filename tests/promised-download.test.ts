import { afterEach, beforeEach, expect, it, vi, type Mock } from 'vitest'
import { createReadStream } from 'node:fs'
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'
import { PassThrough } from 'node:stream'
import type { SFTPWrapper } from 'ssh2'
import { FileService } from '../src/main/files'
import type { Transfer, TransferRequest } from '../src/shared/files'

let base:string,remote:string,destination:string,sftp:SFTPWrapper,service:FileService
type Confirm=(message:string,detail:string)=>Promise<boolean>
let events:Transfer[],confirm:Mock<Confirm>
const done=(promise:Promise<unknown>,callback:(error?:unknown,value?:unknown)=>void)=>{void promise.then(value=>callback(undefined,value)).catch(error=>{if(error.code==='ENOENT')error.code=2;callback(error)})}
beforeEach(async()=>{
 base=await realpath(await mkdtemp(join(tmpdir(),'termdesk-promise-')));remote=join(base,'remote');destination=join(base,'destination');await mkdir(remote);await mkdir(destination);events=[];confirm=vi.fn<Confirm>(async()=>true)
 const remoteFile=(path:string)=>join(remote,posix.normalize('/'+path))
 const attrs=async(path:string)=>{const value=await lstat(remoteFile(path));return{size:value.size,mtime:value.mtimeMs/1000,isDirectory:()=>value.isDirectory(),isFile:()=>value.isFile(),isSymbolicLink:()=>value.isSymbolicLink()}}
 sftp={lstat:(path:string,callback:any)=>done(attrs(path),callback),realpath:(path:string,callback:any)=>callback(null,posix.normalize(path)),readdir:(path:string,callback:any)=>done(readdir(remoteFile(path)).then(names=>Promise.all(names.map(async filename=>({filename,attrs:await attrs(posix.join(path,filename))})))),callback),createReadStream:(path:string)=>createReadStream(remoteFile(path))} as unknown as SFTPWrapper
 service=new FileService(async()=>sftp,value=>events.push(value),confirm,base)
})
afterEach(async()=>{service.cancelAll();await vi.waitFor(()=>expect(service.list().every(job=>!['queued','running'].includes(job.state))).toBe(true));await service.cleanupRemoteFiles();await rm(base,{recursive:true,force:true})})
const promised=(name:string,localName=name,kind:'file'|'directory'='file')=>service.enqueuePromisedDownload('sftp','/',name,join(destination,localName),kind)

it('downloads the original remote source to the Finder-selected filename without adding browser grants',async()=>{
 const bytes=Buffer.from([0,255,10,...Buffer.from('下载内容')]);await writeFile(join(remote,'a.txt'),bytes)
 const browser=(await service.authorize(destination)).token;for(let index=0;index<31;index++)await service.authorize(destination)
 const result=await promised('a.txt','a 2.txt'),first=service.waitForTransfer(result.id),second=service.waitForTransfer(result.id)
 expect((await first).state).toBe('completed');expect((await second).state).toBe('completed');expect((await service.waitForTransfer(result.id)).state).toBe('completed')
 expect(await readFile(join(destination,'a 2.txt'))).toEqual(bytes);await expect(lstat(join(destination,'a.txt'))).rejects.toThrow()
 expect(result.request).toMatchObject({direction:'download',name:'a.txt',localName:'a 2.txt',localDir:'',remoteDir:'/'})
 expect(JSON.stringify(result)).not.toContain(destination);expect((await service.localList(browser,'')).items.map(item=>item.name)).toEqual(['a 2.txt'])
 expect(await readFile(join(remote,'a.txt'))).toEqual(bytes)
})

it('downloads complete renamed directories including nested files and empty folders',async()=>{
 await mkdir(join(remote,'tree','nested','empty'),{recursive:true});await writeFile(join(remote,'tree','nested','中文.txt'),'contents')
 const result=await promised('tree','tree 2','directory'),completed=await service.waitForTransfer(result.id)
 expect(completed.state).toBe('completed');expect(completed.done).toBe(8);expect(completed.total).toBe(8)
 expect(await readFile(join(destination,'tree 2','nested','中文.txt'),'utf8')).toBe('contents');expect(await readdir(join(destination,'tree 2','nested','empty'))).toEqual([])
 await expect(lstat(join(destination,'tree'))).rejects.toThrow()
})

it('restricts retry capabilities to the exact source and Finder destination',async()=>{
 await writeFile(join(remote,'a.txt'),'original');const result=await promised('a.txt','renamed.txt');expect((await service.waitForTransfer(result.id)).state).toBe('completed')
 const request=result.request;if(request.direction==='remote-copy')throw Error('unexpected request')
 await expect(service.localList(request.root,'')).rejects.toThrow('授权')
 for(const changed of [{direction:'upload'},{localName:'elsewhere.txt'},{name:'other.txt'},{session:'other'},{remoteDir:'/other'},{localDir:'.'}])await expect(service.enqueue({...request,...changed} as TransferRequest)).rejects.toThrow()
 expect((await service.waitForTransfer(await service.enqueue(request))).state).toBe('completed');expect(confirm).toHaveBeenCalledWith('覆盖本地文件？',join(destination,'renamed.txt'))
 service.cancelAll();await expect(service.enqueue(request)).rejects.toThrow('授权')
})

it('rejects invalid destinations, destination links and changed remote kinds before enqueueing',async()=>{
 await writeFile(join(remote,'a.txt'),'original');await mkdir(join(remote,'tree'));await symlink('a.txt',join(remote,'link.txt'))
 await writeFile(join(destination,'existing.txt'),'keep');await symlink('existing.txt',join(destination,'target-link'))
 await expect(promised('a.txt','target-link')).rejects.toThrow('符号链接')
 await expect(promised('tree','existing.txt','directory')).rejects.toThrow('普通文件或目录')
 await expect(promised('link.txt')).rejects.toThrow('普通文件或目录')
 await expect(promised('tree','wrong-type.txt','file')).rejects.toThrow('类型已改变')
 await expect(service.enqueuePromisedDownload('sftp','/','a.txt','/','file')).rejects.toThrow('根目录')
 await expect(service.enqueuePromisedDownload('sftp','/','a.txt','relative.txt','file')).rejects.toThrow('路径')
 await expect(service.enqueuePromisedDownload('sftp','/','a.txt',join(destination,'不存在的目录','a.txt'),'file')).rejects.toThrow('文件或目录不存在')
 expect(service.list()).toEqual([]);expect(await readFile(join(destination,'existing.txt'),'utf8')).toBe('keep')
})

it('resolves queued and active cancellation waiters from terminal publications',async()=>{
 await writeFile(join(remote,'a.txt'),'blocked')
 const readers:PassThrough[]=[];sftp.createReadStream=(()=>{const stream=new PassThrough();readers.push(stream);return stream}) as unknown as typeof sftp.createReadStream
 const first=await promised('a.txt','one.txt'),second=await promised('a.txt','two.txt'),queued=await promised('a.txt','three.txt')
 const waiting=service.waitForTransfer(queued.id);service.cancel(queued.id);expect((await waiting).state).toBe('cancelled')
 service.cancel(first.id);service.cancel(second.id)
 expect((await service.waitForTransfer(first.id)).state).toBe('cancelled');expect((await service.waitForTransfer(second.id)).state).toBe('cancelled')
 for(const reader of readers)expect(reader.destroyed).toBe(true)
 await expect(service.waitForTransfer('missing')).rejects.toThrow('不存在')
})

it('does not enqueue native promises after window closure or a session cancellation during validation',async()=>{
 await writeFile(join(remote,'a.txt'),'original')
 const closed=promised('a.txt');service.cancelAll();await expect(closed).rejects.toThrow('窗口')
 let release!:()=>void,entered=false;const gate=new Promise<void>(resolve=>{release=resolve})
 service=new FileService(async()=>{entered=true;await gate;return sftp},value=>events.push(value),confirm,base)
 const pending=promised('a.txt');await vi.waitFor(()=>expect(entered).toBe(true));service.cancelSession('sftp');release()
 await expect(pending).rejects.toThrow('连接已关闭');expect(service.list()).toEqual([]);expect(await readdir(destination)).toEqual([])
})

it('resolves a failed promise if its remote kind changes after admission',async()=>{
 await writeFile(join(remote,'a.txt'),'original')
 let calls=0,release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve})
 service=new FileService(async()=>{if(++calls===3)await gate;return sftp},value=>events.push(value),confirm,base)
 const result=await promised('a.txt');await rm(join(remote,'a.txt'));await mkdir(join(remote,'a.txt'));const waiting=service.waitForTransfer(result.id);release()
 expect((await waiting).state).toBe('failed');expect((await service.waitForTransfer(result.id)).message).toContain('普通文件或目录');expect(await readdir(destination)).toEqual([])
})

it('keeps native destination paths out of published errors when the Finder directory disappears',async()=>{
 destination=join(base,'路径目标');await mkdir(destination);await writeFile(join(remote,'a.txt'),'original')
 let calls=0,release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve})
 service=new FileService(async()=>{if(++calls===3)await gate;return sftp},value=>events.push(value),confirm,base)
 const result=await promised('a.txt');await rm(destination,{recursive:true});release()
 const failed=await service.waitForTransfer(result.id);expect(failed.state).toBe('failed');expect(failed.message).toBe('文件或目录不存在');expect(failed.message).not.toContain(base)
})

it('keeps a bounded promised target valid when retrying the oldest full-queue record',async()=>{
 await writeFile(join(remote,'a.txt'),'original');const first=await promised('a.txt','renamed.txt');expect((await service.waitForTransfer(first.id)).state).toBe('completed')
 const state=service as unknown as {jobs:Map<string,{request:TransferRequest;transfer:Transfer;controller:AbortController}>}
 for(let index=1;index<200;index++)state.jobs.set('history-'+index,{request:{session:'history',direction:'remote-copy',targetSession:'target',sourceDir:'/source',targetDir:'/target',name:'history'},transfer:{id:'history-'+index,session:'history',targetSession:'target',direction:'remote-copy',name:'history',total:0,done:0,state:'completed',message:'completed'},controller:new AbortController()})
 expect((await service.waitForTransfer(await service.enqueue(first.request))).state).toBe('completed');expect(service.list()).toHaveLength(200)
})
