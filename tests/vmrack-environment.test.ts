import {afterEach,describe,expect,it,vi} from 'vitest'
import type {VmrackKeys} from '../src/shared/vmrack'
const live:VmrackKeys={region:'la',accessKey:'FIXTURE_KEY',secretKey:'fixture-secret'}
const test:VmrackKeys={...live,region:'la-test'}
const testOrigin='http://openapi-la.global.test.com'
const signal=new AbortController().signal

async function environment(dev:boolean){
  vi.resetModules()
  vi.stubGlobal('__VMRACK_DEV__',dev)
  return import('../src/main/vmrack')
}
afterEach(()=>{vi.unstubAllGlobals();vi.resetModules()})

describe('VMRack environments',()=>{
  it('keeps test and live accounts distinct, including after a production save',async()=>{
    const dev=await environment(true)
    const empty=dev.readVmrackRecord(undefined)
    const first=dev.makeProfile(live,empty)
    const saved=dev.saveAccount(empty,first)
    const second=dev.makeProfile(test,saved)
    expect(second.revision).not.toBe(first.revision)
    const both=dev.saveAccount(saved,second)
    expect(dev.accountInfo(both).accounts.map(a=>a.region)).toEqual(['la-test','la'])
    const app=await environment(false)
    const reopened=app.readVmrackRecord(JSON.stringify(both))
    expect(app.accountInfo(reopened).accounts.map(a=>a.region)).toEqual(['la'])
    expect(()=>app.savedProfile(reopened,second.revision)).toThrow()
    expect(()=>app.makeProfile(test,reopened)).toThrow()
    expect(()=>app.signList(test,0)).toThrow()
    const renamed=app.renameAccount(reopened,first.revision,'Live')
    expect(dev.savedProfile(dev.readVmrackRecord(JSON.stringify(renamed)),second.revision).region).toBe('la-test')
  })
  it('discards legacy order and recharge histories while preserving the account',async()=>{
    const api=await environment(true)
    const empty=api.readVmrackRecord(undefined)
    const profile=api.makeProfile({...live,alias:'Live'},empty)
    const saved=api.saveAccount(empty,profile)
    const legacy={...profile,purchaseOrderIds:['123'],recharges:[{id:'42',amount:'1.00',network:1,expires:1800000000000}]}
    const reopened=api.readVmrackRecord(JSON.stringify({...saved,accounts:[legacy]}))
    expect(reopened).toEqual(saved)
    expect(api.makeProfile(live,reopened)).toEqual(profile)
  })
  it('signs the chosen host with la and routes all cloud request types consistently',async()=>{
    const api=await environment(true)
    const now=new Date('2026-12-01T00:00:00Z')
    const signed=api.signList(test,0,now)
    expect(signed.headers.Authorization).toContain('/20261201/la/v3/vm4_request')
    expect(signed.headers.Authorization).not.toBe(api.signList(live,0,now).headers.Authorization)
    expect(()=>api.parseVmrackKeys({...live,region:'http://example.test'})).toThrow()
    const send=vi.fn<typeof fetch>(async input=>{
      const url=new URL(String(input))
      if(url.pathname.endsWith('/user/info'))return Response.json({balance:'0'})
      if(url.pathname.endsWith('/servers'))return Response.json({list:[{id:'7'}]})
      return Response.json({list:[]})
    })
    await api.getVmrackUserInfo(test,signal,send)
    const [server]=await api.listVmrack(test,signal,send)
    expect(server.id).not.toBe(api.normalizeServer({id:'7'}).id)
    await api.resourceRequest(test,'/v1/cloud/disks',signal,send)
    await api.purchaseRequest(test,'/v1/cloud/quotes/disk',signal,send,{size_gb:'100'})
    expect(send.mock.calls.map(([input])=>new URL(String(input)).origin)).toEqual(Array(4).fill(testOrigin))
    await api.storefrontCatalog(test,'lines',signal,send)
    expect(new URL(String(send.mock.calls.at(-1)?.[0])).origin).toBe('http://api.global.test.com')
    expect(api.signList(live,0).url.origin).toBe('https://openapi-la.vmrack.net')
  })
})
