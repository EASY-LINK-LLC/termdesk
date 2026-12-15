import {describe,expect,it,vi} from 'vitest'
import {preparePurchase,PurchaseSession} from '../src/main/vmrackPurchase'
import {requestPrivateIp} from '../src/main/vmrackPrivateIp'
import type {VmrackKeys} from '../src/shared/vmrack'

vi.mock('electron',()=>({BrowserWindow:class {},session:{}}))
const keys:VmrackKeys={region:'la',accessKey:'TEST',secretKey:'test-only'}
const server_id='2013000000000000123',address='192.0.2.15',ipId='2013000000000000999'
const active={server_id,address,resource_type:1,id:ipId,status:2}
const signal=()=>new AbortController().signal
const empty=()=>{}

function fixture(){
  const session=new PurchaseSession(),state={ips:[{...active}],total:'200'}
  const calls:{path:string,body?:unknown}[]=[]
  const send:typeof fetch=async(input,init)=>{
    const url=new URL(String(input))
    calls.push({path:url.pathname,body:init?.body?JSON.parse(String(init.body)):undefined})
    if(url.pathname==='/v1/cloud/ips'){
      expect(url.searchParams.get('server_id')).toBe(server_id)
      return new Response(JSON.stringify({list:state.ips}).replace(JSON.stringify(ipId),ipId))
    }
    if(url.pathname==='/v1/cloud/quotes/ip')return Response.json({quote:{total:state.total}})
    return Response.json({order:{order_id:'123',amount:state.total}})
  }
  const offer=()=>session.quote(keys,'account','ipChange',{server_id,address},signal(),send)
  const submit=(ticket:string,approve=true)=>session.submit(keys,'account',ticket,async()=>approve,empty,signal,send)
  return {offer,submit,state,calls}
}

describe('VMRack public IPv4',()=>{
  it('resolves and rechecks the precise resource before changing it once',async()=>{
    const {offer,submit,calls}=fixture(),quote=await offer()
    quote.values.address='192.0.2.99'
    expect(await submit(quote.ticket)).toMatchObject({id:'123'})
    await expect(submit(quote.ticket)).rejects.toThrow('失效')
    const lookup={path:'/v1/cloud/ips'},price={path:'/v1/cloud/quotes/ip',body:{server_id,resource_type:1,type:6,ip_id:ipId}}
    expect(calls).toEqual([lookup,price,lookup,price,{path:'/v1/cloud/ips/'+ipId+'/change',body:{server_id,resource_type:1}}])
  })
  it('rejects malformed or caller-supplied resource identifiers',()=>{
    for(const extra of [{address:'::1'},{address:'192.0.2.1/24'},{server_id:'1/2'},{ip_id:ipId},{quantity:'2'}])
      expect(()=>preparePurchase('ipChange',{server_id,address,...extra})).toThrow()
    for(const quantity of ['-1','0','2.4','2147483648'])
      expect(()=>preparePurchase('ip',{resource_type:'1',server_id,quantity})).toThrow()
  })
  it('refuses stale, ambiguous and mismatched bindings',async()=>{
    for(const ips of [[],[{...active,status:3}],[{...active,resource_type:2}],[{...active,server_id:'123'}],[active,{...active,id:'2'}]]){
      const {offer,state,calls}=fixture()
      state.ips=ips
      await expect(offer()).rejects.toThrow('公网 IP 已变化')
      expect(calls).toHaveLength(1)
    }
  })
  it('never orders on cancellation, rebinding or repricing',async()=>{
    const {offer,submit,state,calls}=fixture()
    expect(await submit((await offer()).ticket,false)).toBeNull()
    expect(calls).toHaveLength(2)
    const first=await offer()
    state.ips[0].id='456'
    await expect(submit(first.ticket)).rejects.toThrow('绑定已变化')
    const next=await offer()
    state.total='300'
    await expect(submit(next.ticket)).rejects.toThrow('报价已变化')
    expect(calls.some(c=>c.path.endsWith('/change'))).toBe(false)
  })
})

describe('VMRack private IP',()=>{
  const info={instance_id:server_id,is_support_multi_ip:true}
  const reply=(data:unknown)=>Response.json({code:12156200,data})
  it('checks the exact instance and submits only the enable flag in the site session',async()=>{
    const send=vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('{"code":12156200,"data":{"info":{"instance_id":'+server_id+',"is_support_multi_ip":true}}}'))
      .mockResolvedValueOnce(reply({}))
    expect(await requestPrivateIp(server_id,send,signal(),empty)).toBe('submitted')
    const base='https://api.vmrack.net/v1/compute/instance/'
    expect(send.mock.calls).toEqual([
      [base+'info?instance_id='+server_id,expect.objectContaining({method:'GET',credentials:'include',redirect:'error'})],
      [base+'vpc_create_status',expect.objectContaining({method:'PUT',credentials:'include',redirect:'error',body:JSON.stringify({instance_id:server_id,create_private_ip:true})})]
    ])
    for(const [,init] of send.mock.calls)expect(new Headers(init?.headers).has('Authorization')).toBe(false)
  })
  it('never writes for a wrong account, unsupported instance, already enabled IP or expired context',async()=>{
    const send=vi.fn<typeof fetch>()
    const run=(data:unknown,verify=empty)=>{
      send.mockResolvedValueOnce(reply(data))
      return requestPrivateIp(server_id,send,signal(),verify)
    }
    await expect(run({...info,instance_id:'123'})).rejects.toThrow('不匹配')
    await expect(run({...info,is_support_multi_ip:false})).rejects.toThrow('不支持')
    expect(await run({...info,create_private_ip:true})).toBe('enabled')
    await expect(run(info,()=>{throw Error('locked')})).rejects.toThrow('locked')
    expect(send.mock.calls.map(([,init])=>init?.method)).toEqual(['GET','GET','GET','GET'])
  })
  it('does not retry or expose a site error after an ambiguous write',async()=>{
    const send=vi.fn<typeof fetch>().mockResolvedValueOnce(reply(info)).mockRejectedValueOnce(Error('private details'))
    await expect(requestPrivateIp(server_id,send,signal(),empty)).rejects.toThrow(/^未能确认内网 IP 启用结果，请刷新服务器详情后再操作$/)
    expect(send).toHaveBeenCalledTimes(2)
  })
})
