import { beforeEach, afterEach, it, expect, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile, readFile, lstat, readdir, realpath, rename, unlink, rmdir, symlink, rm, chmod, truncate } from 'node:fs/promises'
import { createReadStream, createWriteStream } from 'node:fs'
import { Readable, PassThrough } from 'node:stream'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'
import type { SFTPWrapper } from 'ssh2'
import { FileService, fileName, localRelative, localFileName, formatFilePermissions, REMOTE_OPEN_MAX_BYTES } from '../src/main/files'
import type { Transfer } from '../src/shared/files'
let folder:string,remote:string,local:string,service:FileService,token:string
let confirm=true,events:Transfer[]=[]
let confirmation=vi.fn(async(_message:string,_detail:string)=>confirm)
const remoteFile=(p:string)=>join(remote,posix.normalize('/'+p))
const done=(p:Promise<unknown>,cb:(err?:unknown,result?:unknown)=>void)=>{void p.then(v=>cb(undefined,v)).catch(cb)}
beforeEach(async()=>{
 folder=await mkdtemp(join(tmpdir(),'termdesk-files-'));remote=join(folder,'remote');local=join(folder,'local');await mkdir(remote);await mkdir(local);confirm=true;events=[];confirmation=vi.fn(async()=>confirm)
 const attrs=async(p:string)=>{const s=await lstat(remoteFile(p));return{isDirectory:()=>s.isDirectory(),isFile:()=>s.isFile(),isSymbolicLink:()=>s.isSymbolicLink(),size:s.size,mtime:s.mtimeMs/1000,mode:s.mode}}
 const sftp={realpath:(p:string,cb:any)=>cb(undefined,p==='.'?'/':posix.normalize(p)),readdir:(p:string,cb:any)=>done(readdir(remoteFile(p)).then(names=>Promise.all(names.map(async filename=>({filename,attrs:await attrs(posix.join(p,filename))})))),cb),lstat:(p:string,cb:any)=>done(attrs(p).catch(e=>{if(e.code==='ENOENT')e.code=2;throw e}),cb),mkdir:(p:string,attrs:any,cb?:any)=>done(mkdir(remoteFile(p)),cb||attrs),rename:(a:string,b:string,cb:any)=>done(lstat(remoteFile(b)).then(()=>{throw Error('exists')},e=>{if(e.code==='ENOENT')return rename(remoteFile(a),remoteFile(b));throw e}),cb),ext_openssh_rename:(a:string,b:string,cb:any)=>done(rename(remoteFile(a),remoteFile(b)),cb),unlink:(p:string,cb:any)=>done(unlink(remoteFile(p)),cb),rmdir:(p:string,cb:any)=>done(rmdir(remoteFile(p)),cb),chmod:(p:string,mode:number,cb:any)=>done(chmod(remoteFile(p),mode),cb),createReadStream:(p:string)=>createReadStream(remoteFile(p)),createWriteStream:(p:string,options:any)=>createWriteStream(remoteFile(p),options)} as unknown as SFTPWrapper
 service=new FileService(async()=>sftp,e=>events.push(e),confirmation,folder)
 token=(await service.authorize(local)).token
})
afterEach(async()=>{service.cancelAll();await service.cleanupRemoteFiles();await rm(folder,{recursive:true,force:true})})
async function wait(id:string){await vi.waitFor(()=>expect(service.list().find(t=>t.id===id)?.state).toMatch(/completed|cancelled|failed/));return service.list().find(t=>t.id===id)!}
const request=(direction:'upload'|'download',name='中文.bin')=>({session:'memory-only',direction,root:token,localDir:'',remoteDir:'/',name})
it('browses, uploads and downloads binary/unicode files without network',async()=>{
 const data=Buffer.from([0,255,10,...Buffer.from('中文内容')]);await writeFile(join(local,'中文.bin'),data)
 expect((await service.localList(token,'')).items[0].name).toBe('中文.bin')
 const upload=await service.enqueue(request('upload'));expect((await wait(upload)).state).toBe('completed');expect(await readFile(join(remote,'中文.bin'))).toEqual(data)
 expect((await service.remoteList('memory-only','.')).items[0].size).toBe(data.length)
 expect((await service.remoteList('memory-only','.')).items[0].permissions).toMatch(/^-[rwxSsTt-]{9}$/)
 await unlink(join(local,'中文.bin'));const download=await service.enqueue(request('download'));expect((await wait(download)).state).toBe('completed');expect(await readFile(join(local,'中文.bin'))).toEqual(data)
 expect((await readdir(remote)).some(n=>n.endsWith('.part'))).toBe(false)
})
it('asks before overwrite and preserves existing files when cancelled',async()=>{
 await writeFile(join(local,'中文.bin'),'new');await writeFile(join(remote,'中文.bin'),'old');confirm=false
 expect((await wait(await service.enqueue(request('upload')))).state).toBe('cancelled');expect(await readFile(join(remote,'中文.bin'),'utf8')).toBe('old')
 expect((await wait(await service.enqueue(request('download')))).state).toBe('cancelled');expect(await readFile(join(local,'中文.bin'),'utf8')).toBe('new')
 confirm=true;expect((await wait(await service.enqueue(request('upload')))).state).toBe('completed');expect(await readFile(join(remote,'中文.bin'),'utf8')).toBe('new')
})
it.each(['upload','download'] as const)('preserves a changed %s destination after overwrite approval', async direction => {
 const name = 'updated.txt'
 await writeFile(join(local,name), 'local')
 await writeFile(join(remote,name), 'remote')
 const destination = join(direction === 'upload' ? remote : local, name)
 confirmation.mockImplementationOnce(async () => {
  await writeFile(destination, 'edited during confirmation')
  return true
 })
 const result = await wait(await service.enqueue(request(direction,name)))
 expect(result.state).toBe('failed')
 expect(result.message).toContain('目标已变化')
 expect(await readFile(destination,'utf8')).toBe('edited during confirmation')
})
it('supports mkdir/rename and empty-only directory deletion',async()=>{
 await service.mutate('memory-only','mkdir','/','test');await service.mutate('memory-only','rename','/test','renamed');expect((await service.remoteList('memory-only','/')).items[0].name).toBe('renamed')
 await writeFile(join(remote,'renamed','keep'),'keep');await expect(service.mutate('memory-only','delete','/renamed')).rejects.toThrow();expect(await readFile(join(remote,'renamed','keep'),'utf8')).toBe('keep');await service.mutate('memory-only','delete','/renamed/keep');await service.mutate('memory-only','delete','/renamed');expect((await readdir(remote)).length).toBe(0)
})
it('blocks traversal and paths outside an authorized local root',async()=>{
 await expect(service.localList(token,'../')).rejects.toThrow('路径');await expect(service.localList('unknown','')).rejects.toThrow('授权')
 await symlink(remote,join(local,'outside'));await expect(service.localList(token,'outside')).rejects.toThrow('授权')
 for(const n of ['..','a/b','a\\b','bad\0name'])expect(()=>fileName(n)).toThrow()
 expect(()=>localRelative('/etc')).toThrow();expect(()=>localRelative('a/../b')).toThrow()
})
it('opens and reuses a bounded default local directory without replacing explicit choices',async()=>{
 await mkdir(join(local,'child'));await writeFile(join(local,'child','local.txt'),'local')
 const [first,second]=await Promise.all([service.defaultLocal(local),service.defaultLocal(local)])
 expect(second.token).toBe(first.token);expect(first.label).toBe(await realpath(local))
 const chosen=await service.authorize(remote);expect(chosen.token).not.toBe(first.token)
 expect((await service.defaultLocal(local)).token).toBe(first.token)
 expect((await service.localList(first.token,'child')).items.map(item=>item.name)).toEqual(['local.txt'])
 await expect(service.localList(first.token,'../remote')).rejects.toThrow('路径')
 await symlink(remote,join(local,'outside-default'));await expect(service.localList(first.token,'outside-default')).rejects.toThrow('授权')
 service.cancelAll();await expect(service.localList(first.token,'')).rejects.toThrow('授权')
 expect((await service.defaultLocal(local)).token).not.toBe(first.token)
})
it('does not retain failed or invalidated asynchronous default directory grants',async()=>{
 await expect(service.defaultLocal(join(folder,'missing'))).rejects.toThrow()
 const pending=service.defaultLocal(local);service.cancelAll()
 await expect(pending).rejects.toThrow('授权已失效')
 const recovered=await service.defaultLocal(local);expect((await service.localList(recovered.token,'')).items).toEqual([])
})
it('does not follow symlinks or replace directory targets during transfers',async()=>{
 await writeFile(join(local,'real'),'real');await symlink(join(local,'real'),join(local,'中文.bin'));expect((await wait(await service.enqueue(request('upload')))).state).toBe('failed')
 await unlink(join(local,'中文.bin'));await writeFile(join(local,'中文.bin'),'real');await mkdir(join(remote,'中文.bin'));expect((await wait(await service.enqueue(request('upload')))).state).toBe('failed');expect((await lstat(join(remote,'中文.bin'))).isDirectory()).toBe(true)
})
it('cancels queued and active transfers without publishing success',async()=>{
 const names=['a.bin','b.bin','c.bin'];await Promise.all(names.map(name=>writeFile(join(local,name),Buffer.alloc(8000000))));const ids=await Promise.all(names.map(name=>service.enqueue({...request('upload'),name})));for(const id of ids)service.cancel(id);for(const id of ids)expect((await wait(id)).state).toBe('cancelled');expect(events.some(t=>t.state==='completed')).toBe(false)
})

