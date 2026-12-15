import {describe,expect,it,vi} from 'vitest'
import {listOrders,lookupOrder,preparePurchase,PurchaseSession,purchaseCatalog} from '../src/main/vmrackPurchase'
import type {PurchaseKind} from '../src/shared/vmrackPurchase'
import type {VmrackKeys} from '../src/shared/vmrack'
const keys:VmrackKeys={region:'la',accessKey:'TEST',secretKey:'test-only'}
const signal=()=>new AbortController().signal,ok=()=>{},yes=async()=>true
const q={total:'1199',subtotal:'1299',discount:'100'},disk={size_gb:'50',tenancy_months:'1',disk_source:'1'}
const compute={product_id:'1001',bandwidth_type_id:'1',bandwidth:'10',additional_ip_count:'0',tenancy_months:'1',image_id:'2013000000000000009'}
const orderId='2013000000000000009'
function fixture(){
  const calls:{path:string;method:string;body?:Record<string,unknown>}[]=[]
  const send=vi.fn<typeof fetch>(async(input,init)=>{
    const url=new URL(String(input))
    if(url.origin==='https://api.vmrack.net'){
      expect(init?.headers).toBeUndefined()
      return Response.json({list:[]})
    }
    expect(url.origin).toBe('https://openapi-la.vmrack.net')
    expect(init?.redirect).toBe('error')
    calls.push({path:url.pathname,method:init?.method??'GET',body:init?.body?JSON.parse(String(init.body)):undefined})
    return Response.json(url.pathname.includes('/quotes/')?{quote:q}:{code:12156200,data:{order:{order_id:orderId,status:5,resource_status:3,amount:1199}}})
  })
  return {calls,send,session:new PurchaseSession()}
}
describe('VMRack purchase',()=>{
  const examples:[PurchaseKind,string,Record<string,string>][]=[
    ['vps','server',{...compute,cpu:'2',memory:'4',system_disk_gb:'40',billing_mode:'1',os_source:'1'}],['metal','bare-metal',compute],
    ['disk','disk',disk],['backup','backup',{disk_id:'25',retention_days:'7'}],['snapshot','snapshot',{disk_id:'26',retention_days:'14'}],
    ['ip','ip',{resource_type:'1',server_id:orderId,quantity:'2'}],['traffic','server-traffic-package',{server_id:'33',traffic:'10',unit:'1'}]
  ]
  it.each(examples)('quotes, confirms and submits %s exactly once',async(kind,path,values)=>{
    const {calls,send,session}=fixture()
    const offer=await session.quote(keys,'scope',kind,values,signal(),send)
    expect(offer.total).toBe(q.total)
    expect(calls.map(c=>c.path)).toEqual(['/v1/cloud/quotes/'+path])
    const submit=()=>session.submit(keys,'scope',offer.ticket,yes,ok,signal,send)
    const first=submit()
    await expect(submit()).rejects.toThrow('失效')
    expect(await first).toMatchObject({id:orderId,status:'5',delivery:'3'})
    expect(calls.map(c=>[c.method,c.path])).toEqual([['POST','/v1/cloud/quotes/'+path],['POST','/v1/cloud/quotes/'+path],['POST','/v1/cloud/purchases/'+path]])
    if(kind==='ip'){expect(calls[0].body?.type).toBe(1);expect(calls[2].body).not.toHaveProperty('type')}
    if(kind==='vps'){expect(calls[0].body).not.toHaveProperty('image_id');expect(calls[2].body).toMatchObject({cpu:2,image_id:compute.image_id,os_source:1,auto_renew:false})}
    if(kind==='disk')expect(calls[2].body).toEqual({...disk,disk_source:1,auto_renew:false})
  })
  it('prices metered VPS and additional disk, keeps backup source out of the quote',()=>{
    const {image_id,...base}=compute
    const {quote,buy}=preparePurchase('vps',{...base,cpu:'2',memory:'4',system_disk_gb:'40',billing_mode:'2',traffic_limit:'5',traffic_unit:'2',os_source:'2',backup_id:'283',data_disk_gb:'80'})
    const priced={traffic:{traffic:5,unit:2},data_disks:[{size_gb:'80',quantity:1}]}
    expect(quote).toMatchObject(priced)
    expect(quote).not.toHaveProperty('os_source')
    expect(buy).not.toHaveProperty('image_id')
    expect(buy).toMatchObject({...priced,backup_id:'283',os_source:2})
    expect(()=>preparePurchase('disk',{...disk,backup_id:'44'})).toThrow()
  })
  it('binds offers to scope and cancels without sending a purchase',async()=>{
    const {session,calls,send}=fixture()
    const offer=await session.quote(keys,'original','disk',disk,signal(),send)
    await expect(session.submit(keys,'other',offer.ticket,yes,ok,signal,send)).rejects.toThrow('失效')
    expect(await session.submit(keys,'original',offer.ticket,async()=>false,ok,signal,send)).toBeNull()
    expect(calls).toHaveLength(1)
  })
  it.each(['vps','metal'] as const)('sends a custom %s password only in the confirmed purchase',async(kind)=>{
    const {session,send,calls}=fixture(),secret='ExamplePass273'
    const make=(extra={})=>session.quote(keys,'a',kind,{...examples[kind==='vps'?0:1][2],...extra},signal(),send)
    const offer=await make()
    const confirm=vi.fn(async(q:unknown)=>{expect(JSON.stringify(q)).not.toContain(secret);return true})
    await session.submit(keys,'a',offer.ticket,confirm,ok,signal,send,secret)
    expect(calls.map(c=>c.body?.password)).toEqual([undefined,undefined,secret])
    expect(calls[2].body).not.toHaveProperty('key_pair_id')
    for(const [extra,pwd] of [[{},'short'],[{key_pair_id:'123'},secret]] as const){
      const ticket=(await make(extra)).ticket
      await expect(session.submit(keys,'a',ticket,yes,ok,signal,send,pwd)).rejects.toThrow('登录凭证无效')
    }
    const declined=await make()
    expect(await session.submit(keys,'a',declined.ticket,async()=>false,ok,signal,send,secret)).toBeNull()
    expect(calls.filter(c=>c.path.includes('/purchases/'))).toHaveLength(1)
  })
  it('declines expired, superseded or repriced offers and checks the active context',async()=>{
    const {session,calls,send}=fixture(),quote=()=>session.quote(keys,'a','disk',disk,signal(),send)
    const first=await quote(),second=await quote(),submit=(ticket:string)=>session.submit(keys,'a',ticket,yes,ok,signal,send)
    await expect(submit(first.ticket)).rejects.toThrow('失效')
    send.mockResolvedValueOnce(Response.json({quote:{...q,total:'1200'}}))
    await expect(submit(second.ticket)).rejects.toThrow('报价已变化')
    const third=await quote()
    const clock=vi.spyOn(Date,'now').mockReturnValue(Date.now()+301000)
    try{await expect(submit(third.ticket)).rejects.toThrow('失效')}finally{clock.mockRestore()}
    const fourth=await quote()
    await expect(session.submit(keys,'a',fourth.ticket,yes,()=>{throw Error('locked')},signal,send)).rejects.toThrow('locked')
    expect(calls.every(c=>c.path.includes('/quotes/'))).toBe(true)
  })
  it('preserves the quote configuration, never retries ambiguous POSTs and rejects incomplete responses',async()=>{
    const {session,send,calls}=fixture(),input={...disk},offer=await session.quote(keys,'a','disk',input,signal(),send)
    input.size_gb='100'
    send.mockResolvedValueOnce(Response.json({quote:q})).mockRejectedValueOnce(new Error('timeout'))
    const submit=()=>session.submit(keys,'a',offer.ticket,yes,ok,signal,send)
    await expect(submit()).rejects.toThrow('避免重复扣款')
    expect(JSON.parse(String(send.mock.calls.at(-1)?.[1]?.body)).size_gb).toBe('50')
    await expect(submit()).rejects.toThrow('失效')
    send.mockResolvedValueOnce(Response.json({quote:{subtotal:9}}))
    await expect(session.quote(keys,'a','disk',disk,signal(),send)).rejects.toThrow('有效报价')
    expect(calls[0].body).toEqual({size_gb:'50',tenancy_months:'1'})
  })
  it('loads one signed purchase page, preserving the wire digits and payment failure on HTTP 200',async()=>{
    const send=vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(
      '{"code":12156200,"data":{"total":"501","list":[{"order_id":2013000000000000009,"amount":1299,"payment_method":1,"status":"6","payment_status":1,"payment_failed_reason":"余额不足","resource_id":"0","resource_ids":[2013000000000000001,"2013000000000000001","0"],"resource_status":2,"internal":"omit"}]}}'
    ))
    expect(await listOrders(keys,500,20,signal(),send)).toEqual({total:501,list:[{
      id:orderId,amount:'1299',status:'6',paymentMethod:'1',payment:'1',delivery:'2',reason:'余额不足',resourceIds:['2013000000000000001']
    }]})
    expect(send).toHaveBeenCalledTimes(1)
    const [url,options]=send.mock.calls[0]
    expect(String(url)).toBe('https://openapi-la.vmrack.net/v1/cloud/purchases?limit=20&offset=500')
    expect(options?.method??'GET').toBe('GET')
    expect(options?.body).toBeUndefined()
    expect(new Headers(options?.headers).get('authorization')).toContain('VM4-HMAC-SHA256')
  })
  it('validates order paging, optional count, empty results and malformed responses',async()=>{
    const send=vi.fn<typeof fetch>()
    for(const [offset,limit] of [[-1,20],[0,501],[0,0],[1.1,1],['0',20],[0,'1&offset=5']]){
      await expect(listOrders(keys,offset,limit,signal(),send)).rejects.toThrow('分页参数')
    }
    expect(send).not.toHaveBeenCalled()
    send.mockResolvedValueOnce(Response.json({total:'0'}))
    expect(await listOrders(keys,0,20,signal(),send)).toEqual({list:[],total:0})
    send.mockResolvedValueOnce(Response.json({list:[{order_id:'123'}],total:''}))
    expect((await listOrders(keys,0,20,signal(),send)).total).toBeUndefined()
    for(const data of [{total:'-1',list:[]},{total:'1'}, {list:[{order_id:'1'},{order_id:'1'}]},{list:[{order_id:'abc'}]},{list:'bad'}]){
      send.mockResolvedValueOnce(Response.json(data))
      await expect(listOrders(keys,0,20,signal(),send)).rejects.toThrow()
    }
  })
  it('distinguishes payment failure on HTTP 200, retains 64-bit IDs and refuses a different order',async()=>{
    const send=vi.fn<typeof fetch>().mockResolvedValueOnce(new Response('{"order":{"order_id":2013000000000000009,"amount":"0","payment_status":1,"status":6,"payment_failed_reason":"余额不足","resource_ids":[2013000000000000001]}}'))
    expect(await lookupOrder(keys,orderId,signal(),send)).toMatchObject({id:orderId,amount:'0',status:'6',payment:'1',reason:'余额不足',resourceIds:['2013000000000000001']})
    expect(String(send.mock.calls[0][0])).toMatch('/v1/cloud/purchases/'+orderId)
    expect(send.mock.calls[0][1]?.body).toBeUndefined()
    send.mockResolvedValueOnce(Response.json({order:{order_id:'1'}}))
    await expect(lookupOrder(keys,orderId,signal(),send)).rejects.toThrow('不匹配')
  })
  it('keeps opaque image IDs intact from the catalog to the purchase, skipping unusable rows',async()=>{
    const image='img-ubuntu-24.04-x64'
    const send=vi.fn<typeof fetch>(async()=>Response.json({list:[{id:image,name:'Ubuntu'},{id:null}],total:'2'}))
    expect(await purchaseCatalog(keys,'vpsImages',signal(),send)).toEqual([{value:image,label:'Ubuntu'}])
    const {buy,quote}=preparePurchase('vps',{...examples[0][2],image_id:image})
    expect(buy.image_id).toBe(image)
    expect(quote).not.toHaveProperty('image_id')
  })
  it('shows the explanation from the quote envelope for HTTP and business failures',async()=>{
    async function quote(body:unknown,status=200){
      return new PurchaseSession().quote(keys,'fixture','disk',disk,signal(),async()=>Response.json(body,{status}))
    }
    await expect(quote({code:12158114,message:'示例说明',data:{token:'not for display'}})).rejects.toThrow(/^示例说明$/)
    await expect(quote({msg:'参数无效'},400)).rejects.toThrow(/^参数无效$/)
    await expect(quote({code:12158114,message:null})).rejects.toThrow(/^询价失败（HTTP 200 · VMRack 业务码 12158114）$/)
    await expect(quote({code:99,message:'Invalid key '+keys.secretKey})).rejects.toThrow('Invalid key [已隐藏]')
    await expect(quote({code:99,message:'Authorization: Bearer fixture'})).rejects.toThrow(/^询价失败（HTTP 200 · VMRack 业务码 99）$/)
  })
  it('distinguishes omitted, empty and malformed product lines and preserves string IDs through quoting',async()=>{
    const configs=[{}, {bandwidth_configs:[]},{bandwidth_configs:[{bandwidth_type_id:null}]},{bandwidth_configs:[{bandwidth_type_id:'la-bgp'}]}]
    const send=vi.fn<typeof fetch>(async()=>Response.json({list:configs.map((c,i)=>({id:String(i+1),...c})),total:4}))
    const products=await purchaseCatalog(keys,'vpsProducts',signal(),send)
    expect(products.map(p=>p.vps?.lineConfig)).toEqual(['missing','provided','invalid','provided'])
    expect(products[3].vps?.lines[0].id).toBe('la-bgp')
    const {quote,buy}=preparePurchase('vps',{...examples[0][2],bandwidth_type_id:'la-bgp'})
    expect(quote.bandwidth_type_id).toBe('la-bgp')
    expect(buy.bandwidth_type_id).toBe('la-bgp')
  })
  it('resolves missing VPS routes by product ID and keeps the signed configuration authoritative',async()=>{
    const product=(id:string,ids?:string[])=>({id,name:'Same name',bandwidth_configs:ids?.map(x=>({bandwidth_type_id:x}))})
    const send=vi.fn<typeof fetch>(async(input,init)=>{
      if(new URL(String(input)).hostname==='api.vmrack.net'){
        expect(init).toMatchObject({method:'GET',credentials:'omit',redirect:'error'})
        expect(init?.headers).toBeUndefined()
        return Response.json({list:[product('2',['999']),product('1',['2125831754123055104']),product('4',[])]})
      }
      return Response.json({list:[product('1',[]),product('2',['signed']),product('3'),product('4')]})
    })
    const opts=await purchaseCatalog(keys,'vpsProducts',signal(),send)
    expect(opts.map(p=>p.vps?.regionalLineIds)).toEqual([['2125831754123055104'],undefined,undefined,[]])
    expect(opts[1].vps?.lines[0].id).toBe('signed')
    const unavailable=vi.fn<typeof fetch>(async(input,init)=>new URL(String(input)).hostname==='api.vmrack.net'?new Response(null,{status:503}):send(input,init))
    expect((await purchaseCatalog(keys,'vpsProducts',signal(),unavailable))[0].vps?.regionalLineIds).toBeUndefined()
  })
  it('matches VPS stock by product and route ID for signed configurations and storefront fallback',async()=>{
    const signed=[{id:'1',bandwidth_configs:[{bandwidth_type_id:'11',min_bandwidth:10},{bandwidth_type_id:'12',purchasable:false}]},{id:'2'}]
    const storefront=[{id:'2',stock_status:1,bandwidth_configs:[{bandwidth_type_id:'11',status:1},{bandwidth_type_id:'12',status:'2'}]},
      {id:'1',stock_status:'3',bandwidth_configs:[{bandwidth_type_id:'11',status:2}]}]
    const [a,b]=await purchaseCatalog(keys,'vpsProducts',signal(),async url=>Response.json({list:new URL(String(url)).hostname==='api.vmrack.net'?storefront:signed,total:2}))
    expect(a.soldOut).toBe(true)
    expect(a.vps?.lines).toMatchObject([{id:'11',soldOut:true,min:10},{id:'12',disabled:true}])
    expect(b.soldOut).toBeUndefined()
    expect(b.vps?.regionalBandwidth?.map(l=>!!l.soldOut)).toEqual([false,true])
  })
  it.each([{stock_status:3},{bandwidth_configs:[{bandwidth_type_id:compute.bandwidth_type_id,status:2}]}])('stops a confirmed VPS purchase if stock sold out after quoting',async stock=>{
    const {session,send,calls}=fixture()
    const offer=await session.quote(keys,'a','vps',examples[0][2],signal(),send)
    send.mockResolvedValueOnce(Response.json({list:[{id:compute.product_id,...stock}]}))
    await expect(session.submit(keys,'a',offer.ticket,yes,ok,signal,send)).rejects.toThrow('已售罄，未下单')
    expect(calls.map(c=>c.path)).toEqual(['/v1/cloud/quotes/server'])
  })
  it('uses the bare-metal catalog for line limits, IP capacity and hardware details',async()=>{
    const product={id:'21',ipv4_num:2,max_ipv4_num:5,configuration:[{key:'处理器',value:'Xeon'}],bandwidth_configs:[{bandwidth_type_id:'la-bgp',min_bandwidth:'15',max_bandwidth:'95',bandwidth_step:'10'}]}
    const send=vi.fn<typeof fetch>(async()=>Response.json({list:[product,{id:'22',purchasable:false}],total:2}))
    const [available,disabled]=await purchaseCatalog(keys,'metalProducts',signal(),send)
    expect(available.metal).toMatchObject({baseIps:2,maxIps:5,configuration:[{name:'处理器',value:'Xeon'}],lines:[{id:'la-bgp',min:15,max:95,bandwidthStep:10}]})
    expect(available.vps).toBeUndefined()
    expect(disabled.disabled).toBe(true)
  })
  it('reads included bare-metal IPv4 by exact product ID and falls back only to the matching signed product',async()=>{
    const signed=[{id:'21',ipv4_num:1,max_ipv4_num:15},{id:'22',ipv4_num:'3'},{id:'23',ipv4_num:''},{id:'24',ipv4_num:7}]
    const catalog=async(online:boolean)=>purchaseCatalog(keys,'metalProducts',signal(),async(input,init)=>{
      if(new URL(String(input)).hostname!=='api.vmrack.net')return Response.json({list:signed,total:signed.length})
      expect(new URL(String(input)).pathname).toBe('/v1/product/product/baremetal/list')
      expect(init).toMatchObject({credentials:'omit',method:'GET'})
      expect(init?.headers).toBeUndefined()
      return online?Response.json({list:[{id:'24',ipv4_num:0},{id:'21',ipv4_num:'10',max_ipv4_num:200},{id:'23',ipv4_num:-1}]}):new Response(null,{status:503})
    })
    const online=await catalog(true)
    expect(online.map(x=>x.metal?.baseIps)).toEqual([10,3,null,0])
    expect(online[0].metal?.maxIps).toBe(15)
    expect((await catalog(false)).map(x=>x.metal?.baseIps)).toEqual([1,3,null,7])
  })
  it('validates configurations and restricts catalog paths',async()=>{
    for(const values of [{...disk,size_gb:'49'},{...disk,tenancy_months:'2'},{...disk,auto_renew:true}])expect(()=>preparePurchase('disk',values)).toThrow()
    expect(()=>preparePurchase('unknown',{})).toThrow()
    const send=vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({list:[{id:'1',name:'system',disk_type:1},{id:'2',name:'data',disk_type:2}],total:2}))
    expect(await purchaseCatalog(keys,'systemDisks',signal(),send)).toEqual([{value:'1',label:'system'}])
    await expect(purchaseCatalog(keys,'../purchases/disk',signal(),send)).rejects.toThrow('目录')
  })
})

