import {describe,expect,it,vi} from 'vitest'
import {createHash} from 'node:crypto'
import {diskCommand,createResource,editResource,listResources} from '../src/main/vmrackResources'
import {displayResourceField,resourceTypes,type ResourceKind} from '../src/shared/vmrackResources'
import type {VmrackKeys} from '../src/shared/vmrack'
const keys:VmrackKeys={region:'la',accessKey:'FIXTURE',secretKey:'fixture-key'}
const signal=new AbortController().signal
const kinds=Object.keys(resourceTypes) as ResourceKind[]
describe('VMRack resource APIs',()=>{
  it.each(kinds)('loads %s pages by offset and projects only its public fields',async kind=>{
    const row={name:'web',remark:'backup',fingerprint:'SHA256:test',created_at:1,size_gb:20,status:1,public_ips:['',' 203.0.113.5 ',null,'203.0.113.5','  '],disk:{name:'system'},secret_key:'never-forward',private_key:'never-forward'}
    const send=vi.fn<typeof fetch>().mockImplementation(async url=>{
      const parsed=new URL(String(url))
      expect(parsed.pathname).toBe('/v1/cloud/'+resourceTypes[kind].path)
      const id=parsed.searchParams.get('offset')==='0'?'1':'2'
      return Response.json({code:12156200,data:{list:[{...row,id}],total:'2'}})
    })
    const data=await listResources(keys,kind,undefined,signal,send)
    expect(send).toHaveBeenCalledTimes(2)
    expect(data.map(r=>r.id)).toEqual(['1','2'])
    expect(JSON.stringify(data)).not.toContain('never-forward')
    if(kind==='metal')expect(data[0].values.public_ips).toBe('203.0.113.5')
    if(kind==='backup')expect(data[0].values.disk_name).toBe('system')
    if(kind==='disk')expect(data[0].values.size_gb).toBe('20')
  })
  it.each(kinds)('updates the documented %s field and signs the actual body',async kind=>{
    const send=vi.fn<typeof fetch>().mockResolvedValue(new Response(null,{status:204}))
    await editResource(keys,kind,'100',{value:'web-1',description:'用途'},signal,send)
    const [url,init]=send.mock.calls[0]
    expect(String(url)).toBe('https://openapi-la.vmrack.net/v1/cloud/'+resourceTypes[kind].path+'/100'+(['metal','disk'].includes(kind)?'/name':''))
    expect(init?.method).toBe('PUT')
    expect(JSON.parse(String(init?.body))).toEqual(kind==='firewall'?{name:'web-1',description:'用途'}:kind==='backup'?{remark:'web-1'}:{name:'web-1'})
    expect(init?.headers).toMatchObject({'x-vm-content-sha256':createHash('sha256').update(String(init?.body)).digest('hex')})
  })
  it('keeps disk metadata and sends only the requested operation against the refreshed disk',async()=>{
    const id='2013000000000000001',serverId='2013000000000000002'
    const disk={id,server_id:'0',region_id:'10',disk_type:2,status:2,auto_renew:false}
    const send=vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({list:[disk]}))
    const [row]=await listResources(keys,'disk',undefined,signal,send)
    expect(row.values).toMatchObject({server_id:'0',disk_type:'2',auto_renew:'false',region_id:'10'})
    for(const cmd of [{type:'attach',serverId},{type:'detach',serverId},{type:'autoRenew',enabled:true}]){
      send.mockResolvedValueOnce(Response.json({disk})).mockResolvedValueOnce(new Response(null,{status:204}))
      await diskCommand(keys,id,cmd,signal,send)
      disk.server_id=serverId;disk.status=4
    }
    const base='/v1/cloud/disks/'+id
    expect(send.mock.calls.slice(1).map(([url,r])=>[new URL(String(url)).pathname,r?.method??'GET',r?.body])).toEqual([
      [base,'GET',undefined],[base+'/attach','POST',JSON.stringify({server_id:serverId})],
      [base,'GET',undefined],[base+'/attachment','DELETE',undefined],
      [base,'GET',undefined],[base+'/auto-renew','PUT','{"auto_renew":true}']
    ])
  })
  it('rejects unsafe disk operations when the type, state, account or attachment changed',async()=>{
    const send=vi.fn<typeof fetch>(),disk={id:'91',disk_type:2,status:4,server_id:'81'}
    const detach={type:'detach',serverId:'81'}
    for(const cmd of [{type:'attach',serverId:'../1'},{type:'autoRenew',enabled:'false'},{type:'delete'}])
      await expect(diskCommand(keys,'91',cmd,signal,send)).rejects.toThrow()
    expect(send).not.toHaveBeenCalled()
    for(const change of [{id:'92'},{disk_type:1},{status:6},{server_id:'82'}]){
      send.mockResolvedValueOnce(Response.json({disk:{...disk,...change}}))
      await expect(diskCommand(keys,'91',detach,signal,send)).rejects.toThrow('刷新列表')
    }
    send.mockResolvedValueOnce(Response.json({disk}))
    await expect(diskCommand(keys,'91',detach,signal,send,()=>{throw Error('locked')})).rejects.toThrow('locked')
    expect(send.mock.calls.every(([,r])=>!r?.method||r.method==='GET')).toBe(true)
  })
  it('uses scoped rule and binding paths, preserving full numeric identifiers',async()=>{
    const rules=vi.fn<typeof fetch>().mockResolvedValue(Response.json({list:[{id:'73',direction:1,cidr:'192.0.2.0/24'}]}))
    const bindings=vi.fn<typeof fetch>().mockResolvedValue(new Response('{"list":[{"resource_id":2013000000000000001}],"total":1}'))
    expect((await listResources(keys,'firewall','14',signal,rules))[0].values.cidr).toBe('192.0.2.0/24')
    expect(String(rules.mock.calls[0][0])).toContain('/security-groups/14/rules?')
    expect((await listResources(keys,'ssh','15',signal,bindings))[0].id).toBe('2013000000000000001')
    expect(String(bindings.mock.calls[0][0])).toContain('/key-pairs/15/bindings?order=')
    expect(displayResourceField('disk','status','10')).toBe('备份中')
  })
  it('rejects unsupported paths, invalid names and sensitive upstream error bodies',async()=>{
    const send=vi.fn<typeof fetch>()
    await expect(listResources(keys,'__proto__',undefined,signal,send)).rejects.toThrow()
    await expect(listResources(keys,'ssh','../other',signal,send)).rejects.toThrow()
    await expect(editResource(keys,'disk','14',{value:'a/b'},signal,send)).rejects.toThrow()
    expect(send).not.toHaveBeenCalled()
    send.mockResolvedValueOnce(Response.json({private_key:'secret'},{status:403})).mockResolvedValueOnce(Response.json({code:99,data:{token:'secret'}})).mockResolvedValueOnce(Response.json({error:'failed'}))
    await expect(listResources(keys,'ssh',undefined,signal,send)).rejects.toThrow(/^HTTP 403 · VMRack 资源请求失败$/)
    await expect(editResource(keys,'ssh','14',{value:'web'},signal,send)).rejects.toThrow(/业务码 99）$/)
    await expect(editResource(keys,'ssh','14',{value:'web'},signal,send)).rejects.toThrow(/请求失败$/)
  })
  it('creates security groups and imports provided SSH public keys only',async()=>{
    const send=vi.fn<typeof fetch>().mockImplementation(async()=>Response.json({code:12156200}))
    await expect(createResource(keys,'ssh',{name:'test',publicKey:''},signal,send)).rejects.toThrow('公钥')
    expect(send).not.toHaveBeenCalled()
    await createResource(keys,'ssh',{name:'deploy',publicKey:'ssh-ed25519 AAAA fixture'},signal,send)
    await createResource(keys,'firewall',{name:'web',description:'public'},signal,send)
    expect(send.mock.calls.map(([u,r])=>[new URL(String(u)).pathname,r?.method,JSON.parse(String(r?.body))])).toEqual([
      ['/v1/cloud/key-pairs','POST',{name:'deploy',public_key:'ssh-ed25519 AAAA fixture'}],
      ['/v1/cloud/security-groups','POST',{name:'web',description:'public'}]])
  })
})
