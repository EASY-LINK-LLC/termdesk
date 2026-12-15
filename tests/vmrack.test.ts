import {describe,expect,it,vi} from 'vitest'
import {accountInfo,saveAccount,renameAccount,savedProfile,removeAccount,makeProfile,readVmrackRecord,connectionInfo,getVmrackUserInfo,listVmrack,parseVmrackKeys,signList,purchaseRequest,resourceRequest} from '../src/main/vmrack'
import {formatVmrackBalance,indexPlatformHosts,platformHost,type VmrackKeys} from '../src/shared/vmrack'
const keys:VmrackKeys={region:'la',accessKey:'TEST_ACCESS',secretKey:'unit-test-secret'}
const signal=new AbortController().signal
const row={id:'1999999999999999999',name:'backend',image_id:'1999999999999999997',public_ips:['203.0.113.2'],status:1,
  network:{public_ips:[{address:'invalid'},{address:'203.0.113.5'},{address:'203.0.113.6',is_main:true}]},
  password:{value:'never-forward'}}
const page=(list:unknown[],total:number)=>Response.json({code:12156200,data:{list,total:String(total)}})

describe('VMRack account-scoped read',()=>{
  it('reads cached summaries without exposing credentials or transfer tokens',()=>{
    const initial=readVmrackRecord(undefined)
    const profile=makeProfile(keys,initial)
    const saved=saveAccount(initial,{...profile,transferToken:'private-transfer-token',summary:{email:'a***@example.test',balanceCents:'0'}})
    expect(accountInfo(readVmrackRecord(JSON.stringify(saved))).accounts[0].summary).toEqual({email:'a***@example.test',balanceCents:'0'})
    const reopened=readVmrackRecord(JSON.stringify(saved))
    expect(savedProfile(reopened,profile.revision).transferToken).toBe('private-transfer-token')
    expect(JSON.stringify(accountInfo(reopened))).not.toContain('private-transfer-token')
    const bad={...saved,accounts:[{...profile,summary:{email:'a',balanceCents:45}}]}
    expect(()=>readVmrackRecord(JSON.stringify(bad))).toThrow('缓存')
    expect(accountInfo(saveAccount(initial,profile)).accounts[0].summary).toBeUndefined()
  })
  it('renames or clears only the selected alias, preserving identity, credentials and cached summary',()=>{
    const empty=readVmrackRecord(undefined)
    const first={...makeProfile(keys,empty),summary:{email:'a***@example.test',balanceCents:'600',updatedAt:'2026-12-09T01:00:00.000Z'}}
    const initial=saveAccount(empty,first)
    const other=makeProfile({...keys,accessKey:'OTHER'},initial)
    const both=saveAccount(initial,other)
    const renamed=renameAccount(both,first.revision,'  测试  ')
    expect(renamed.revision).not.toBe(both.revision)
    expect(savedProfile(renamed,first.revision)).toEqual({...first,alias:'测试'})
    expect(savedProfile(renamed,other.revision)).toEqual(other)
    expect(savedProfile(renameAccount(renamed,first.revision,''),first.revision).alias).toBe('')
    for(const invalid of ['a'.repeat(65),null,{accessKey:'replacement'}])expect(()=>renameAccount(both,first.revision,invalid)).toThrow('备注')
  })
  it('retains the legacy account, switches saved keys and updates credentials without duplicates',()=>{
    const legacy={...keys,revision:'01234567-89ab-4cde-8000-0123456789ab'}
    const initial=readVmrackRecord(JSON.stringify(legacy))
    const other=makeProfile({...keys,accessKey:'SECOND_ACCESS',alias:'生产'},initial)
    const both=saveAccount(initial,other)
    const reopened=readVmrackRecord(JSON.stringify(both))
    expect(reopened.accounts.map(a=>a.accessKey)).toEqual(['SECOND_ACCESS',keys.accessKey])
    expect(savedProfile(reopened,legacy.revision).accessKey).toBe(keys.accessKey)
    expect(()=>savedProfile(reopened,"missing")).toThrow("找不到")
    expect(removeAccount(reopened,legacy.revision).accounts).toEqual([reopened.accounts[0]])
    const updated=saveAccount(reopened,makeProfile({...other,secretKey:'rotated-key'},reopened))
    expect(updated.accounts).toHaveLength(2)
    expect(updated.accounts[0]).toMatchObject({revision:other.revision,secretKey:'rotated-key'})
    const info=accountInfo(updated)
    expect(info.accounts[0]).toMatchObject({alias:'生产',maskedAccessKey:'SEC••••ESS'})
    expect(info.accounts[1]).toMatchObject({alias:'',maskedAccessKey:'TES••••ESS'})
    for(const account of updated.accounts){
      expect(JSON.stringify(info)).not.toContain(account.accessKey)
      expect(JSON.stringify(info)).not.toContain(account.secretKey)
    }
    const remaining=removeAccount(updated,other.revision)
    expect(remaining.accounts).toEqual(initial.accounts)
    expect(removeAccount(remaining,legacy.revision).accounts).toEqual([])
  })
  it('matches the independently calculated signature for the platform request',()=>{
    const request=signList(keys,0,new Date('2026-03-26T11:33:06Z'))
    expect(request.url.toString()).toBe('https://openapi-la.vmrack.net/v1/cloud/servers?limit=100&offset=0&order=asc&sort=created_at')
    expect(request.headers.Authorization).toBe('VM4-HMAC-SHA256 Credential=TEST_ACCESS/20260326/la/v3/vm4_request, SignedHeaders=host;x-vm-content-sha256;x-vm-date, Signature=f1cb5fef42bda32716b3d42786aa9c809c7567ba650c2e47c89cfc21b0615f42')
    expect(()=>parseVmrackKeys({...keys,region:'https://example.org'})).toThrow()
    expect(connectionInfo({...keys,revision:'test'})).not.toHaveProperty('secretKey')
  })
  it('pages using consumed offsets and returns only usable metadata with stable distinct IDs',async()=>{
    const send=vi.fn<typeof fetch>().mockResolvedValueOnce(page([row],2))
      .mockResolvedValueOnce(page([{...row,id:'1999999999999999998',network:{},public_ips:['2001:db8::1']}],2))
    const servers=await listVmrack(keys,signal,send)
    expect(new URL(String(send.mock.calls[1][0])).searchParams.get('offset')).toBe('1')
    expect(send.mock.calls[0][1]?.redirect).toBe('error')
    expect(servers[0]).toEqual({id:expect.any(String),serverId:row.id,name:'backend',address:'203.0.113.6',additionalAddresses:['203.0.113.5','203.0.113.2'],imageId:'1999999999999999997',status:1})
    expect(servers[1].address).toBe('2001:db8::1')
    expect(servers[1].id).not.toBe(servers[0].id)
    const host=platformHost(servers[0],'production'),index=indexPlatformHosts([host])
    expect(index.find({...servers[0],address:'203.0.113.7'})).toBe(host)
    expect(index.find({...servers[0],id:'other'})).toBe(host)
    expect(platformHost(servers[1],'','rdp')).toMatchObject({protocol:'rdp',port:3389,username:'Administrator'})
    expect(()=>platformHost({...servers[1],address:''},'')).toThrow('公网 IP')
  })
  it('retains only distinct additional public IPs and imports the primary address',async()=>{
    const [server,single,empty]=await listVmrack(keys,signal,async()=>page([
      {...row,network:{...row.network,private_ips:[{address:'10.0.0.1'}]},public_ips:['','203.0.113.5','203.0.113.6',' 2001:db8::1 ','2001:db8::1']},
      {id:'23',public_ips:['203.0.113.1']},{id:'24',public_ips:['','bad'],private_ips:['10.0.0.1']}
    ],3))
    expect(server.additionalAddresses).toEqual(['203.0.113.5','2001:db8::1'])
    expect(platformHost(server,'').address).toBe('203.0.113.6')
    expect(single).toMatchObject({address:'203.0.113.1',additionalAddresses:[]})
    expect(empty).toMatchObject({address:'',additionalAddresses:[]})
  })
  it('reads the documented top-level result, preserving numeric image IDs and optional totals',async()=>{
    const body='{"list":[{"id":"10","name":"web","image_id":2013000000000000001,"public_ips":["203.0.113.10"],"status":"7"}]}'
    const result=await listVmrack(keys,signal,async()=>new Response(body))
    expect(result[0]).toMatchObject({name:'web',address:'203.0.113.10',imageId:'2013000000000000001',status:7})
  })
  it('reports platform messages and network causes without forwarding raw responses',async()=>{
    const failure={code:701,message:'Signature mismatch',request_id:'r-1'}
    await expect(listVmrack(keys,signal,async()=>Response.json(failure))).rejects.toThrow(/^Signature mismatch$/)
    await expect(listVmrack(keys,signal,async()=>new Response('upstream unavailable'))).rejects.toThrow('HTTP 200 · VMRack 资源请求失败')
    const dns=async()=>{throw new TypeError('fetch failed',{cause:new Error('getaddrinfo ENOTFOUND openapi-la.vmrack.net')})}
    await expect(listVmrack(keys,signal,dns)).rejects.toThrow('getaddrinfo ENOTFOUND openapi-la.vmrack.net')
  })
  it('shows the same safe platform explanation for account, resource, edit, quote and order failures',async()=>{
    const send=async()=>Response.json({code:701,message:'当前配置不可用',msg:'ignored',data:{secret:keys.secretKey}})
    for(const call of [
      ()=>getVmrackUserInfo(keys,signal,send),
      ()=>resourceRequest(keys,'/v1/cloud/servers',signal,send),
      ()=>resourceRequest(keys,'/v1/cloud/servers/1',signal,send,'{}'),
      ()=>purchaseRequest(keys,'/v1/cloud/quotes/vps',signal,send,{}),
      ()=>purchaseRequest(keys,'/v1/cloud/orders',signal,send,{})
    ])await expect(call()).rejects.toThrow(/^当前配置不可用$/)
  })
  it('distinguishes valid empty results, unavailable routes, missing pages and malformed records',async()=>{
    await expect(listVmrack(keys,signal,async()=>page([],0))).resolves.toEqual([])
    await expect(listVmrack(keys,signal,async()=>new Response('404 page not found\n',{status:404}))).rejects.toThrow(/^HTTP 404 · VMRack 资源请求失败$/)
    await expect(listVmrack(keys,signal,async()=>new Response(null,{status:403}))).rejects.toThrow(/^HTTP 403$/)
    await expect(listVmrack(keys,signal,async()=>page([],2))).rejects.toThrow('不完整')
    await expect(listVmrack(keys,signal,async()=>page([row],2))).rejects.toThrow('已变化')
    await expect(listVmrack(keys,signal,async()=>page([{id:Number.MAX_SAFE_INTEGER+1}],1))).rejects.toThrow('实例 ID')
    await expect(listVmrack(keys,signal,async()=>Response.json({code:12156200,data:{}}))).rejects.toThrow('分页')
  })
})

