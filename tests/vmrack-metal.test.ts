import {describe,expect,it,vi} from 'vitest'
import {metalDetail,metalIps,metalUrl,metalWebAction,parseMetalAction} from '../src/main/vmrackMetal'
import {reinstallServer,serverCommand} from '../src/main/vmrackDetail'
import {PurchaseSession} from '../src/main/vmrackPurchase'
import type {VmrackKeys,MetalWebAction} from '../src/shared/vmrack'

const keys:VmrackKeys={region:'la',accessKey:'fixture',secretKey:'test-only'}
const id='2013000000000000123',ipId='2013000000000000621',address='192.0.2.45'
const signal=()=>new AbortController().signal
const upgrade={type:'upgrade',lineId:'11',current:'500',bandwidth:'600'} as const
const remove={type:'delete',address,ipId} as const
const base='/v1/cloud/bare-metals/'+id
function fixture(){
  const server={id,name:'test',bandwidth_type_id:'11',region_id:'20',bandwidth:'500',public_ips:[address],password:'never-forward',
    configuration:[{key:'memory',value:'32'},{key:'cpu',value:'Xeon'},{key:'password',value:'never-forward'}]}
  const ip={id:ipId,address,server_id:id,status:2,resource_type:2}
  const state={loggedIn:id,group:1,price:'250',ips:[ip,{...ip,id:'123',address:'192.0.2.99'}],approved:true}
  const writes:string[]=[],confirm=vi.fn(async()=>state.approved)
  const send:typeof fetch=async(input,init)=>{
    const url=new URL(String(input))
    if(url.origin==='https://api.vmrack.net'){
      expect(init?.credentials).toBe('omit')
      expect(new Headers(init?.headers).has('authorization')).toBe(false)
      return Response.json({code:12156200,data:{list:[{region_id:'20',bandwidth_type_id:'11',bandwidth_min:'100',bandwidth_max:'900',bandwidth_step:'100'}]}})
    }
    expect(url.origin).toBe('https://openapi-la.vmrack.net')
    if(url.pathname===base)return Response.json({server})
    if(url.pathname==='/v1/cloud/ips')return Response.json({list:state.ips})
    if(url.pathname==='/v1/cloud/images'){
      expect(url.searchParams.get('resource_type')).toBe('2')
      return Response.json({list:[{id:'b1',name:'Debian 13'}]})
    }
    if(url.pathname==='/v1/cloud/quotes/ip'){
      expect(JSON.parse(String(init?.body))).toEqual({resource_type:2,ip_id:ipId,server_id:id,type:6})
      return Response.json({quote:{total:'100'}})
    }
    if(url.pathname==='/v1/cloud/ips/'+ipId+'/change'){
      expect(JSON.parse(String(init?.body))).toEqual({resource_type:2,server_id:id})
      return Response.json({order:{order_id:'817'}})
    }
    writes.push(init?.method+' '+url.pathname)
    return new Response(null,{status:204})
  }
  async function site(url:string,init:RequestInit){
    expect(init.credentials).toBe('include')
    expect(new Headers(init.headers).has('authorization')).toBe(false)
    const ok=(data:object)=>Response.json({code:12156200,data})
    if(url.endsWith('instance?server_id='+id))return ok({info:{id:state.loggedIn,bandwidth_type:'11',bandwidth:'500',
      password:'never-forward',network_info:[{id:ipId,address,ip_is_main:state.group}]}})
    if(url.endsWith('price/upgrade/baremetal'))return ok({upgrade_price:{price:state.price}})
    if(url.endsWith('order/upgrade/baremetal')){
      writes.push('upgrade')
      expect(JSON.parse(String(init.body))).toEqual({instance_id:id,bandwidth:600,bandwidth_id:'11',type:2,use_eb_amount:0,pay_channel:1,price:state.price})
      return ok({id:'911',pay_init_status:2})
    }
    throw Error('Unexpected site operation')
  }
  const run=(action:MetalWebAction)=>metalWebAction(keys,id,action,signal(),site,confirm,()=>{},send)
  return {run,send,writes,state,confirm,server}
}
describe('bare metal management',()=>{
  it('projects only hardware fields, verifies IDs and never guesses the IP category',async()=>{
    const {send,server,state}=fixture()
    const detail=await metalDetail(keys,id,signal(),send)
    expect(detail.hardware[1].value).toBe('32 GB')
    expect(JSON.stringify(detail)).not.toContain('never-forward')
    state.ips[1].resource_type=1
    expect(await metalIps(keys,id,signal(),send)).toEqual([{id:ipId,address,status:'2',expires:'',group:'unknown'}])
    server.id='9'
    await expect(metalDetail(keys,id,signal(),send)).rejects.toThrow('不匹配')
    expect(()=>metalUrl(id,'https://invalid.test')).toThrow()
    expect(()=>parseMetalAction({...remove,ipId:'../12'})).toThrow()
  })
  it('isolates commands from VPS routes and cancels a reinstall before any write',async()=>{
    const {send,writes}=fixture()
    await serverCommand(keys,id,{type:'reboot'},signal(),send,true)
    await expect(serverCommand(keys,id,{type:'bind',key:'23'},signal(),send,true)).rejects.toThrow()
    const result=await reinstallServer(keys,id,{mode:'password',password:'Fixture-12345',imageId:'b1'},async target=>{
      expect(JSON.stringify(target)).not.toContain('Fixture-12345')
      expect(target.image).toContain('Debian 13')
      return false
    },()=>{},signal,send,true)
    expect(result).toBe(false)
    expect(writes).toEqual(['POST '+base+'/action'])
  })
  it('quotes and replaces only an address on the selected bare metal resource',async()=>{
    const {send}=fixture(),session=new PurchaseSession()
    const offer=await session.quote(keys,'account','ipChange',{resource_type:'2',server_id:id,address},signal(),send)
    expect((await session.submit(keys,'account',offer.ticket,async()=>true,()=>{},signal,send))?.id).toBe('817')
  })
  it('rejects wrong site identity, base IPs, the last IP and changes after confirmation',async()=>{
    for(const scenario of ['account','base','last','reassigned','changed']){
      const {run,confirm,writes,state}=fixture()
      if(scenario==='account')state.loggedIn='999'
      if(scenario==='base')state.group=2
      if(scenario==='last')state.ips.pop()
      if(scenario==='reassigned')confirm.mockImplementationOnce(async()=>{state.ips[0].server_id='90';return true})
      if(scenario==='changed')confirm.mockImplementationOnce(async()=>{state.group=2;return true})
      await expect(run(remove)).rejects.toThrow()
      expect(writes).toEqual([])
    }
  })
  it('rechecks a confirmed additional IP and deletes the verified binding only',async()=>{
    const {run,writes}=fixture()
    expect(await run(remove)).toEqual({type:'deleted'})
    expect(writes).toEqual(['DELETE /v1/cloud/ips/'+ipId])
  })
  it('does not pay for cancellation, non-step bandwidth, stale lines or a changed price',async()=>{
    const {run,state,confirm,writes}=fixture()
    state.approved=false
    expect(await run(upgrade)).toBeNull()
    await expect(run({...upgrade,bandwidth:'550'})).rejects.toThrow('有效')
    await expect(run({...upgrade,lineId:'12'})).rejects.toThrow('变化')
    confirm.mockImplementationOnce(async()=>{state.price='300';return true})
    await expect(run(upgrade)).rejects.toThrow('报价已变化')
    expect(writes).toEqual([])
    state.approved=true
    expect(await run(upgrade)).toEqual({type:'ordered',orderId:'911',payment:'2'})
    expect(writes).toEqual(['upgrade'])
  })
})
