import {readMetalConfiguration} from '../shared/vmrackMetalHardware'
import {isIPv4} from 'node:net'
import {randomUUID} from 'node:crypto'
import type {VmrackKeys,RenewalQuote} from '../shared/vmrack'
import {isServerPurchase,validServerPassword,activeFields,type PurchaseKind,type PurchaseQuote,type PurchaseOrder,type PurchaseOrderPage,type Catalog,type CatalogOption,type VpsLine,compatibleMemory} from '../shared/vmrackPurchase'
import {VmrackResponseError,VmrackBusinessError,purchaseRequest,resourceRequest,collectPages,storefrontCatalog,storefrontTrafficSteps} from './vmrack'

const routes:Record<PurchaseKind,string>={vps:'server',metal:'bare-metal',disk:'disk',ip:'ip',ipChange:'ip',snapshot:'snapshot',backup:'backup',traffic:'server-traffic-package'}
const obj=(v:unknown):Record<string,unknown>=>v!==null&&typeof v==='object'&&!Array.isArray(v)?v as Record<string,unknown>:{}
const scalar=(v:unknown)=>typeof v==='string'?v:typeof v==='number'&&Number.isSafeInteger(v)?String(v):''
const idPattern=/^[1-9]\d{0,19}$/
const validCatalogToken=(v:unknown):v is string=>typeof v==='string'&&v.length>0&&v.length<=256&&!/[\s\x00-\x1f\x7f]/.test(v)&&v!=='0'
// The VPS storefront reports inventory separately on the product and each product/route pair.
const soldProduct=(row:Record<string,unknown>|undefined)=>scalar(row?.stock_status)==='3'
const soldRoute=(row:Record<string,unknown>)=>scalar(row.status)==='2'
export function orderId(value:unknown){
  if(typeof value!=='string'||!idPattern.test(value))throw new Error('订单 ID 无效')
  return value
}
export function preparePurchase(rawKind:unknown,input:unknown){
  if(typeof rawKind!=='string'||!Object.hasOwn(routes,rawKind))throw new Error('不支持的购买类型')
  const kind=rawKind as PurchaseKind,raw=obj(input),fields=activeFields(kind,raw)
  if(Object.keys(raw).some(k=>!fields.some(field=>field.key===k)))throw new Error('购买配置含有未知字段')
  const values:Record<string,string>={},quote:Record<string,unknown>={},buy:Record<string,unknown>={}
  for(const f of fields){
    const v=raw[f.key]
    if(f.optional&&(v===''||v===undefined))continue
    if(kind==='ipChange'&&f.key==='address'){
      if(typeof v!=='string'||!isIPv4(v))throw new Error('当前公网 IPv4 地址无效')
      values.address=v
      continue
    }
    if(f.key==='image_id'||f.key==='bandwidth_type_id'){
      if(!validCatalogToken(v))throw new Error('请检查'+f.label)
      values[f.key]=v;buy[f.key]=v
      if(!f.buyOnly)quote[f.key]=v
      continue
    }
    if(f.key==='data_disk_gb'){
      if(typeof v!=='string'||v.length>1024||!v.split(',').every(s=>/^[1-9]\d{1,4}$/.test(s)&&Number(s)>=50&&Number(s)<=32768))throw new Error('每块数据盘容量须为 50 至 32768 GB')
      values[f.key]=v
      continue
    }
    if(typeof v!=='string'||!(/^(0|[1-9]\d{0,19})$/.test(v))
      ||(f.catalog&&!idPattern.test(v))||(f.options&&!f.options.some(o=>o.value===v))
      ||(!f.catalog&&(!Number.isSafeInteger(Number(v))||Number(v)<(f.min??0)||(f.max!==undefined&&Number(v)>f.max))))throw new Error('请检查'+f.label)
    values[f.key]=v
    buy[f.key]=f.number?Number(v):v
    if(!f.buyOnly)quote[f.key]=buy[f.key]
  }
  if(kind==='vps'){
    if(!compatibleMemory(values.cpu,values.memory))throw new Error('CPU 与内存规格不匹配')
    for(const payload of [quote,buy]){
      if(values.billing_mode==='2')payload.traffic={traffic:Number(values.traffic_limit),unit:Number(values.traffic_unit)}
      if(values.data_disk_gb)payload.data_disks=values.data_disk_gb.split(',').map(size_gb=>({size_gb,quantity:1}))
      for(const key of ['billing_mode','traffic_limit','traffic_unit','data_disk_gb'])delete payload[key]
    }
  }
  if(['vps','disk','metal'].includes(kind))buy.auto_renew=false
  if(kind==='ip')quote.type=1
  if(kind==='ipChange'){
    quote.resource_type=buy.resource_type=Number(values.resource_type??'1')
    quote.type=6
  }
  return {kind,values,buy,quote}
}
type Draft=ReturnType<typeof preparePurchase>
// Resolve the displayed IPv4 against this account's current bindings. The IP
// resource ID is never supplied by the renderer or inferred from the server ID.
async function boundIPv4(keys:VmrackKeys,serverId:string,address:string,resourceType:string,signal:AbortSignal,send:typeof fetch){
  const ips=await collectPages(offset=>resourceRequest(keys,'/v1/cloud/ips?limit=100&offset='+offset+'&order=asc&server_id='+serverId+'&sort=created_at',signal,send),item=>{
    const row=obj(item)
    return {id:scalar(row.id),server:scalar(row.server_id),type:scalar(row.resource_type),address:scalar(row.address),status:scalar(row.status)}
  })
  const matches=ips.filter(ip=>ip.server===serverId&&ip.type===resourceType&&ip.address===address)
  if(matches.length!==1||!idPattern.test(matches[0].id)||matches[0].status!=='2')
    throw new Error('当前公网 IP 已变化或不在使用中，请刷新服务器详情')
  return matches[0].id
}
async function pricing(keys:VmrackKeys,draft:Draft,signal:AbortSignal,send:typeof fetch){
  if(draft.kind==='ipChange'){
    const id=await boundIPv4(keys,draft.values.server_id,draft.values.address,draft.values.resource_type??'1',signal,send)
    if(draft.quote.ip_id!==undefined&&draft.quote.ip_id!==id)throw new Error('公网 IP 绑定已变化，未下单。请刷新服务器详情')
    draft.quote.ip_id=id
  }
  const data=await purchaseRequest(keys,'/v1/cloud/quotes/'+routes[draft.kind],signal,send,draft.quote)
  return priceDetails(data.quote)
}
function priceDetails(raw:unknown){
  const row=obj(raw)
  function cents(key:string){
    const v=scalar(row[key])
    if(!/^\d{1,20}$/.test(v))throw new Error('VMRack 未返回有效报价，请重新询价')
    return BigInt(v).toString()
  }
  return {total:cents('total'),subtotal:row.subtotal==null?'':cents('subtotal'),discount:row.discount==null?'':cents('discount')}
}
async function renewalTerms(keys:VmrackKeys,resource:RenewalQuote['resource'],resourceId:unknown,signal:AbortSignal,send:typeof fetch){
  if(typeof resourceId!=='string'||!idPattern.test(resourceId))throw new Error('续费资源 ID 无效')
  const disk=resource==='disk'
  const route={disk:'disk',metal:'bare-metal',server:'server'}[resource]
  const data=await purchaseRequest(keys,'/v1/cloud/quotes/'+route+'-renewal',signal,send,{id:resourceId})
  if(!Array.isArray(data.list)||!data.list.length)throw new Error(disk?'暂无独立续费报价，套餐内数据盘请随云服务器续费':'当前服务器暂无可用的续费报价')
  const seen=new Set<string>()
  return data.list.map(item=>{
    const row=obj(item),months=scalar(row.tenancy_months)
    if(!['1','3','6','12','24'].includes(months)||(disk&&months==='24')||seen.has(months))throw new Error('平台返回的续费期限无效')
    seen.add(months)
    return {months,resource,resourceId,...priceDetails(row.quote)}
  }).sort((a,b)=>Number(a.months)-Number(b.months))
}
function parseOrder(raw:unknown):PurchaseOrder{
  const row=obj(raw),id=orderId(scalar(row.order_id))
  const ids=[scalar(row.resource_id),...(Array.isArray(row.resource_ids)?row.resource_ids.map(scalar):[])]
  return {id,amount:scalar(row.amount),status:scalar(row.status),paymentMethod:scalar(row.payment_method),payment:scalar(row.payment_status),delivery:scalar(row.resource_status),
    reason:typeof row.payment_failed_reason==='string'?row.payment_failed_reason.slice(0,512):'',resourceIds:[...new Set(ids.filter(x=>idPattern.test(x)))]}
}
export async function listOrders(keys:VmrackKeys,offset:unknown,limit:unknown,signal:AbortSignal,send:typeof fetch=fetch):Promise<PurchaseOrderPage>{
  if(typeof offset!=='number'||!Number.isSafeInteger(offset)||offset<0||
     typeof limit!=='number'||!Number.isInteger(limit)||limit<1||limit>500)throw new Error('订单分页参数无效')
  const data=await purchaseRequest(keys,'/v1/cloud/purchases?limit='+limit+'&offset='+offset,signal,send)
  const raw=data.total
  const total=raw==null||raw===''?undefined:Number(scalar(raw))
  if(total!==undefined&&(!/^\d+$/.test(scalar(raw))||!Number.isSafeInteger(total)))throw new Error('平台返回的订单总数无效')
  const rows=data.list??(total!==undefined&&offset>=total?[]:null)
  if(!Array.isArray(rows)||rows.length>limit||total!==undefined&&rows.length>Math.max(0,total-offset))
    throw new Error('平台返回的订单列表格式无效')
  const list=rows.map(parseOrder)
  if(new Set(list.map(row=>row.id)).size!==list.length)throw new Error('平台返回了重复订单，请刷新列表')
  return {list,total}
}
export async function lookupOrder(keys:VmrackKeys,input:unknown,signal:AbortSignal,send:typeof fetch=fetch){
  const id=orderId(input),data=await purchaseRequest(keys,'/v1/cloud/purchases/'+id,signal,send)
  const order=parseOrder(data.order)
  if(order.id!==id)throw new Error('平台返回的订单号不匹配')
  return order
}
// The renderer can submit only a single-use reference to an immutable, account-scoped quote.
export class PurchaseSession{
  private pending?:{scope:string;time:number;offers:({draft:Draft;result:PurchaseQuote}|{draft:null;result:RenewalQuote})[]}
  private sequence=0
  async quote(keys:VmrackKeys,scope:string,kind:unknown,values:unknown,signal:AbortSignal,send:typeof fetch=fetch){
    const n=++this.sequence
    this.pending=undefined
    const draft=preparePurchase(kind,values)
    const result={kind:draft.kind,values:draft.values,ticket:randomUUID(),...await pricing(keys,draft,signal,send)}
    if(n!==this.sequence)throw new Error('购买配置已变化，请重新询价')
    this.pending={scope,offers:[{draft,result}],time:Date.now()}
    return {...result,values:{...result.values}}
  }
  async renewals(keys:VmrackKeys,scope:string,id:unknown,signal:AbortSignal,send:typeof fetch=fetch,resource:RenewalQuote['resource']='server'){
    const n=++this.sequence
    this.pending=undefined
    const terms=await renewalTerms(keys,resource,id,signal,send)
    if(n!==this.sequence)throw new Error('续费配置已变化，请重新询价')
    const quotes:RenewalQuote[]=terms.map(term=>({...term,kind:'renewal',ticket:randomUUID()}))
    // All periods belong to the same offer. Selecting one consumes every ticket.
    this.pending={scope,time:Date.now(),offers:quotes.map(result=>({draft:null,result}))}
    return quotes.map(q=>({...q}))
  }
  async submit(keys:VmrackKeys,scope:string,ticket:unknown,confirm:(quote:PurchaseQuote|RenewalQuote)=>Promise<boolean>,check:()=>void,signal:()=>AbortSignal,send:typeof fetch=fetch,password?:unknown){
    const pending=this.pending,p=pending?.offers.find(o=>o.result.ticket===ticket)
    if(!pending||!p||pending.scope!==scope||Date.now()-pending.time>300000)throw new Error('报价已失效，请重新询价')
    this.pending=undefined
    if(password!==undefined&&(!p.draft||!isServerPurchase(p.draft.kind)||p.draft.buy.key_pair_id||!validServerPassword(password)))throw new Error('服务器登录凭证无效，请重新检查密码和 SSH 密钥')
    if(!await confirm(p.result))return null
    check()
    if(p.draft?.kind==='vps'){
      const {product_id,bandwidth_type_id}=p.draft.values
      const product=(await storefrontCatalog(keys,'vpsProducts',signal(),send)).find(row=>scalar(row.id)===product_id)
      if(soldProduct(product))throw new Error('当前机房规格已售罄，未下单。')
      if(Array.isArray(product?.bandwidth_configs)&&product.bandwidth_configs.map(obj).some(row=>scalar(row.bandwidth_type_id)===bandwidth_type_id&&soldRoute(row)))throw new Error('当前公网线路已售罄，未下单。')
      check()
    }
    let current:ReturnType<typeof priceDetails>|undefined,path:string,body:Record<string,unknown>
    if(p.draft){
      current=await pricing(keys,p.draft,signal(),send)
      path=p.draft.kind==='ipChange'?'/v1/cloud/ips/'+p.draft.quote.ip_id+'/change':'/v1/cloud/purchases/'+routes[p.draft.kind]
      body=password===undefined?p.draft.buy:{...p.draft.buy,password}
    }else{
      const {resource,resourceId,months}=p.result
      current=(await renewalTerms(keys,resource,resourceId,signal(),send)).find(t=>t.months===months)
      path='/v1/cloud/renewals'
      body={resource_type:{server:1,metal:2,disk:3}[resource],resource_id:resourceId,tenancy_months:months}
    }
    if(!current||current.total!==p.result.total||current.discount!==p.result.discount||current.subtotal!==p.result.subtotal)throw new Error('平台报价已变化，未下单。请重新询价并确认新价格。')
    check()
    try{
      const data=await purchaseRequest(keys,path,signal(),send,body)
      const order=parseOrder(data.order)
      if(!p.draft&&order.resourceIds.length&&!order.resourceIds.includes(p.result.resourceId))throw new Error('续费订单的资源 ID 不匹配')
      return order
    }catch(e){
      if(e instanceof VmrackBusinessError)throw e
      throw new Error('未取得可核实的购买订单，请先核对 VMRack 订单或资源，避免重复扣款。'+(e instanceof VmrackResponseError||password===undefined&&e instanceof Error?e.message:'请求未完成'))
    }
  }
}
const catalogs:Record<Catalog,string>={vpsProducts:'products/vps',metalProducts:'products/bare-metals',vpsImages:'images?resource_type=1',metalImages:'images?resource_type=2',lines:'bandwidth-types',servers:'servers',metals:'bare-metals',disks:'disks',systemDisks:'disks',keys:'key-pairs',backups:'backups',systemBackups:'backups'}
function ipCount(value:unknown){
  const raw=scalar(value).trim()
  return /^\d+$/.test(raw)&&Number.isSafeInteger(Number(raw))?Number(raw):null
}
function chineseText(raw:unknown){
  if(typeof raw==='string'){try{raw=JSON.parse(raw)}catch{return ''}}
  return scalar(obj(raw)['zh-CN']).trim()
}
export async function purchaseCatalog(keys:VmrackKeys,raw:unknown,signal:AbortSignal,send:typeof fetch=fetch){
  if(typeof raw!=='string'||!Object.hasOwn(catalogs,raw))throw new Error('不支持的资源目录')
  const base='/v1/cloud/'+catalogs[raw as Catalog]
  const normalize=(value:unknown)=>{
    const row=obj(value),image=raw.endsWith('Images'),id=scalar(image?(row.id??row.image_id):row.id)
    if((image||raw==='lines')?!validCatalogToken(id):!idPattern.test(id))throw new Error('资源目录 ID 无效')
    const n=(x:unknown)=>Number.isSafeInteger(Number(x))&&Number(x)>=0?Number(x):0
    const choices=(x:unknown)=>Array.isArray(x)?[...new Set(x.map(scalar).filter(s=>/^[1-9]\d*$/.test(s)))]:[]
    const option:CatalogOption={value:id,label:(scalar(row.name)||scalar(row.remark)||scalar(obj(row.disk).name)||id).slice(0,180)}
    if(raw==='disks'){
      if(row.status!=null)option.disabled=!['2','4'].includes(scalar(row.status))
      const type=Number(row.disk_type)===1?'系统盘':Number(row.disk_type)===2?'数据盘':''
      if(type)option.label+=' · '+type+(row.size_gb?' '+scalar(row.size_gb)+' GB':'')
    }
    if(raw==='lines'||raw==='vpsProducts'||raw==='metalProducts')option.description=scalar(row.description).slice(0,220)
    if(raw==='vpsProducts'||raw==='metalProducts'){
      option.disabled=row.purchasable===false
      const configs=row.bandwidth_configs
      const lineConfig=configs==null?'missing':!Array.isArray(configs)||configs.some(l=>!validCatalogToken(scalar(obj(l).bandwidth_type_id)))?'invalid':'provided'
      const network={lineConfig:lineConfig as 'missing'|'invalid'|'provided',
        maxIps:row.max_ipv4_num==null?null:n(row.max_ipv4_num),
        lines:(Array.isArray(configs)?configs:[]).map(obj).filter(line=>validCatalogToken(scalar(line.bandwidth_type_id))).map(line=>({
          ...(raw==='metalProducts'||n(line.bandwidth_step)>1?{bandwidthStep:n(line.bandwidth_step)||1}:{}),
          id:scalar(line.bandwidth_type_id),min:n(line.min_bandwidth),max:n(line.max_bandwidth),minTraffic:n(line.min_traffic),maxTraffic:n(line.max_traffic),unit:scalar(line.traffic_unit),disabled:line.purchasable===false,
          steps:(Array.isArray(line.traffic_steps)?line.traffic_steps:[]).map(obj).map(s=>({traffic:n(s.traffic),bandwidth:n(s.bandwidth)})).filter(s=>s.traffic&&s.bandwidth).sort((a,b)=>a.traffic-b.traffic)
        }))}
      if(raw==='metalProducts'){
        const configuration=readMetalConfiguration(row)
        option.metal={...network,baseIps:ipCount(row.ipv4_num),maxIps:ipCount(row.max_ipv4_num),configuration}
      }else option.vps={...network,cpu:choices(row.cpu_options),memory:choices(row.memory_options),minimumDisk:n(row.min_system_disk_gb)}
    }
    return {id,option,available:row.purchasable!==false&&(raw!=='systemDisks'||Number(row.disk_type)===1)&&(!['backups','systemBackups'].includes(raw)||Number(row.status)===1)&&(raw!=='systemBackups'||Number(obj(row.disk).type)===1)}
  }
  let rows
  if(raw==='lines'||raw.endsWith('Images')){
    const data=await resourceRequest(keys,base,signal,send)
    if(!Array.isArray(data.list)&&String(data.total)!=='0')throw new Error('资源目录格式无效')
    const list=Array.isArray(data.list)?data.list:[]
    rows=(raw.endsWith('Images')?list.filter(item=>validCatalogToken(scalar(obj(item).id??obj(item).image_id))):list).map(normalize)
    if(list.length&&!rows.length)throw new Error('平台返回的镜像列表缺少有效镜像 ID')
  }else rows=await collectPages(offset=>resourceRequest(keys,base+'?limit=100&offset='+offset,signal,send),normalize)
  const options=rows.filter(r=>raw==='vpsProducts'||raw==='metalProducts'||r.available).map(r=>r.option)
  if(raw==='vpsProducts'){
    if(options.length){
      const products=new Map((await storefrontCatalog(keys,'vpsProducts',signal,send)).map(p=>[scalar(p.id),p]))
      const tiers=new Map<string,ReturnType<typeof storefrontTrafficSteps>>()
      const tasks:Promise<void>[]=[]
      for(const p of options){
        const product=products.get(p.value),region=scalar(product?.region_id),configs=product?.bandwidth_configs
        if(soldProduct(product))p.soldOut=true
        if(!Array.isArray(configs)||!p.vps)continue
        const soldRoutes=new Set(configs.map(obj).filter(soldRoute).map(c=>scalar(c.bandwidth_type_id)))
        for(const line of p.vps.lines)if(soldRoutes.has(line.id))line.soldOut=true
        if(p.vps.lineConfig==='invalid'||p.vps.lines.length)continue
        const ids=configs.map(c=>scalar(obj(c).bandwidth_type_id))
        if(!ids.every(validCatalogToken))continue
        p.vps!.regionalLineIds=[...new Set(ids)]
        p.vps!.regionalBandwidth=configs.map(c=>{
          const row=obj(c),id=scalar(row.bandwidth_type_id)
          const positive=(v:unknown)=>Number.isSafeInteger(Number(v))&&Number(v)>0?Number(v):0
          const line:VpsLine={id,min:positive(row.min_bandwidth),max:positive(row.max_bandwidth),
            bandwidthStep:positive(row.bandwidth_step)||1,minTraffic:positive(row.min_traffic),maxTraffic:positive(row.max_traffic),
            unit:scalar(row.traffic_unit),steps:[],disabled:row.purchasable===false,storefrontTraffic:true,...(soldRoutes.has(id)?{soldOut:true}:{})}
          if(region&&line.maxTraffic&&['1','2'].includes(line.unit)){
            const key=JSON.stringify([region,id])
            if(!tiers.has(key))tiers.set(key,storefrontTrafficSteps(keys,region,id,signal,send))
            tasks.push(tiers.get(key)!.then(steps=>{line.steps=steps}))
          }
          return line
        })
      }
      await Promise.all(tasks)
    }
  }else if(raw==='metalProducts'&&options.length){
    // Match the deployment page's included IP count to the signed product by ID.
    const storefront=await storefrontCatalog(keys,'metalProducts',signal,send)
    const byId=new Map(storefront.map(row=>[scalar(row.id),row]))
    for(const option of options){
      const detail=byId.get(option.value),spec=option.metal
      if(!detail||!spec)continue
      spec.baseIps=ipCount(detail.ipv4_num)??spec.baseIps
      spec.maxIps??=ipCount(detail.max_ipv4_num)
    }
  }else if(raw==='lines'&&options.length){
    const names=new Map((await storefrontCatalog(keys,'lines',signal,send)).map(l=>[scalar(l.id),l]))
    const translations=new Map([['Premium Hybrid','三网精品（混合回程）'],['Premium','三网精品'],['Platinum','三网优化'],['Global BGP','美国原生']])
    for(const line of options){
      const localized=names.get(line.value)
      const index=scalar(localized?.index)
      if(/^\d+$/.test(index)&&Number.isSafeInteger(Number(index)))line.routeOrder=Number(index)
      line.label=(chineseText(localized?.name)||translations.get(line.label)||line.label).slice(0,180)
      line.description=(chineseText(localized?.desc)||line.description||'').slice(0,220)
    }
  }
  return options
}