describe('VMRack server renewal',()=>{
  const id='2013000000000000101'
  const terms=[{tenancy_months:'12',quote:{total:'12000'}},{tenancy_months:1,quote:q}]
  it('selects a single period, rechecks price, uses the original instance ID and consumes all offers',async()=>{
    const {session,send}=fixture()
    send.mockResolvedValueOnce(Response.json({code:12156200,data:{list:terms}}))
      .mockResolvedValueOnce(Response.json({list:terms}))
      .mockResolvedValueOnce(Response.json({order:{order_id:orderId,resource_id:id,status:0,payment_status:1,payment_failed_reason:'余额不足'}}))
    const offers=await session.renewals(keys,'scope',id,signal(),send)
    expect(offers.map(row=>row.months)).toEqual(['1','12'])
    const submit=(i:number,scope='scope')=>session.submit(keys,scope,offers[i].ticket,yes,ok,signal,send)
    await expect(submit(0,'other')).rejects.toThrow('失效')
    offers[1].resourceId='7'
    const result=await submit(1)
    expect(result).toMatchObject({id:orderId,payment:'1',reason:'余额不足'})
    await expect(submit(0)).rejects.toThrow('失效')
    const quoteCall=['/v1/cloud/quotes/server-renewal','POST',{id}]
    expect(send.mock.calls.map(([url,init])=>[new URL(String(url)).pathname,init?.method,JSON.parse(String(init?.body))]))
      .toEqual([quoteCall,quoteCall,['/v1/cloud/renewals','POST',{resource_type:1,resource_id:id,tenancy_months:'12'}]])
  })
  it('renews a disk only with a disk quote, an eligible term and the original disk ID',async()=>{
    const {session,send}=fixture()
    const request=()=>session.renewals(keys,'scope',id,signal(),send,'disk')
    send.mockResolvedValueOnce(Response.json({list:[{tenancy_months:24,quote:q}]}))
    await expect(request()).rejects.toThrow('期限')
    send.mockClear()
    send.mockResolvedValueOnce(Response.json({list:terms})).mockResolvedValueOnce(Response.json({list:terms}))
      .mockResolvedValueOnce(Response.json({order:{order_id:orderId,resource_id:id}}))
    const [offer]=await request()
    expect(offer).toMatchObject({resource:'disk',resourceId:id})
    offer.resource='server';offer.resourceId='7'
    const submit=()=>session.submit(keys,'scope',offer.ticket,yes,ok,signal,send)
    expect((await submit())?.id).toBe(orderId)
    await expect(submit()).rejects.toThrow('失效')
    const quote=['/v1/cloud/quotes/disk-renewal','POST',{id}]
    expect(send.mock.calls.map(([url,init])=>[new URL(String(url)).pathname,init?.method,JSON.parse(String(init?.body))]))
      .toEqual([quote,quote,['/v1/cloud/renewals','POST',{resource_type:3,resource_id:id,tenancy_months:'1'}]])
  })
  it('never pays when cancelled, repriced, or the selected term disappears',async()=>{
    for(const next of [null,[terms[0]],[{tenancy_months:1,quote:{...q,total:1222}}]]){
      const {session,send}=fixture()
      send.mockResolvedValueOnce(Response.json({list:terms})).mockResolvedValueOnce(Response.json({list:next}))
      const [offer]=await session.renewals(keys,'scope',id,signal(),send)
      const result=session.submit(keys,'scope',offer.ticket,async()=>!!next,ok,signal,send)
      if(next)await expect(result).rejects.toThrow('平台报价已变化')
      else expect(await result).toBeNull()
      expect(send.mock.calls.every(([url])=>String(url).endsWith('/quotes/server-renewal'))).toBe(true)
    }
  })
  it('rejects invalid or duplicate quote data and never retries an uncertain payment',async()=>{
    const {session,send}=fixture()
    const request=()=>session.renewals(keys,'scope',id,signal(),send)
    for(const list of [[],[terms[0],terms[0]],[{tenancy_months:'2',quote:q}],[{tenancy_months:1,quote:{total:-20}}]]){
      send.mockResolvedValueOnce(Response.json({list}))
      await expect(request()).rejects.toThrow()
    }
    send.mockResolvedValueOnce(Response.json({list:terms})).mockResolvedValueOnce(Response.json({list:terms})).mockRejectedValueOnce(new Error('timeout'))
    const [offer]=await request()
    const submit=()=>session.submit(keys,'scope',offer.ticket,yes,ok,signal,send)
    await expect(submit()).rejects.toThrow('避免重复扣款')
    await expect(submit()).rejects.toThrow('失效')
    expect(send.mock.calls.filter(([url])=>String(url).endsWith('/renewals'))).toHaveLength(1)
  })
})