it('rejects Windows stream/device names for local targets',()=>{for(const value of ['a:stream','CON','NUL.txt','COM1.bin','file.','file '])expect(()=>localFileName(value,'win32')).toThrow();expect(localFileName('中文.bin','win32')).toBe('中文.bin')})
it('canonicalizes and deduplicates Windows-style casing aliases from native file drops',async context=>{
 await writeFile(join(local,'CanonicalName.txt'),'native drop')
 const alias=join(local,'canonicalname.TXT')
 if(!await lstat(alias).catch(()=>undefined)){context.skip();return}
 const descriptor=Object.getOwnPropertyDescriptor(process,'platform')!
 Object.defineProperty(process,'platform',{...descriptor,value:'win32'})
 try{
  const result=await service.enqueueDropped('memory-only','/',[alias,join(local,'CanonicalName.txt')])
  expect(result.error).toBeUndefined();expect(result.jobs).toHaveLength(1);expect(result.jobs[0].name).toBe('CanonicalName.txt')
  expect((await wait(result.jobs[0].id)).state).toBe('completed')
  expect(await readFile(join(remote,'CanonicalName.txt'),'utf8')).toBe('native drop')
 }finally{Object.defineProperty(process,'platform',descriptor)}
})
it('formats remote permission bits including special executable bits without inventing missing permissions',()=>{
 expect(formatFilePermissions(0o040755,'directory')).toBe('drwxr-xr-x')
 expect(formatFilePermissions(0o100600,'file')).toBe('-rw-------')
 expect(formatFilePermissions(0o120777,'symlink')).toBe('lrwxrwxrwx')
 expect(formatFilePermissions(0o107777,'file')).toBe('-rwsrwsrwt')
 expect(formatFilePermissions(0o107666,'file')).toBe('-rwSrwSrwT')
 expect(formatFilePermissions(0o010600,'other')).toBe('prw-------')
 for(const invalid of [undefined,null,NaN,-1,0o200000,1.5,'644'])expect(formatFilePermissions(invalid,'file')).toBeUndefined()
})
it('confirms chmod with its endpoint, path and octal mode and refuses links or invalid modes',async()=>{
 await writeFile(join(remote,'permissions.txt'),'test');await chmod(join(remote,'permissions.txt'),0o600)
 confirm=false;expect(await service.chmod('memory-only','/permissions.txt',0o640,'qa-user@198.51.100.7:22')).toBe(false)
 expect((await lstat(join(remote,'permissions.txt'))).mode&0o777).toBe(0o600)
 expect(confirmation).toHaveBeenCalledWith('更改远程权限？',expect.stringContaining('qa-user@198.51.100.7:22\n/permissions.txt\n权限：0640'))
 confirm=true;expect(await service.chmod('memory-only','/permissions.txt',0o640)).toBe(true);expect((await lstat(join(remote,'permissions.txt'))).mode&0o777).toBe(0o640)
 await symlink('permissions.txt',join(remote,'permissions-link'));await expect(service.chmod('memory-only','/permissions-link',0o600)).rejects.toThrow('符号链接')
 await expect(service.chmod('memory-only','/child/..',0o600)).rejects.toThrow('根目录')
 for(const mode of [-1,0o10000,1.5,NaN])await expect(service.chmod('memory-only','/permissions.txt',mode)).rejects.toThrow('权限')
})
it('returns explicit delete cancellation so callers can stop a batch without changing later items',async()=>{
 await writeFile(join(remote,'first'),'first');await writeFile(join(remote,'second'),'second');confirm=false
 const visited:string[]=[];for(const name of ['first','second']){visited.push(name);if(await service.mutate('memory-only','delete','/'+name)===false)break}
 expect(visited).toEqual(['first']);expect(confirmation).toHaveBeenCalledTimes(1);expect(await readdir(remote)).toEqual(['first','second'])
})
it('previews UTF-8 configuration without a local copy and rejects links, binary and oversized files',async()=>{
 await writeFile(join(remote,'unit.service'),'[Unit]\nDescription=示例')
 expect(await service.previewText('fixture','/unit.service')).toBe('[Unit]\nDescription=示例')
 await symlink('unit.service',join(remote,'linked'))
 await expect(service.previewText('fixture','/linked')).rejects.toThrow('普通配置文件')
 await writeFile(join(remote,'binary'),Buffer.from([0xff]))
 await expect(service.previewText('fixture','/binary')).rejects.toThrow('UTF-8')
 await truncate(join(remote,'binary'),1024*1024+1)
 await expect(service.previewText('fixture','/binary')).rejects.toThrow('1 MiB')
 expect(await readdir(folder)).toEqual(expect.arrayContaining(['local','remote']))
 expect((await readdir(folder)).length).toBe(2)
})
it('prepares an isolated private local copy and removes only its own temporary files',async()=>{
 const bytes=Buffer.from([0,255,10,...Buffer.from('本地副本')]);await writeFile(join(remote,'copy.txt'),bytes)
 const copy=await service.prepareRemoteFile('memory-only','/copy.txt');expect(copy.endsWith('.txt')).toBe(true);expect(await readFile(copy)).toEqual(bytes)
 if(process.platform!=='win32')expect((await lstat(copy)).mode&0o777).toBe(0o600)
 await writeFile(join(local,'keep.txt'),'keep');await service.releaseRemoteFile(join(local,'keep.txt'));expect(await readFile(join(local,'keep.txt'),'utf8')).toBe('keep')
 await service.cleanupRemoteFiles();await expect(lstat(copy)).rejects.toThrow();expect(await readFile(join(remote,'copy.txt'))).toEqual(bytes)
})
it('rejects remote directories, links, roots and oversized files before opening local copies',async()=>{
 await mkdir(join(remote,'directory'));await writeFile(join(remote,'small.txt'),'small');await symlink('small.txt',join(remote,'link.txt'))
 await expect(service.prepareRemoteFile('memory-only','/directory')).rejects.toThrow('普通文件');await expect(service.prepareRemoteFile('memory-only','/link.txt')).rejects.toThrow('符号链接');await expect(service.prepareRemoteFile('memory-only','/')).rejects.toThrow('普通文件')
 await writeFile(join(remote,'large.bin'),'');await truncate(join(remote,'large.bin'),REMOTE_OPEN_MAX_BYTES+1);await expect(service.prepareRemoteFile('memory-only','/large.bin')).rejects.toThrow('20 MiB')
 expect((await readdir(folder)).some(name=>name.startsWith('termdesk-open-'))).toBe(false)
})
it('enforces the open limit while streaming even if remote size metadata is stale',async()=>{
 const sftp={lstat:(_path:string,cb:any)=>cb(null,{isFile:()=>true,isSymbolicLink:()=>false,size:1}),createReadStream:()=>Readable.from([Buffer.alloc(REMOTE_OPEN_MAX_BYTES+1)])} as unknown as SFTPWrapper
 service=new FileService(async()=>sftp,()=>{},confirmation,folder);await expect(service.prepareRemoteFile('memory-only','/growing.txt')).rejects.toThrow('20 MiB')
 const directories=(await readdir(folder)).filter(name=>name.startsWith('termdesk-open-'));for(const name of directories)expect(await readdir(join(folder,name))).toEqual([])
})
it('cancels only the pending open operation for its SSH session',async()=>{
 const pending=new PassThrough();let opened=false
 const sftp={lstat:(_path:string,cb:any)=>cb(null,{isFile:()=>true,isSymbolicLink:()=>false,size:5}),createReadStream:(path:string)=>{if(path==='/wait.txt'){opened=true;return pending}return Readable.from(['ready'])}} as unknown as SFTPWrapper
 service=new FileService(async()=>sftp,()=>{},confirmation,folder);const waiting=service.prepareRemoteFile('closing-session','/wait.txt');const rejected=expect(waiting).rejects.toThrow('已取消打开')
 await vi.waitFor(()=>expect(opened).toBe(true));service.cancelSession('another-session');expect(pending.destroyed).toBe(false)
 const copy=await service.prepareRemoteFile('another-session','/ready.txt');service.cancelSession('closing-session');await rejected
 expect(pending.destroyed).toBe(true);expect(await readFile(copy,'utf8')).toBe('ready')
})
it('routes directory uploads and downloads through the transfer queue with cumulative byte progress',async()=>{
 await mkdir(join(local,'tree','nested'),{recursive:true});await writeFile(join(local,'tree','one.txt'),'one');await writeFile(join(local,'tree','nested','two.txt'),'two')
 const upload=await wait(await service.enqueue(request('upload','tree')));expect(upload.state).toBe('completed');expect(upload.done).toBe(6);expect(upload.total).toBe(6)
 expect(await readFile(join(remote,'tree','nested','two.txt'),'utf8')).toBe('two');expect(events.some(event=>event.id===upload.id&&event.total===6&&event.done===6)).toBe(true)
 await rm(join(local,'tree'),{recursive:true});const download=await wait(await service.enqueue(request('download','tree')));expect(download.state).toBe('completed');expect(download.done).toBe(6)
 expect(await readFile(join(local,'tree','one.txt'),'utf8')).toBe('one');expect(await readFile(join(local,'tree','nested','two.txt'),'utf8')).toBe('two')
})
it('keeps directory cancellation and controlled link errors visible at the queue boundary',async()=>{
 await mkdir(join(local,'tree'));await writeFile(join(local,'tree','one.txt'),'one');await mkdir(join(remote,'tree'));await writeFile(join(remote,'tree','keep.txt'),'keep');confirm=false
 const cancelled=await wait(await service.enqueue(request('upload','tree')));expect(cancelled.state).toBe('cancelled');expect(cancelled.message).toContain('取消');expect(await readdir(join(remote,'tree'))).toEqual(['keep.txt'])
 confirm=true;await symlink('../tree/one.txt',join(local,'tree','link.txt'));const failed=await wait(await service.enqueue(request('upload','tree')));expect(failed.state).toBe('failed');expect(failed.message).toContain('符号链接');expect(await readFile(join(remote,'tree','keep.txt'),'utf8')).toBe('keep')
})
it('rejects chmod on special remote objects before asking for confirmation',async()=>{
 const special={lstat:(_path:string,cb:any)=>cb(null,{isFile:()=>false,isDirectory:()=>false,isSymbolicLink:()=>false}),chmod:vi.fn()} as unknown as SFTPWrapper
 const restricted=new FileService(async()=>special,()=>{},confirmation,folder);await expect(restricted.chmod('memory-only','/device',0o600)).rejects.toThrow('普通文件或目录')
 expect(confirmation).not.toHaveBeenCalled();expect(special.chmod).not.toHaveBeenCalled()
})

it('rejects a file replaced by a directory during chmod confirmation',async()=>{
 const target=join(remote,'changed')
 await writeFile(target,'test')
 confirmation.mockImplementationOnce(async()=>{await unlink(target);await mkdir(target);return true})
 await expect(service.chmod('memory-only','/changed',0o600)).rejects.toThrow('目标类型已变化')
})
it.each([6,7,'EPIPE'])('explains a dropped SFTP channel during file operations (%s)',async code=>{
 const sftp={lstat:(_path:string,cb:any)=>cb(Object.assign(Error('private fixture'),{code}))} as unknown as SFTPWrapper
 const offline=new FileService(async()=>sftp,()=>{},confirmation,folder)
 await expect(offline.chmod('memory-only','/file',0o600)).rejects.toThrow(/^SFTP 连接已断开，请重新连接$/)
})
