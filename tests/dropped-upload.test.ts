import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createWriteStream } from 'node:fs'
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'
import type { SFTPWrapper } from 'ssh2'
import { FileService } from '../src/main/files'
import type { Transfer, TransferRequest } from '../src/shared/files'

let base:string,source:string,remote:string,service:FileService,sftp:SFTPWrapper
let events:Transfer[]
const done=(promise:Promise<unknown>,callback:(error?:unknown,value?:unknown)=>void)=>{void promise.then(value=>callback(undefined,value)).catch(error=>{if(error.code==='ENOENT')error.code=2;callback(error)})}
beforeEach(async()=>{
 base=await realpath(await mkdtemp(join(tmpdir(),'termdesk-drop-')));source=join(base,'source');remote=join(base,'remote')
 await mkdir(source);await mkdir(join(remote,'destination'),{recursive:true});events=[]
 const remoteFile=(path:string)=>join(remote,posix.normalize('/'+path))
 const attrs=async(path:string)=>{const value=await lstat(remoteFile(path));return{size:value.size,isDirectory:()=>value.isDirectory(),isFile:()=>value.isFile(),isSymbolicLink:()=>value.isSymbolicLink()}}
 sftp={lstat:(path:string,callback:any)=>done(attrs(path),callback),realpath:(path:string,callback:any)=>callback(null,posix.normalize(path)),mkdir:(path:string,options:any,callback?:any)=>done(mkdir(remoteFile(path)),callback||options),rename:(from:string,to:string,callback:any)=>done(rename(remoteFile(from),remoteFile(to)),callback),ext_openssh_rename:(from:string,to:string,callback:any)=>done(rename(remoteFile(from),remoteFile(to)),callback),unlink:(path:string,callback:any)=>done(unlink(remoteFile(path)),callback),createWriteStream:(path:string,options:any)=>createWriteStream(remoteFile(path),options)} as unknown as SFTPWrapper
 service=new FileService(async()=>sftp,value=>events.push(value),async()=>true,base)
})
afterEach(async()=>{service.cancelAll();await vi.waitFor(()=>expect(service.list().every(job=>!['queued','running'].includes(job.state))).toBe(true));await service.cleanupRemoteFiles();await rm(base,{recursive:true,force:true})})
async function wait(id:string){await vi.waitFor(()=>expect(service.list().find(job=>job.id===id)?.state).toMatch(/completed|cancelled|failed/));return service.list().find(job=>job.id===id)!}

it('uploads native files and full directories into the fixed target without consuming browsable grants',async()=>{
 const browser=(await service.authorize(source)).token;for(let index=0;index<31;index++)await service.authorize(source)
 const bytes=Buffer.from([0,255,10,...Buffer.from('Finder 文件')]);await writeFile(join(source,'中文.bin'),bytes)
 await mkdir(join(source,'tree','empty'),{recursive:true});await writeFile(join(source,'tree','child.txt'),'child')
 const result=await service.enqueueDropped('sftp','/destination',[join(source,'中文.bin'),join(source,'tree')])
 expect(result.error).toBeUndefined();expect(result.jobs.map(job=>job.name)).toEqual(['中文.bin','tree'])
 for(const job of result.jobs)expect((await wait(job.id)).state).toBe('completed')
 expect(await readFile(join(remote,'destination','中文.bin'))).toEqual(bytes)
 expect(await readFile(join(remote,'destination','tree','child.txt'),'utf8')).toBe('child');expect(await readdir(join(remote,'destination','tree','empty'))).toEqual([])
 expect((await service.localList(browser,'')).items.map(value=>value.name).sort()).toEqual(['tree','中文.bin'])
 expect(result.jobs[0].request).toMatchObject({direction:'upload',localDir:'',remoteDir:'/destination',name:'中文.bin'})
 expect(JSON.stringify(result)).not.toContain(source)
})

it('keeps returned retry grants restricted to uploading the selected item',async()=>{
 await writeFile(join(source,'selected.txt'),'selected');await writeFile(join(source,'unselected.txt'),'private')
 const result=await service.enqueueDropped('sftp','/destination',[join(source,'selected.txt')]);const request=result.jobs[0].request
 expect((await wait(result.jobs[0].id)).state).toBe('completed')
 if(request.direction==='remote-copy')throw Error('unexpected request')
 await expect(service.localList(request.root,'')).rejects.toThrow('授权')
 await expect(service.enqueue({...request,direction:'download'})).rejects.toThrow('仅允许上传')
 await expect(service.enqueue({...request,name:'unselected.txt'})).rejects.toThrow('所选项目')
 await expect(service.enqueue({...request,localDir:'.'})).rejects.toThrow('所选项目')
 expect((await wait(await service.enqueue(request))).state).toBe('completed')
 service.cancelAll();await expect(service.enqueue(request)).rejects.toThrow('授权')
})

