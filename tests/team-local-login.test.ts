import {it,expect,vi} from 'vitest'
import {readFile} from 'node:fs/promises'
import {dirname,join} from 'node:path'
import {prepareLocal} from '../src/main/team/localLogin'
import {TeamTerminal} from '../src/main/team/gateway'
import {sessionKey} from '../src/main/team/device'
import type {TeamGrant} from '../src/shared/team'

const grant={local:{address:'127.0.0.1',port:22,host_key:'pin'},grant_id:'grant',asset_id:'host',account_id:'user',username:'deploy',action:'ssh.connect'} as TeamGrant
const scope={...grant,...grant.local,session_id:'review'}
it('releases the temporary password once and only for the approved target',async()=>{
  for(const field of ['username','action','account_id','asset_id','grant_id','session_id','host_key','address','port']){
    const login=prepareLocal(grant,'review',{password:'test-only'})
    expect(()=>login.reply(JSON.stringify({...scope,[field]:'changed'}))).toThrow()
  }
  const login=prepareLocal(grant,'review',{password:'test-only'})
  expect(login.complete()).toBe(false)
  expect(JSON.parse(await login.reply(JSON.stringify(scope)))).toEqual({password:'test-only'})
  expect(login.complete()).toBe(true)
  expect(()=>login.reply(JSON.stringify(scope))).toThrow()
})
it('never returns a private key and rejects arbitrary signing requests',async()=>{
  const key=sessionKey().key
  try{
    const login=prepareLocal(grant,'review',{privateKey:key.toString()})
    expect(Object.keys(JSON.parse(await login.reply(JSON.stringify(scope))))).toEqual(['public_key'])
    expect(()=>login.reply(JSON.stringify({algorithm:'ssh-ed25519',data:'AAAAAA=='}))).toThrow()
  }finally{key.fill(0)}
})
it('offers only the selected hardware key and signs a matching login once',async()=>{
  const algorithm='sk-ssh-ed25519@openssh.com'
  const field=(value:string|Buffer)=>{
    const bytes=Buffer.from(value)
    const size=Buffer.alloc(4)
    size.writeUInt32BE(bytes.length)
    return Buffer.concat([size,bytes])
  }
  const blob=Buffer.concat([field(algorithm),field(Buffer.alloc(32)),field('ssh:test')])
  const sign=vi.fn(async(_data:Buffer)=>Buffer.alloc(69))
  const hardware={publicKey:algorithm+' '+blob.toString('base64'),sign}
  const request=(user:string)=>JSON.stringify({algorithm,data:Buffer.concat([
    field(Buffer.alloc(32)),Buffer.from([50]),field(user),field('ssh-connection'),field('publickey'),
    Buffer.from([1]),field(algorithm),field(blob)
  ]).toString('base64')})
  expect(()=>prepareLocal({...grant,action:'rdp.connect'},'review',{hardware})).toThrow()
  const denied=prepareLocal(grant,'review',{hardware})
  denied.reply(JSON.stringify(scope))
  expect(()=>denied.reply(request('other'))).toThrow()
  expect(sign).not.toHaveBeenCalled()
  const login=prepareLocal(grant,'review',{hardware})
  expect(JSON.parse(await login.reply(JSON.stringify(scope)))).toEqual({public_key:blob.toString('base64')})
  const reply=login.reply(request(grant.username))
  expect(login.complete()).toBe(false)
  expect(()=>login.reply(request(grant.username))).toThrow()
  expect(Object.keys(JSON.parse(await reply))).toEqual(['signature'])
  expect(sign).toHaveBeenCalledTimes(1)
  expect(login.complete()).toBe(true)
})
it.skipIf(!process.env.OPSDESK_LOCAL_FIXTURE)('authenticates local passwords and keys through the Go gateway and keeps file and desktop policy',async()=>{
  const path=process.env.OPSDESK_LOCAL_FIXTURE!
  const {cases,password}=JSON.parse(await readFile(path,'utf8'))
  for(const entry of cases){
    const {mode,action,target}=entry
    const ticket={...entry.ticket,action,credential_proof:true,local_credential:true}
    const dir=join(dirname(path),mode)
    if(ticket.gateway_host!=='127.0.0.1'||dirname(ticket.private_key)!==dir)throw Error('invalid fixture')
    const grant:TeamGrant={action,grant_id:entry.grant,account_id:target.account_id,asset_id:target.asset_id,username:target.username,
      local:{address:target.address,port:target.port,host_key:target.host_key},gateway_id:ticket.gateway_id,
      name:'test',expires_at:ticket.expires_at,gateway_status:'online'}
    const login=prepareLocal(grant,ticket.session_id,mode==='key'?{privateKey:await readFile(join(dir,'target.key'),'utf8')}:{password})
    const key=await readFile(ticket.private_key)
    let data=''
    const session=new TeamTerminal('test',e=>{
      if(e.type==='data'||e.type==='rdp')data+=Buffer.from(e.data).toString()
    },()=>{})
    try{
      await session.connect(ticket,ticket.gateway_id,key,80,24,grant,{async choose(){return undefined},async destination(){return undefined},async confirm(){return false}},login)
      expect(login.complete()).toBe(true)
      if(mode==='rdp'){
        await vi.waitFor(()=>expect(data).toContain('4.sync,3.125;'))
        session.rdp(['disconnect'])
      }else if(mode==='sftp'){
        expect((await session.file({action:'sftp.list',path:'/'})).items?.map(i=>i.name)).toEqual(['hello.txt'])
      }else{
        session.write('opsdesk-test\nexit\n')
        await vi.waitFor(()=>expect(data).toBe('echo:opsdesk-test\n'))
      }
    }finally{login.clear();session.close();key.fill(0)}
  }
},30000)
