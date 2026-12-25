import {describe,expect,it,vi} from 'vitest'
import {createHash,randomBytes,verify} from 'node:crypto'
import {mkdtemp,readFile,readdir,rm,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join,dirname} from 'node:path'
import {sessionKey} from '../src/main/team/device'
import {TeamTerminal,type TeamTicket} from '../src/main/team/gateway'
import {credentialProof} from '../src/main/team/proof'
import {DesktopProtocol} from '../src/main/team/rdp'
import {remote,saveNewFile,type TeamDialogs} from '../src/main/team/files'
import type {TeamAction,TeamGrant,TeamRdpPolicy} from '../src/shared/team'
import ssh2 from 'ssh2'

describe('restricted gateway channels',()=>{
  it('binds credential proof to the ephemeral key, session, gateway, ticket and nonce',()=>{
    const device=sessionKey()
    const key=device.key
    try{
      const ticket={ticket:'test-fixture',gateway_id:'gateway-8',session_id:'session-4'} as TeamTicket
      const nonce=randomBytes(32).toString('base64')
      const hash=createHash('sha256').update(ticket.ticket).digest('hex')
      const parsed=ssh2.utils.parseKey(key)
      if(parsed instanceof Error)throw Error('test key unavailable')
      const signature=Buffer.from(credentialProof(ticket,nonce,key).trim(),'base64')
      const raw=['OpsDesk/Credential/v1',ticket.session_id,ticket.gateway_id,hash,nonce,'']
      expect(verify(null,Buffer.from(raw.join('\n')),parsed.getPublicPEM(),signature)).toBe(true)
      for(const index of [0,1,2,3,4]){
        const changed=raw.slice()
        changed[index]+='.'
        expect(verify(null,Buffer.from(changed.join('\n')),parsed.getPublicPEM(),signature)).toBe(false)
      }
      for(const invalid of ['','abc',nonce+'\n',nonce.slice(0,-1)])expect(()=>credentialProof(ticket,invalid,key)).toThrow()
    }finally{key.fill(0)}
  })
  it('parses the gateway policy before forwarding frames and restricts redirection to authorized streams',()=>{
    const data:Buffer[]=[],policies:TeamRdpPolicy[]=[]
    const desktop=new DesktopProtocol(p=>policies.push(p),v=>data.push(v))
    expect(()=>desktop.write(['key','10','1'])).toThrow()
    for(const c of '14.opsdesk-policy,1.0,1.1,1.0')desktop.read(Buffer.from(c))
    expect(policies).toHaveLength(0)
    desktop.read(Buffer.from(';4.sync,1.3;'))
    expect(policies).toEqual([{clipboard:false,files:true,devices:false}])
    expect(Buffer.concat(data).toString()).toBe('4.sync,1.3;')
    expect(desktop.write(['mouse','0','0','0'])).toBe('5.mouse,1.0,1.0,1.0;')
    expect(desktop.write(['file','4','application/octet-stream','😀.txt'])).toContain('5.😀.txt;')
    for(const op of [
      ['clipboard','5','text/plain'],['file','4','application/octet-stream','new.txt'],
      ['file','6','application/octet-stream','/tmp/new.txt'],['blob','0','b2s='],['end','0'],
      ['mouse','-1','2','2'],['key','0','4'],['pipe','9','audio/ogg'],['connect','host']
    ])expect(()=>desktop.write(op)).toThrow()
    expect(desktop.write(['blob','4','b2s='])).toBe('4.blob,1.4,4.b2s=;')
    expect(desktop.write(['end','4'])).toBe('3.end,1.4;')
    expect(()=>desktop.write(['blob','4','b2s='])).toThrow()
    expect(()=>new DesktopProtocol(()=>{},()=>{}).read(Buffer.from('14.opsdesk-policy,1.1,1.2,1.0;'))).toThrow()
  })
  it('accepts absolute paths only within the virtual root',()=>{
    for(const path of ['/', '/子目录/内容.txt','/file test'])expect(remote(path,true)).toBe(true)
    for(const path of ['/','.', '../up','//host','/dir/../file','/dir/./file','/dir/','/file\\','/\u202eexe','/\0'])expect(remote(path)).toBe(false)
  })
  it('preserves existing files and leaves no incomplete file on interruption',async()=>{
    const temp=await mkdtemp(join(tmpdir(),'termdesk-file-'))
    const file=join(temp,'saved.txt')
    const controller=new AbortController()
    try{
      await saveNewFile(file,controller.signal,f=>f.writeFile('one'))
      await expect(saveNewFile(file,controller.signal,f=>f.writeFile('two'))).rejects.toThrow()
      await expect(saveNewFile(join(temp,'cancelled.txt'),controller.signal,async f=>{
        await f.writeFile('partial')
        controller.abort()
      })).rejects.toThrow()
      expect(await readFile(file,'utf8')).toBe('one')
      expect(await readdir(temp)).toEqual(['saved.txt'])
    }finally{await rm(temp,{recursive:true,force:true})}
  })
})

