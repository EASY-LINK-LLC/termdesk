import { it, expect, vi } from 'vitest'
import { Duplex } from 'node:stream'
import { generateKeyPairSync, createHash } from 'node:crypto'
import { Client, Server, type ConnectConfig } from 'ssh2'
import type { Socket } from 'node:net'
import { mkdtemp, readFile, writeFile, rm, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'
import { SshSessions } from '../src/main/ssh'
import { FileService } from '../src/main/files'
function pair(){let a:Duplex,b:Duplex;a=new Duplex({read(){},write(c,_e,done){setImmediate(()=>{b.push(Buffer.from(c));done()})},final(done){b.push(null);done()}});b=new Duplex({read(){},write(c,_e,done){setImmediate(()=>{a.push(Buffer.from(c));done()})},final(done){a.push(null);done()}});return[a,b]}
it('round trips binary data through a real SSH/SFTP protocol over memory streams, without TCP',async()=>{
 const [a,b]=pair(), files=new Map<string,Buffer>(),handles=new Map<string,string>()
 const {privateKey}=generateKeyPairSync('rsa',{modulusLength:2048,privateKeyEncoding:{type:'pkcs1',format:'pem'},publicKeyEncoding:{type:'pkcs1',format:'pem'}})
 const server=new Server({hostKeys:[privateKey]},connection=>{
  connection.on('error',()=>{});connection.on('authentication',ctx=>ctx.method==='password'?ctx.accept():ctx.reject())
  connection.on('ready',()=>connection.on('session',accept=>{const session=accept();session.on('pty',ok=>ok?.());session.on('shell',ok=>ok());session.on('sftp',acceptSftp=>{
   const s=acceptSftp(),handle=(path:string)=>{const id=String(handles.size+1);handles.set(id,path);return Buffer.from(id)},pathOf=(h:Buffer)=>handles.get(h.toString())!
   const attrs=(path:string)=>({mode:path==='/'?0o40755:0o100644,uid:1000,gid:1000,size:files.get(path)?.length||0,atime:1,mtime:1})
   const directories=new Map<string,string[]>([['/home/qa-user',[]],['/home',['qa-user']],['/',['home']]])
   const listed=new Set<string>()
   s.on('REALPATH',(id:number,path:string)=>{
    if(path==='/home'){s.status(id,4);return}
    s.name(id,[{filename:path==='.'?'/home/qa-user/':path,longname:'',attrs:attrs('/')}])
   })
   s.on('OPENDIR',(id:number,path:string)=>{
    if(path==='/denied'){s.status(id,3);return}
    if(!directories.has(posix.resolve(path))){s.status(id,2);return}
    s.handle(id,handle(path))
   })
   s.on('READDIR',(id:number,h:Buffer)=>{
    const names=directories.get(posix.resolve(pathOf(h)))!
    if(!names.length||listed.has(h.toString())){s.status(id,1);return}
    listed.add(h.toString())
    s.name(id,names.map(filename=>({filename,longname:filename,attrs:attrs('/')})))
   })
   s.on('LSTAT',(id:number,path:string)=>files.has(path)||path==='/'?s.attrs(id,attrs(path)):s.status(id,2))
   s.on('STAT',(id:number,path:string)=>files.has(path)||path==='/'?s.attrs(id,attrs(path)):s.status(id,2))
   s.on('OPEN',(id:number,path:string,flags:number)=>{if(flags&8){if(flags&32&&files.has(path)){s.status(id,4);return}files.set(path,Buffer.alloc(0))}if(!files.has(path)){s.status(id,2);return}s.handle(id,handle(path))})
   s.on('WRITE',(id:number,h:Buffer,offset:number,data:Buffer)=>{const path=pathOf(h),old=files.get(path)||Buffer.alloc(0),next=Buffer.alloc(Math.max(old.length,offset+data.length));old.copy(next);data.copy(next,offset);files.set(path,next);s.status(id,0)})
   s.on('READ',(id:number,h:Buffer,offset:number,length:number)=>{const data=files.get(pathOf(h))!;if(offset>=data.length)s.status(id,1);else s.data(id,data.subarray(offset,offset+length))})
   s.on('FSTAT',(id:number,h:Buffer)=>s.attrs(id,attrs(pathOf(h))))
   s.on('CLOSE',(id:number)=>s.status(id,0))
   s.on('RENAME',(id:number,from:string,to:string)=>{if(files.has(to)){s.status(id,4);return}files.set(to,files.get(from)!);files.delete(from);s.status(id,0)})
   s.on('REMOVE',(id:number,path:string)=>{files.delete(path);s.status(id,0)})
  })}))
 })
 server.injectSocket(b as Socket)
 const realConnect=Client.prototype.connect,spy=vi.spyOn(Client.prototype,'connect').mockImplementation(function(this:Client,c:ConnectConfig){return realConnect.call(this,{...c,sock:a})})
 let connected=false
 const sessions=new SshSessions(e=>{if(e.type==='state'&&e.state==='connected')connected=true},async()=>true)
 const id=sessions.create({id:'sftp-memory',name:'sftp-memory',address:'198.51.100.7',port:22,username:'qa-user',auth:'password',tags:[],group:'',favorite:false,note:''})
 const dir=await mkdtemp(join(tmpdir(),'termdesk-sftp-protocol-')),service=new FileService(sid=>sessions.getSftp(sid),()=>{},async()=>true)
 try{
  sessions.connect(id,{password:'test-only'});await vi.waitFor(()=>expect(connected).toBe(true))
  expect((await service.remoteList(id,'.')).path).toBe('/home/qa-user')
  expect((await service.remoteList(id,'/home')).items.map(item=>item.name)).toEqual(['qa-user'])
  expect((await service.remoteList(id,'/')).items.map(item=>item.name)).toEqual(['home'])
  expect((await service.remoteList(id,'/home/qa-user')).items).toEqual([])
  await expect(service.remoteList(id,'/denied')).rejects.toThrow('无法打开 /denied：没有列出此目录的权限')
  const data=Buffer.alloc(200000);for(let i=0;i<data.length;i++)data[i]=i%256;Buffer.from('中文文件').copy(data)
  await writeFile(join(dir,'binary.bin'),data);const root=(await service.authorize(dir)).token
  const upload=await service.enqueue({session:id,direction:'upload',root,localDir:'',remoteDir:'/',name:'binary.bin'})
  await vi.waitFor(()=>expect(service.list().find(t=>t.id===upload)?.state).toBe('completed'),{timeout:5000});expect(files.get('/binary.bin')).toEqual(data)
  await unlink(join(dir,'binary.bin'));const download=await service.enqueue({session:id,direction:'download',root,localDir:'',remoteDir:'/',name:'binary.bin'})
  await vi.waitFor(()=>expect(service.list().find(t=>t.id===download)?.state).toBe('completed'),{timeout:5000})
  expect(createHash('sha256').update(await readFile(join(dir,'binary.bin'))).digest('hex')).toBe(createHash('sha256').update(data).digest('hex'))
 }finally{service.cancelAll();sessions.closeAll();spy.mockRestore();a.destroy();b.destroy();server.close();await rm(dir,{recursive:true,force:true})}
},15000)
