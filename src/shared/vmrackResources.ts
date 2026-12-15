import {firewallProtocols} from './vmrackFirewall'

// Only these resource types and fields can cross the desktop bridge.
export const resourceTypes={
  metal:{title:'裸金属',path:'bare-metals',columns:{name:'名称',public_ips:'公网 IP',os:'操作系统',status:'状态'},extra:{region_name:'地域',bandwidth:'带宽（Mbps）',expire_at:'到期时间'}},
  disk:{title:'云硬盘',path:'disks',columns:{name:'名称',size_gb:'容量（GB）',disk_type:'磁盘类型',server_id:'挂载实例',auto_renew:'自动续费',status:'状态',expire_at:'到期时间'},extra:{region_id:'区域 ID'}},
  snapshot:{title:'快照',path:'snapshots',columns:{name:'名称',disk_id:'来源硬盘 ID',size_gb:'容量（GB）',status:'状态'},extra:{expire_at:'到期时间'}},
  backup:{title:'备份',path:'backups',columns:{remark:'备注',disk_name:'来源硬盘',instance_name:'来源实例',status:'状态'},extra:{disk_id:'来源硬盘 ID',expired_at:'到期时间'}},
  firewall:{title:'防火墙',path:'security-groups',columns:{name:'安全组名称',description:'说明',created_at:'创建时间'},extra:{}},
  ssh:{title:'SSH 密钥',path:'key-pairs',columns:{name:'名称',fingerprint:'公钥指纹',created_at:'创建时间'},extra:{public_key:'SSH 公钥'}},
} as const
export type ResourceKind=keyof typeof resourceTypes
export type ResourceSection=ResourceKind|'vps'|'domain'|'dns'|'ssl'|'purchase'|'topup'
export interface ResourceRow {id:string;values:Record<string,string>}
export type SnapshotCommand={type:'rollback';diskId:string;serverId:string}|{type:'delete';diskId:string}
export type DiskCommand={type:'attach'|'detach';serverId:string}|{type:'autoRenew';enabled:boolean}
export function diskAttachment(values:ResourceRow['values']){
  if(values.disk_type!=='2')return
  if(values.status==='2'&&(!values.server_id||values.server_id==='0'))return 'attach'
  if(values.status==='4'&&/^[1-9]\d{0,19}$/.test(values.server_id))return 'detach'
}
export interface ResourceCreate { name:string;description?:string;publicKey?:string }
export interface ResourceEdit {value:string;description?:string}
export const relatedColumns={
  firewall:{direction:'方向',protocol:'协议',port_range:'端口',cidr:'地址范围',action:'动作',description:'说明'},
  ssh:{resource_name:'服务器名称',resource_id:'服务器 ID',resource_type:'类型'}
}
export function displayResourceField(kind:ResourceKind,key:string,value:string|undefined){
  if(value==null||value==='')return '—'
  if(['created_at','expired_at','expire_at'].includes(key)){
    const d=new Date(Number(value)*1000)
    return Number.isFinite(d.getTime())&&Number(value)>0?d.toLocaleString('zh-CN',{hour12:false}):'—'
  }
  if(key==='auto_renew')return value==='true'?'已开启':value==='false'?'已关闭':'—'
  if(key==='server_id'&&value==='0')return '未挂载'
  const statuses:Partial<Record<ResourceKind,string[]>>={
    metal:['未指定','运行中','创建中','重启中','关机中','已关机','开机中','待回收'],
    disk:['未指定','创建中','待挂载','挂载中','使用中','快照中','卸载中','回滚中','待回收','','备份中','恢复中'],
    snapshot:['未指定','可用','创建中','回滚中'],backup:['未指定','可用','创建中','恢复中','已过期']
  }
  const enums:Record<string,string[]|undefined>={status:statuses[kind],disk_type:['未指定','系统盘','数据盘'],direction:['未指定','入站','出站'],protocol:firewallProtocols,action:['未指定','允许'],resource_type:['未指定','VPS 云服务器']}
  return enums[key]?.[Number(value)]||value
}
