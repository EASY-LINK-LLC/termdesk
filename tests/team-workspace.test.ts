import {it,describe,expect,vi} from 'vitest'
import {TeamClient,teamOrigin} from '../src/main/team/api'
import {sessionKey} from '../src/main/team/device'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

const host='https://ops.test:8443',suffix='/'+'a'.repeat(32),server=host+suffix,expires_at=new Date(Date.now()+300000).toISOString()
const me={org_id:'org1',user_id:'ops1',name:'Ops',role:'member',device_id:'device1',expires_at}
const ssh='g1/u1/ssh.connect/'
const asset={asset_id:'web-01',name:'Web',gateway_id:'gw1',gateway_status:'online',access_grant_id:'g1',access_until:expires_at,enabled:true,accounts:[
  {account_id:'u1',username:'deployer',protocol:'ssh',credential_ref:'hidden-reference'},
  {account_id:'u2',username:'other',protocol:'ssh'}
]}

function client(gateway_status='online'){
  const send=vi.fn(async(url:string,init:RequestInit)=>{
    if(!url.startsWith(server+'/api/v1/'))throw Error()
    const path=url.slice(server.length+7)
    const content:Record<string,unknown>={
      '/me':me,'/assets':{items:[{...asset,gateway_status}]},
      '/session-tickets':{ticket:'transient',action:'ssh.connect'}
    }
    if(!content[path])throw Error('wrong path')
    return Response.json(content[path])
  })
  const subject:TeamClient=new TeamClient(server,send,vi.fn())
  return {subject,send}
}
describe('team session isolation',()=>{
  it('rejects identity changes on refresh before reading any more grants',async()=>{
    for(const change of [{role:'security'},{user_id:'other'},{device_id:'other'},{org_id:'other'}]){
      const {subject,send}=client()
      const initial=await subject.load()
      expect(initial.me).not.toHaveProperty('organizations')
      send.mockClear().mockResolvedValueOnce(Response.json({...me,...change}))
      await expect(subject.load()).rejects.toThrow(/登录身份/)
      expect(send).toHaveBeenCalledTimes(1)
    }
  })
  it('verifies the logged-in PIV mode and instance with the service, never renderer fields',async()=>{
    const {subject,send}=client()
    const user={...me,role:'admin',auth_mode:'piv',instance_id:'e'.repeat(32)}
    send.mockResolvedValueOnce(Response.json(user))
    const snapshot=await subject.load()
    expect(snapshot.me).not.toHaveProperty('auth_mode')
    expect(snapshot.me).not.toHaveProperty('instance_id')
    for(const auth_mode of [undefined,'password','hardware','piv']){
      send.mockResolvedValueOnce(Response.json({...user,auth_mode}))
      await expect(subject.verifiedPiv(user.instance_id)).resolves.toBe(auth_mode==='piv')
    }
    for(const change of [{instance_id:'a'.repeat(32)},{device_id:'other'},{org_id:'org2'},{role:'ops'},{user_id:'ops2'},
      {expires_at:new Date(Date.now()-1000).toISOString()}]){
      send.mockResolvedValueOnce(Response.json({...user,...change}))
      await expect(subject.verifiedPiv(user.instance_id)).rejects.toThrow(/变更/)
    }
  })
  it('requires the HTTPS installation address',()=>{
    expect(teamOrigin(server+'/')).toBe(server)
    expect(teamOrigin(server)).toBe(server)
    expect(teamOrigin('https://ops.test:443'+suffix)).toBe('https://ops.test'+suffix)
    expect(teamOrigin('https://[::1]:8443'+suffix)).toBe('https://[::1]:8443'+suffix)
    for(const name of [host,host+'/',host+'/login','http://ops.test'+suffix,'https://user@ops.test'+suffix,server+'/api',server+'?token',server+'#frag',server+'\n'])expect(()=>teamOrigin(name)).toThrow()
  })
  it('groups accounts by asset and filters secret references before IPC',async()=>{
    const {subject,send}=client()
    const snapshot=await subject.load()
    expect(snapshot.grants).toHaveLength(1)
    expect(snapshot.grants[0].accounts.map(a=>a.username)).toEqual(['deployer','other'])
    await expect(subject.ticket('g1/u1/rdp.connect/')).rejects.toThrow()
    expect(JSON.stringify(snapshot)).not.toContain('hidden-reference')
    await expect(subject.ticket('other')).rejects.toThrow()
    await subject.ticket(ssh)
    const [url,init]=send.mock.calls.at(-1)!
    expect(url).toBe(server+'/api/v1/session-tickets')
    expect(init).toMatchObject({redirect:'error',method:'POST',headers:{'Idempotency-Key':expect.any(String)}})
    expect(send.mock.calls.every(([,request])=>!new Headers(request.headers).has('X-Organization-ID'))).toBe(true)
    expect(JSON.parse(String(init.body))).toEqual({asset_id:'web-01',account_id:'u1',grant_id:'g1',action:'ssh.connect',ssh_key:subject.publicKey,device_id:'device1'})
    expect(JSON.stringify(snapshot)).not.toContain('transient')
    subject.stop()
    await expect(subject.ticket(ssh)).rejects.toThrow()
  })
  it('never requests a ticket for offline gateway or unrelated grant',async()=>{
    const {subject,send}=client('offline')
    await subject.load()
    await expect(subject.ticket(ssh)).rejects.toThrow(/连接服务/)
    await expect(subject.ticket('g2')).rejects.toThrow()
    expect(send.mock.calls.every(([,init])=>init.method==='GET')).toBe(true)
  })
  it('rejects overlapping opens but requests a fresh ticket on reconnect',async()=>{
    const {subject,send}=client()
    await subject.load()
    const first=subject.ticket(ssh)
    await expect(subject.ticket(ssh)).rejects.toThrow(/重复操作/)
    await first
    await subject.ticket(ssh)
    expect(send.mock.calls.filter(([url])=>url.endsWith('/session-tickets'))).toHaveLength(2)
    subject.stop()
  })
  it('rejects a ticket issued for a different action',async()=>{
    const {subject,send}=client()
    await subject.load()
    send.mockResolvedValueOnce(Response.json({action:'rdp.connect',credential_proof:true}))
    await expect(subject.ticket(ssh)).rejects.toThrow(/授权不符/)
    subject.stop()
  })
  it.each(['disabled','revoked','unknown'])('blocks tickets for a %s gateway',async state=>{
    const {subject,send}=client(state)
    await subject.load()
    await expect(subject.ticket(ssh)).rejects.toThrow(/连接服务/)
    expect(send.mock.calls.every(([,init])=>init.method==='GET')).toBe(true)
  })
  it('shows the ticket rejection reason without displaying arbitrary server text',async()=>{
    const {subject,send}=client()
    await subject.load()
    send.mockResolvedValueOnce(Response.json({code:'SSH_HOST_KEY_UNAVAILABLE'},{status:422}))
    await expect(subject.ticket(ssh)).rejects.toThrow(/主机指纹/)
    send.mockResolvedValueOnce(Response.json({code:'WORKSTATION_REQUIRED'},{status:403}))
    await expect(subject.ticket(ssh)).rejects.toThrow(/设备证书/)
    send.mockResolvedValueOnce(Response.json({code:'unknown',message:'secret'},{status:403}))
    await expect(subject.ticket(ssh)).rejects.toThrow(/连接请求被拒绝/)
  })
  it('discards an in-flight response after stop',async()=>{
    const {subject}=client()
    const load=subject.load()
    subject.stop()
    await expect(load).rejects.toThrow()
    expect(()=>subject.active).toThrow()
  })
  it('drops stale identity on unauthorized response',async()=>{
    const expired=vi.fn()
    const subject=new TeamClient(server,async()=>new Response('',{status:401}),expired)
    await expect(subject.load()).rejects.toThrow(/过期/)
    expect(expired).toHaveBeenCalledOnce()
  })
  it('generates independent in-memory keys per login',()=>{
    expect(sessionKey().publicKey).not.toBe(sessionKey().publicKey)
  })
})
