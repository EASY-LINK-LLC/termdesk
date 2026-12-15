import type {ResourceRow} from './vmrackResources'

export type BackupCommand={diskId:string;createdAt:string;serverId:string;expires:string}&(
  {type:'restore'|'delete'}|{type:'renew';days:string})
export type BackupResult={submitted:false}|{submitted:true;orderId?:string;payment?:string}
export const validDays=(days:string)=>/^[1-9]\d{0,2}$/.test(days)&&Number(days)>=7
export function backupActions({values:v}:ResourceRow){
  const available=v.status==='1'
  return {
    restore:available&&['2','4'].includes(v.disk_status),
    disk:available,vps:available&&v.disk_type==='1',
    delete:available||v.status==='4'
  }
}
