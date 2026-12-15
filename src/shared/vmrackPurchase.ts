export type PurchaseKind='vps'|'metal'|'disk'|'ip'|'ipChange'|'snapshot'|'backup'|'traffic'
export const purchaseNames:Record<PurchaseKind,string>={vps:'自定义 VPS',metal:'自定义裸金属',disk:'云硬盘',ip:'普通公网 IP',ipChange:'更换公网 IP',snapshot:'快照',backup:'备份',traffic:'VPS 流量包'}
export type Catalog='vpsProducts'|'metalProducts'|'vpsImages'|'metalImages'|'lines'|'servers'|'metals'|'disks'|'systemDisks'|'keys'|'backups'|'systemBackups'
type Option={value:string;label:string}
export interface PurchaseField {key:string;label:string;initial?:string;options?:Option[];catalog?:Catalog;optional?:boolean;number?:boolean;min?:number;max?:number;buyOnly?:boolean;when?:[string,string]}
const opts=(pairs:[string,string][])=>pairs.map(([value,label])=>({value,label}))
const months=(disk=false):PurchaseField=>({key:'tenancy_months',label:'购买时长',initial:'1',options:(disk?[1,3,6,12]:[1,3,6,12,24]).map(n=>({value:String(n),label:n+' 个月'}))})
const id=(key:string,label:string,catalog:Catalog,buyOnly=false,optional=false):PurchaseField=>({key,label,catalog,buyOnly,optional})
const num=(key:string,label:string,initial:string,min:number,max?:number,number=false):PurchaseField=>({key,label,initial,min,max,number})
const mode=(key:string,label:string,first:string,second:string,buyOnly=false):PurchaseField=>({key,label,options:opts([['1',first],['2',second]]),initial:'1',number:true,buyOnly})
const when=(field:PurchaseField,key:string,value:string):PurchaseField=>({...field,when:[key,value]})
const compute=(metal:boolean):PurchaseField[]=>[
  id('product_id','产品',metal?'metalProducts':'vpsProducts'),
  ...(metal?[]:[num('cpu','CPU（核）','1',1,undefined,true),num('memory','内存（GB）','2',1,undefined,true),num('system_disk_gb','系统盘（GB）','20',20,1024)]),
  id('bandwidth_type_id','带宽线路','lines'),num('bandwidth','公网带宽（Mbps）','',1),num('additional_ip_count','附加 IPv4 数量','0',0,undefined,true),
  ...(metal?[]:[mode('billing_mode','带宽计费','固定带宽','按流量'),
    when(num('traffic_limit','流量额度','',1,undefined,true),'billing_mode','2'),
    when(mode('traffic_unit','额度单位','GB','TB'),'billing_mode','2'),
    {...num('data_disk_gb','附加数据盘（GB，可选）','',50,32768),optional:true}]),
  months(),...(metal?[id('image_id','系统镜像','metalImages',true)]:[
    mode('os_source','系统来源','公有镜像','系统盘备份',true),
    when(id('image_id','系统镜像','vpsImages',true),'os_source','1'),
    when(id('backup_id','系统盘备份','systemBackups',true),'os_source','2')]),id('key_pair_id','SSH 密钥（可选）','keys',true,true)
]
export const purchaseFields:Record<PurchaseKind,PurchaseField[]>={
  vps:compute(false),metal:compute(true),
  disk:[num('size_gb','容量（GB）','50',50,32768),months(true),mode('disk_source','云硬盘来源','新建空白盘','从备份恢复',true),
    when(id('backup_id','来源备份','backups',true),'disk_source','2'),id('server_id','挂载到 VPS（可选）','servers',true,true)],
  ip:[{key:'resource_type',label:'服务器类型',initial:'1',options:opts([['1','VPS'],['2','裸金属']]),number:true},id('server_id','运行中的服务器','servers'),num('quantity','购买数量','1',1,2147483647,true)],
  ipChange:[{...mode('resource_type','服务器类型','VPS','裸金属'),optional:true},id('server_id','服务器 ID','servers'),{key:'address',label:'当前公网 IPv4'}],
  snapshot:[id('disk_id','来源系统盘','systemDisks'),num('retention_days','保留天数','7',7)],
  backup:[id('disk_id','来源云硬盘','disks'),num('retention_days','保留天数','7',7,999)],
  traffic:[id('server_id','目标 VPS','servers'),num('traffic','流量额度','',1,undefined,true),{key:'unit',label:'流量单位',initial:'1',number:true,options:opts([['1','GB'],['2','TB']])}]
}
export function activeFields(kind:PurchaseKind,values:Record<string,unknown>){
  return purchaseFields[kind].filter(f=>!f.when||values[f.when[0]]===f.when[1])
}
export const catalogFor=(kind:PurchaseKind,field:PurchaseField,values:Record<string,string>)=>kind==='ip'&&field.key==='server_id'&&values.resource_type==='2'?'metals':field.catalog
export function fixedSettings(kind:PurchaseKind){
  if(kind==='ipChange')return '更换后原 IP 将失效，现有连接可能中断。请同步更新 DNS、白名单和本地主机地址。'
  if(kind==='disk')return '云硬盘不自动续费。'
  if(isServerPurchase(kind))return '服务器不自动续费。'
  return ''
}
export function isServerPurchase(kind:PurchaseKind){return kind==='vps'||kind==='metal'}
export function validServerPassword(value:unknown):value is string {
  return typeof value==='string'&&/^[!-~]{8,64}$/.test(value)&&[/[a-z]/,/[A-Z]/,/[0-9]/,/[^a-zA-Z0-9]/].filter(re=>re.test(value)).length>=3
}
export function generateServerPassword(){
  const chars='ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789'
  let value=''
  do{value=Array.from(crypto.getRandomValues(new Uint8Array(24)),b=>chars[b%chars.length]).join('')}while(!validServerPassword(value))
  return value
}
export interface PurchaseQuote {ticket:string;kind:PurchaseKind;values:Record<string,string>;subtotal:string;discount:string;total:string}
export interface PurchaseOrderPage {list:PurchaseOrder[];total?:number}
export interface PurchaseOrder {id:string;amount:string;status:string;paymentMethod:string;payment:string;delivery:string;reason:string;resourceIds:string[]}
export const orderStates=['未指定','初始化中','待支付','超时','已取消','支付成功','支付失败','已完成','已退款']
export const paymentMethods=['未指定','账户余额']
export const paymentStates=['未指定','发起支付失败','发起支付成功']
export const deliveryStates=['未指定','交付成功','交付失败','交付中']
export function orderState(labels:string[],value:string){return value===''?'未提供':labels[Number(value)]??('未知状态（'+value+'）')}
export interface VpsLine {id:string;soldOut?:boolean;storefrontTraffic?:boolean;bandwidthStep?:number;min:number;max:number;minTraffic:number;maxTraffic:number;unit:string;disabled:boolean;steps:{traffic:number;bandwidth:number}[]}
interface NetworkSpec {lineConfig:'provided'|'missing'|'invalid';maxIps:number|null;lines:VpsLine[]}
export interface CatalogOption {value:string;soldOut?:boolean;label:string;routeOrder?:number;description?:string;disabled?:boolean
  vps?:NetworkSpec & {regionalLineIds?:string[];regionalBandwidth?:VpsLine[];cpu:string[];memory:string[];minimumDisk:number}
  metal?:NetworkSpec & {baseIps:number|null;configuration:{name:string;value:string}[]}
}
export const compatibleMemory=(cpu:string,memory:string)=>Number(cpu)>0&&Number(memory)>0&&Math.floor(Number(cpu)/Number(memory))<=2&&Math.floor(Number(memory)/Number(cpu))<=2
