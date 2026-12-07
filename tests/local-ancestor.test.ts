import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir, userInfo } from 'node:os'
import { join, resolve, win32 } from 'node:path'
import { Readable, Writable } from 'node:stream'
import type { SFTPWrapper } from 'ssh2'
import { FileService, localAncestorPath, localHomeDirectory } from '../src/main/files'

let base:string,account:string,documents:string,codex:string,service:FileService
beforeEach(async()=>{
 base=await realpath(await mkdtemp(join(tmpdir(),'termdesk-ancestor-')));account=join(base,'account');documents=join(account,'Documents');codex=join(documents,'Codex')
 await mkdir(codex,{recursive:true});await writeFile(join(codex,'selected.txt'),'selected');await mkdir(join(documents,'sibling'))
 const bytes=Buffer.from('remote'),attrs={size:bytes.length,mtime:1,isFile:()=>true,isDirectory:()=>false,isSymbolicLink:()=>false}
 const sftp={lstat:(path:string,callback:any)=>path==='/remote.txt'?callback(null,attrs):callback(Object.assign(new Error('missing'),{code:2})),createReadStream:()=>Readable.from([bytes]),createWriteStream:()=>{const writer=new Writable({write(_chunk,_encoding,next){next()}});queueMicrotask(()=>writer.emit('open'));return writer},rename:(_from:string,_to:string,callback:any)=>callback(null),unlink:(_path:string,callback:any)=>callback(null)} as unknown as SFTPWrapper
 service=new FileService(async()=>sftp,()=>{},async()=>true,base)
})
afterEach(async()=>{service.cancelAll();await vi.waitFor(()=>expect(service.list().every(job=>!['running','queued'].includes(job.state))).toBe(true));await rm(base,{recursive:true,force:true})})

it('opens only actual ancestors of a valid browser root and retains the original root',async()=>{
 const root=await service.authorize(codex),parent=await service.localAncestor(root.token,1)
 expect(parent.root.label).toBe(documents);expect(parent.listing.path).toBe('');expect(parent.listing.items.map(item=>item.name).sort()).toEqual(['Codex','sibling'])
 expect((await service.localList(root.token,'')).items.map(item=>item.name)).toEqual(['selected.txt'])
 const higher=await service.localAncestor(root.token,2);expect(higher.root.label).toBe(account);expect(higher.listing.items.map(item=>item.name)).toEqual(['Documents'])
 for(const invalid of [0,-1,0.5,Infinity,2049])await expect(service.localAncestor(root.token,invalid)).rejects.toThrow('层数')
 await expect(service.localAncestor('unknown',1)).rejects.toThrow('授权')
})

it('reuses an already authorized ancestor at capacity and refuses expansion without evicting a root',async()=>{
 const existing=await service.authorize(documents),root=await service.authorize(codex);for(let index=0;index<30;index++)await service.authorize(codex)
 expect((await service.localAncestor(root.token,1)).root.token).toBe(existing.token)
 await expect(service.localAncestor(root.token,2)).rejects.toThrow('上限')
 expect((await service.localList(root.token,'')).items[0].name).toBe('selected.txt');expect((await service.localList(existing.token,'')).items).toHaveLength(2)
})

it('does not grant ancestor browsing from Finder private upload or download capabilities',async()=>{
 const uploaded=await service.enqueueDropped('sftp','/',[join(codex,'selected.txt')]);expect((await service.waitForTransfer(uploaded.jobs[0].id)).state).toBe('completed')
 const upload=uploaded.jobs[0].request;if(upload.direction==='remote-copy')throw Error('unexpected request')
 await expect(service.localAncestor(upload.root,1)).rejects.toThrow('授权')
 const downloaded=await service.enqueuePromisedDownload('sftp','/','remote.txt',join(codex,'received.txt'),'file');expect((await service.waitForTransfer(downloaded.id)).state).toBe('completed')
 if(downloaded.request.direction==='remote-copy')throw Error('unexpected request')
 await expect(service.localAncestor(downloaded.request.root,1)).rejects.toThrow('授权');expect(await readFile(join(codex,'received.txt'),'utf8')).toBe('remote')
})

it('refuses a root replaced by a symbolic link and rejects window-invalidated operations',async()=>{
 const root=await service.authorize(codex);await rename(codex,join(documents,'moved'));await symlink(join(documents,'moved'),codex)
 await expect(service.localAncestor(root.token,1)).rejects.toThrow('路径已改变')
 const fresh=await service.authorize(join(documents,'moved')),pending=service.localAncestor(fresh.token,1);service.cancelAll()
 await expect(pending).rejects.toThrow('授权已失效');await expect(service.localList(fresh.token,'')).rejects.toThrow('授权')
})

it('removes a failed temporary ancestor grant while preserving its source capability',async()=>{
 const root=await service.authorize(codex),listing=vi.spyOn(service,'localList').mockRejectedValueOnce(new Error('目录超过 20000 项'))
 await expect(service.localAncestor(root.token,1)).rejects.toThrow('20000');listing.mockRestore()
 for(let index=0;index<31;index++)await service.authorize(codex)
 expect((await service.localList(root.token,'')).items[0].name).toBe('selected.txt')
 await expect(service.localAncestor(root.token,1)).rejects.toThrow('上限')
})

it('stops ancestor traversal at Windows drive and UNC share roots',()=>{
 expect(localAncestorPath('C:\\Users\\name\\Documents',2,win32.dirname)).toBe('C:\\Users')
 expect(()=>localAncestorPath('C:\\',1,win32.dirname)).toThrow('没有更多上级')
 const share='\\\\server\\share\\'
 expect(localAncestorPath(share+'folder',1,win32.dirname)).toBe(share)
 expect(()=>localAncestorPath(share,1,win32.dirname)).toThrow('没有更多上级')
})

it('prefers the platform account home and falls back only when that source is unavailable or invalid',()=>{
 const actual=join(base,'account-home'),fallback=vi.fn(()=>join(base,'electron-home'))
 expect(localHomeDirectory(fallback,()=>actual)).toBe(resolve(actual));expect(fallback).not.toHaveBeenCalled()
 expect(localHomeDirectory(fallback,()=>{throw Error('account database unavailable')})).toBe(resolve(join(base,'electron-home')))
 expect(localHomeDirectory(fallback,()=>'relative')).toBe(resolve(join(base,'electron-home')))
 expect(localHomeDirectory(()=>{throw Error('fallback should not run')})).toBe(resolve(userInfo().homedir))
})
