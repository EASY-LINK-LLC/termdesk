import {describe,expect,it,vi} from 'vitest'
import {accountInfo,saveAccount,savedProfile,removeAccount,makeProfile,readVmrackRecord,connectionInfo,listVmrack,parseVmrackKeys,signList} from '../src/main/vmrack'
import {indexPlatformHosts,platformHost,type VmrackKeys} from '../src/shared/vmrack'
const keys:VmrackKeys={region:'la',accessKey:'TEST_ACCESS',secretKey:'unit-test-secret'}
const signal=new AbortController().signal
const row={id:'1999999999999999999',name:'backend',image_id:'1999999999999999997',public_ips:['203.0.113.2'],status:1,
  network:{public_ips:[{address:'invalid'},{address:'203.0.113.5'},{address:'203.0.113.6',is_main:true}]},
  password:{value:'never-forward'}}
const page=(list:unknown[],total:number)=>Response.json({code:12156200,data:{list,total:String(total)}})

describe('VMRack account-scoped read',()=>{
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
    expect(servers[0]).toEqual({id:expect.any(String),name:'backend',address:'203.0.113.6',imageId:'1999999999999999997',status:1})
    expect(servers[1].address).toBe('2001:db8::1')
    expect(servers[1].id).not.toBe(servers[0].id)
    const host=platformHost(servers[0],'production'),index=indexPlatformHosts([host])
    expect(index.find({...servers[0],address:'203.0.113.7'})).toBe(host)
    expect(index.find({...servers[0],id:'other'})).toBe(host)
    expect(platformHost(servers[1],'','rdp')).toMatchObject({protocol:'rdp',port:3389,username:'Administrator'})
    expect(()=>platformHost({...servers[1],address:''},'')).toThrow('公网 IP')
  })
  it('reads the documented top-level result, preserving numeric image IDs and optional totals',async()=>{
    const body='{"list":[{"id":"10","name":"web","image_id":2013000000000000001,"public_ips":["203.0.113.10"],"status":"7"}]}'
    const result=await listVmrack(keys,signal,async()=>new Response(body))
    expect(result[0]).toMatchObject({name:'web',address:'203.0.113.10',imageId:'2013000000000000001',status:7})
  })
  it('reports business errors, unexpected text and network causes verbatim',async()=>{
    const failure={code:701,message:'Signature mismatch',request_id:'r-1'}
    await expect(listVmrack(keys,signal,async()=>Response.json(failure))).rejects.toThrow('HTTP 200\n'+JSON.stringify(failure))
    await expect(listVmrack(keys,signal,async()=>new Response('upstream unavailable'))).rejects.toThrow('HTTP 200\nupstream unavailable')
    const dns=async()=>{throw new TypeError('fetch failed',{cause:new Error('getaddrinfo ENOTFOUND openapi-la.vmrack.net')})}
    await expect(listVmrack(keys,signal,dns)).rejects.toThrow('getaddrinfo ENOTFOUND openapi-la.vmrack.net')
  })
  it('distinguishes valid empty results, unavailable routes, missing pages and malformed records',async()=>{
    await expect(listVmrack(keys,signal,async()=>page([],0))).resolves.toEqual([])
    await expect(listVmrack(keys,signal,async()=>new Response('404 page not found\n',{status:404}))).rejects.toThrow(/^HTTP 404\n404 page not found$/)
    await expect(listVmrack(keys,signal,async()=>new Response(null,{status:403}))).rejects.toThrow(/^HTTP 403$/)
    await expect(listVmrack(keys,signal,async()=>page([],2))).rejects.toThrow('不完整')
    await expect(listVmrack(keys,signal,async()=>page([row],2))).rejects.toThrow('已变化')
    await expect(listVmrack(keys,signal,async()=>page([{id:Number.MAX_SAFE_INTEGER+1}],1))).rejects.toThrow('实例 ID')
    await expect(listVmrack(keys,signal,async()=>Response.json({code:12156200,data:{}}))).rejects.toThrow('分页')
  })
})
