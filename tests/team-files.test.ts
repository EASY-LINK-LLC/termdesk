import {describe,it,expect,vi} from 'vitest'
import {appendFile,mkdtemp,readFile,readdir,rm,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import type {SFTPWrapper} from 'ssh2'
import {TeamFiles,type TeamDialogs} from '../src/main/team/files'

const declined:TeamDialogs={
  async choose(){return undefined},
  async destination(){return undefined},
  async confirm(){return false}
}
async function isolated(callback:(path:string)=>Promise<void>){
  const folder=await mkdtemp(join(tmpdir(),'team-xfer-'))
  try{await callback(join(folder,'item.txt'))}finally{await rm(folder,{recursive:true,force:true})}
}
type Callback=(err?:Error|null,data?:unknown)=>void
const handle=Buffer.from('handle')
describe('team SFTP interruption and confirmation',()=>{
  it('never starts an operation outside its permission or after declining a native dialog',async()=>{
    const spy=vi.fn()
    const sftp={open:spy,unlink:spy,rename:spy} as unknown as SFTPWrapper
    for(const action of ['sftp.upload','sftp.download','sftp.delete','sftp.rename'] as const){
      const transfer=new TeamFiles(sftp,action,new AbortController().signal,spy,spy)
      await expect(transfer.perform({action:'sftp.list',path:'/'},declined)).rejects.toThrow(/授权范围/)
      expect(await transfer.perform({action,path:'/valid',destination:action==='sftp.rename'?'/new':undefined},declined)).toEqual({cancelled:true})
    }
    expect(spy).not.toHaveBeenCalled()
  })
  it('refuses concurrent actions and a late confirmation after a disconnect',async()=>{
    const controller=new AbortController()
    const unlink=vi.fn()
    const transfer=new TeamFiles({unlink} as unknown as SFTPWrapper,'sftp.delete',controller.signal,vi.fn(),vi.fn())
    let resolve!:(ok:boolean)=>void
    const req={action:'sftp.delete',path:'/file'} as const
    const pending=transfer.perform(req,{...declined,confirm:()=>new Promise(done=>{resolve=done})})
    await expect(transfer.perform(req,declined)).rejects.toThrow(/尚未结束/)
    controller.abort()
    resolve(true)
    await expect(pending).rejects.toThrow(/中断/)
    expect(unlink).not.toHaveBeenCalled()
  })
  it('aborts the upload instead of sending CLOSE when the source changes',async()=>{
    await isolated(async path=>{
      await writeFile(path,'first')
      const stop=vi.fn(),close=vi.fn()
      const sftp={
        open:(_path:string,_mode:string,_options:unknown,cb:Callback)=>cb(null,handle),
        write:(_handle:Buffer,_data:Buffer,_start:number,_len:number,_offset:number,cb:Callback)=>{
          void appendFile(path,'second').then(()=>cb(),cb)
        },close
      } as unknown as SFTPWrapper
      const transfer=new TeamFiles(sftp,'sftp.upload',new AbortController().signal,vi.fn(),stop)
      await expect(transfer.perform({action:'sftp.upload',path:'/new'},{...declined,choose:async()=>path})).rejects.toThrow(/源文件已改变/)
      expect(stop).toHaveBeenCalledOnce()
      expect(close).not.toHaveBeenCalled()
      expect(await readFile(path,'utf8')).toBe('firstsecond')
    })
  })
  it('discards a download with a changed source and releases the remote handle',async()=>{
    await isolated(async path=>{
      let version=0
      const close=vi.fn((_handle:Buffer,cb:Callback)=>cb())
      const sftp={
        open:(_path:string,_mode:string,cb:Callback)=>cb(null,handle),
        fstat:(_handle:Buffer,cb:Callback)=>cb(null,{isFile:()=>true,size:4,mtime:++version}),
        read:(_handle:Buffer,data:Buffer,_start:number,_len:number,_offset:number,cb:Callback)=>cb(null,data.write('test')),
        close
      } as unknown as SFTPWrapper
      const transfer=new TeamFiles(sftp,'sftp.download',new AbortController().signal,vi.fn(),vi.fn())
      await expect(transfer.perform({action:'sftp.download',path:'/source'},{...declined,destination:async()=>path})).rejects.toThrow(/源文件已改变/)
      expect(close).toHaveBeenCalledOnce()
      expect(await readdir(join(path,'..'))).toEqual([])
    })
  })
})