it.skipIf(!process.env.OPSDESK_PROTOCOL_FIXTURE)('uses the Go gateway and credential issuer for fixed SSH, restricted desktop and all SFTP actions',async()=>{
  const path=process.env.OPSDESK_PROTOCOL_FIXTURE!
  const dir=dirname(path)
  const {sessions}=JSON.parse(await readFile(path,'utf8')) as {sessions:Record<TeamAction,TeamTicket&{private_key:string}>}
  const source=join(dir,'client-source'),target=join(dir,'client-received')
  const content=randomBytes(1024*100)
  await writeFile(source,content,{flag:'wx',mode:0o600})
  const expected='/team-file.tmp',changed='/team-changed.tmp'
  for(const action of ['ssh.exec','sftp.upload','sftp.list','sftp.download','sftp.rename','sftp.delete','rdp.connect'] as const){
    const ticket=sessions[action]
    if(ticket.gateway_host!=='127.0.0.1'||dirname(ticket.private_key)!==dir||ticket.credential_proof!==true||ticket.action!==action)
      throw Error('Expected isolated loopback fixture with credential proof')
    const key=await readFile(ticket.private_key)
    const grant={action,gateway_id:ticket.gateway_id,command_id:action==='ssh.exec'?'uptime':undefined} as TeamGrant
    const dialogs:TeamDialogs={async choose(){return source},async destination(){return target},async confirm(){return true}}
    let done!:()=>void,data='',policy:TeamRdpPolicy|undefined
    const close=new Promise<void>(resolve=>{done=resolve})
    const session=new TeamTerminal(action,event=>{
      if(event.type==='data'||event.type==='rdp')data+=Buffer.from(event.data).toString('utf8')
      else if(event.type==='rdp-policy')policy=event.policy
      else if(event.type==='closed')done()
    },()=>{})
    try{
      await session.connect(ticket,ticket.gateway_id,key,80,24,grant,dialogs)
      expect(()=>session.write('input')).toThrow()
      switch(action){
        case 'ssh.exec':
          await close
          expect(data).toMatch(/^test observation /)
          break
        case 'sftp.upload':
          await expect(session.file({action:'sftp.delete',path:expected})).rejects.toThrow()
          expect((await session.file({action,path:expected})).bytes).toBe(content.length)
          expect((await readFile(join(dir,'files',expected))).equals(content)).toBe(true)
          break
        case 'sftp.list':{
          const items=(await session.file({action,path:'/'})).items!
          expect(items.map(i=>i.name).sort()).toEqual(['hello.txt',expected.slice(1)])
          break
        }
        case 'sftp.download':
          expect((await session.file({action,path:expected})).bytes).toBe(content.length)
          expect((await readFile(target)).equals(content)).toBe(true)
          break
        case 'sftp.rename':
          await session.file({action,path:expected,destination:changed})
          expect((await readFile(join(dir,'files',changed))).equals(content)).toBe(true)
          break
        case 'sftp.delete':
          await session.file({action,path:changed})
          expect(await readdir(join(dir,'files'))).toEqual(['hello.txt'])
          break
        case 'rdp.connect':
          expect(policy).toEqual({clipboard:false,files:false,devices:false})
          await vi.waitFor(()=>expect(data).toContain('4.sync,3.125;'),{timeout:5000})
          expect(data).toContain('4.size,1.0,4.1280,3.800;')
          expect(data).toContain('5.cfill')
          expect(()=>session.rdp(['clipboard','3','text/plain'])).toThrow()
          expect(()=>session.rdp(['file','3','application/octet-stream','test.txt'])).toThrow()
          session.rdp(['sync','125'])
          session.rdp(['key','65','1'])
          await vi.waitFor(()=>expect(data).toContain('4.sync,3.126;'),{timeout:5000})
          session.rdp(['disconnect'])
          await close
          break
      }
    }finally{session.close();key.fill(0)}
  }
},50000)