it('validates the entire native selection before enqueueing and rejects links, roots, invalid and colliding paths',async()=>{
 await writeFile(join(source,'safe.txt'),'safe');await symlink('safe.txt',join(source,'link.txt'))
 const linked=await service.enqueueDropped('sftp','/destination',[join(source,'safe.txt'),join(source,'link.txt')])
 expect(linked.jobs).toEqual([]);expect(linked.error).toContain('符号链接');expect(service.list()).toEqual([])
 for(const paths of [[],Array(201).fill(join(source,'safe.txt')),['relative'],['/'],[join(source,'missing')]])expect((await service.enqueueDropped('sftp','/destination',paths)).error).toBeTruthy()
 const missing=await service.enqueueDropped('sftp','/destination',[join(source,'不存在的目录')]);expect(missing.error).toBe('文件或目录不存在');expect(missing.error).not.toContain(source)
 expect((await service.enqueueDropped('sftp','relative',[join(source,'safe.txt')])).error).toContain('绝对')
 await mkdir(join(source,'another'));await writeFile(join(source,'another','safe.txt'),'different')
 expect((await service.enqueueDropped('sftp','/destination',[join(source,'safe.txt'),join(source,'another','safe.txt')])).error).toContain('同名')
 const duplicate=await service.enqueueDropped('sftp','/destination',[join(source,'safe.txt'),join(source,'safe.txt')]);expect(duplicate.jobs).toHaveLength(1);expect((await wait(duplicate.jobs[0].id)).state).toBe('completed')
})

it('returns already enqueued jobs if a later item cannot be submitted',async()=>{
 await writeFile(join(source,'first'),'first');await writeFile(join(source,'second'),'second')
 let calls=0;service=new FileService(async()=>{if(++calls>2)throw Error('连接已关闭');return sftp},value=>events.push(value),async()=>true,base)
 const result=await service.enqueueDropped('sftp','/destination',[join(source,'first'),join(source,'second')])
 expect(result.error).toContain('连接');expect(result.jobs.map(job=>job.name)).toEqual(['first']);expect((await wait(result.jobs[0].id)).state).toBe('completed')
 expect(await readFile(join(remote,'destination','first'),'utf8')).toBe('first');await expect(lstat(join(remote,'destination','second'))).rejects.toThrow()
})

it('does not revive a dropped batch after window closure or session cancellation during validation',async()=>{
 await writeFile(join(source,'selected.txt'),'selected')
 const closed=service.enqueueDropped('sftp','/destination',[join(source,'selected.txt')]);service.cancelAll()
 expect((await closed).error).toContain('窗口');expect(service.list()).toEqual([])
 let release!:()=>void,entered=false;const gate=new Promise<void>(resolve=>{release=resolve})
 service=new FileService(async()=>{entered=true;await gate;return sftp},value=>events.push(value),async()=>true,base)
 const pending=service.enqueueDropped('sftp','/destination',[join(source,'selected.txt')]);await vi.waitFor(()=>expect(entered).toBe(true));service.cancelSession('sftp');release()
 const result=await pending;expect(result.jobs).toEqual([]);expect(result.error).toContain('连接已关闭');expect(service.list()).toEqual([]);expect(events).toEqual([])
})

it('preserves the bounded source when retrying the oldest record at queue capacity',async()=>{
 await writeFile(join(source,'selected.txt'),'selected')
 const first=await service.enqueueDropped('sftp','/destination',[join(source,'selected.txt')]);const request=first.jobs[0].request
 expect((await wait(first.jobs[0].id)).state).toBe('completed')
 // Fill only queue history; keep the actual upload/retry path and source capability unchanged.
 const state=service as unknown as {jobs:Map<string,{request:TransferRequest;transfer:Transfer;controller:AbortController}>}
 for(let index=1;index<200;index++)state.jobs.set('history-'+index,{request:{session:'history',direction:'remote-copy',targetSession:'target',sourceDir:'/source',targetDir:'/target',name:'history'},transfer:{id:'history-'+index,session:'history',targetSession:'target',direction:'remote-copy',name:'history',total:0,done:0,state:'completed',message:'completed'},controller:new AbortController()})
 const retry=await service.enqueue(request);expect((await wait(retry)).state).toBe('completed');expect(service.list()).toHaveLength(200)
})