describe('VMRack account information',()=>{
  const info={email:'abc***@example.test',balance:'9007199254740993',transfer_token:'fixture-transfer'}
  it('signs the account GET without a query and exposes only documented fields',async()=>{
    vi.useFakeTimers()
    try{
      vi.setSystemTime(new Date('2026-03-26T11:33:06Z'))
      const send=vi.fn<typeof fetch>().mockResolvedValue(Response.json({...info,other:'private'}))
      expect(await getVmrackUserInfo(keys,signal,send)).toEqual({email:info.email,balanceCents:info.balance,transferToken:info.transfer_token})
      expect(String(send.mock.calls[0][0])).toBe('https://openapi-la.vmrack.net/v1/cloud/user/info')
      expect(send.mock.calls[0][1]).toMatchObject({redirect:'error',signal,headers:{Authorization:expect.stringContaining('Signature=98882230c9f221b08717de3e6abaa47cdd1875abd9ed58b05e23fac1af11954d')}})
    }finally{vi.useRealTimers()}
  })
  it('distinguishes a zero balance from unavailable optional fields',async()=>{
    const read=(data:unknown)=>getVmrackUserInfo(keys,signal,async()=>Response.json({code:12156200,data}))
    expect(await read({balance:'0'})).toEqual({email:'',balanceCents:'0',transferToken:''})
    expect(await read({})).toEqual({email:'',balanceCents:'',transferToken:''})
    await expect(read({balance:'12.99'})).rejects.toThrow('余额格式')
    await expect(read({email:42})).rejects.toThrow('字段格式')
  })
  it('rejects failed and malformed responses without exposing raw account data',async()=>{
    for(const response of [Response.json(info,{status:403}),Response.json({code:701,data:info}),new Response('broken '+info.transfer_token),
        Response.json([]),Response.json({error:info}),Response.json({code:12156200,data:null})]){
      await expect(getVmrackUserInfo(keys,signal,async()=>response)).rejects.toThrow(/^(?:HTTP (403|200) · 获取 VMRack 账号信息失败|获取 VMRack 账号信息失败（HTTP 200 · VMRack 业务码 701）)$/)
    }
    await expect(getVmrackUserInfo(keys,signal,async()=>Response.json({code:701,data:info}))).rejects.toThrow('获取 VMRack 账号信息失败（HTTP 200 · VMRack 业务码 701）')
    const send=vi.fn<typeof fetch>()
    await expect(getVmrackUserInfo(keys,AbortSignal.abort(),send)).rejects.toThrow()
    expect(send).not.toHaveBeenCalled()
  })
})

it.each([
  ['600','$ 6.00'],['0','$ 0.00'],['1','$ 0.01'],['00120','$ 1.20'],
  ['-5','-$ 0.05'],['-000','$ 0.00'],['9007199254740993','$ 90071992547409.93'],['','未提供']
])('formats VMRack balance %s as %s',(cents,display)=>{
  expect(formatVmrackBalance(cents)).toBe(display)
})
