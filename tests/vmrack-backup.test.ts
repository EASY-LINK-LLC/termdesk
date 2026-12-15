import {describe,expect,it,vi} from 'vitest'
import {backupCommand,backupRows,parseBackupCommand} from '../src/main/vmrackBackup'
import {backupActions,type BackupCommand} from '../src/shared/vmrackBackup'
import type {VmrackKeys} from '../src/shared/vmrack'

const keys:VmrackKeys={region:'la',accessKey:'TEST',secretKey:'test-only'}
const id='2013000000000000101',diskId='2013000000000000102',serverId='2013000000000000103'
const target={serverId,diskId,createdAt:'1795490087',expires:'2000000000'}
const row={id,created_at:target.createdAt,expired_at:target.expires,status:1,disk_id:diskId,
  disk:{id:diskId,name:'system',status:4,type:1,size:80},instance:{id:serverId,name:'vps'},remark:'nightly',region_name:'LA'}
const signal=()=>new AbortController().signal
const reply=(data:unknown)=>Response.json({code:12156200,data})
const yes=async()=>true
function fixture(){
  const send=vi.fn<typeof fetch>(async input=>{
    const path=new URL(String(input)).pathname
    if(path==='/v1/cloud/backups')return reply({list:[row]})
    if(path==='/v1/cloud/disks/'+diskId)return reply({disk:{id:diskId,disk_type:1,status:4,server_id:serverId}})
    return new Response(null,{status:204})
  })
  const web=vi.fn<typeof fetch>(async input=>{
    const path=new URL(String(input)).pathname
    if(path==='/v1/compute/backup/list')return reply({list:[row]})
    if(path==='/v1/product/price/backup')return reply({backup_price:{price:'450'}})
    return new Response('{"code":12156200,"data":{"id":2013000000000000199,"pay_init_status":2}}')
  })
  const run=(type:BackupCommand['type'],confirm=yes,verify=()=>{})=>
    backupCommand(keys,id,parseBackupCommand(id,{...target,type,days:'30'}).command,confirm,verify,signal(),send,web)
  return {send,web,run}
}
describe('VMRack backups',()=>{
  it('projects nested disk and instance fields, checks ownership and retains exact numeric IDs',async()=>{
    const raw=JSON.stringify({list:[{...row,secret:'hidden'},{...row,id:'2',instance:{id:'99'}}]}).replaceAll('"'+id+'"',id)
    const rows=await backupRows(keys,signal(),async()=>new Response(raw),serverId)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({id,values:{disk_name:'system',size_gb:'80',disk_status:'4',disk_type:'1',server_id:serverId,remark:'nightly'}})
    expect(JSON.stringify(rows)).not.toContain('hidden')
  })
  it('limits restore and deletion to the relevant disk and backup states',()=>{
    const actions=(status:string,disk_status:string,disk_type:string)=>backupActions({id,values:{status,disk_status,disk_type}})
    expect(actions('1','2','1')).toEqual({restore:true,delete:true,disk:true,vps:true})
    expect(actions('1','8','2')).toEqual({restore:false,delete:true,disk:true,vps:false})
    expect(actions('4','4','1')).toEqual({restore:false,delete:true,disk:false,vps:false})
    for(const s of ['2','3','0'])expect(actions(s,'4','1')).toEqual({restore:false,delete:false,disk:false,vps:false})
  })
  it('rejects invalid IPC operations, IDs and renewal lengths',()=>{
    for(const days of ['6','1000','7.1',7])expect(()=>parseBackupCommand(id,{...target,type:'renew',days})).toThrow('7 至 999')
    for(const days of ['7','999'])expect(parseBackupCommand(id,{...target,type:'renew',days}).command).toMatchObject({days})
    expect(()=>parseBackupCommand('../1',{...target,type:'delete'})).toThrow()
    expect(()=>parseBackupCommand(id,{...target,type:'rollback'})).toThrow()
  })
  it.each(['restore','delete','renew'] as const)('cancels %s without writes',async type=>{
    const {run,send,web}=fixture()
    expect(await run(type,async()=>false)).toEqual({submitted:false})
    expect(send.mock.calls).toHaveLength(1)
    expect(web.mock.calls.some(([url])=>String(url).includes('/order/'))).toBe(false)
  })
  it.each(['restore','delete'] as const)('sends only one signed %s to the verified backup',async type=>{
    const {run,send}=fixture()
    expect(await run(type)).toEqual({submitted:true})
    const [url,init]=send.mock.calls.at(-1)!
    expect(String(url)).toBe('https://openapi-la.vmrack.net/v1/cloud/backups/'+id+(type==='restore'?'/restore':''))
    expect(init?.method).toBe(type==='restore'?'POST':'DELETE')
    expect(new Headers(init?.headers).has('Authorization')).toBe(true)
    expect(send.mock.calls.filter(([,init])=>init?.method)).toHaveLength(1)
  })
  it('blocks restore if the volume moved during confirmation',async()=>{
    const {run,send}=fixture()
    await expect(run('restore',async()=>{
      send.mockResolvedValueOnce(reply({list:[row]})).mockResolvedValueOnce(reply({disk:{id:diskId,disk_type:1,status:4,server_id:'9'}}))
      return true
    })).rejects.toThrow('挂载实例')
    expect(send.mock.calls.some(([,init])=>init?.method)).toBe(false)
  })
  it('does not delete a changed backup',async()=>{
    const {run,send}=fixture()
    await expect(run('delete',async()=>{
      send.mockResolvedValueOnce(reply({list:[{...row,status:3}]}))
      return true
    })).rejects.toThrow('状态已变化')
    expect(send.mock.calls).toHaveLength(2)
  })
  it('checks ownership and reprices before paying with the isolated site session',async()=>{
    const {run,web}=fixture()
    expect(await run('renew')).toEqual({submitted:true,orderId:'2013000000000000199',payment:'2'})
    const common={backup_order:{disk_id:diskId,resource_id:id,retention:30},use_eb_amount:0}
    expect(web.mock.calls.map(([url])=>new URL(String(url)).pathname)).toEqual(['/v1/compute/backup/list','/v1/product/price/backup','/v1/product/price/backup','/v1/product/order/backup'])
    for(const [,init] of web.mock.calls){
      expect(init?.credentials).toBe('include')
      expect(new Headers(init?.headers).has('Authorization')).toBe(false)
    }
    expect(JSON.parse(String(web.mock.calls[1][1]?.body))).toEqual({...common,is_renewal:true})
    expect(JSON.parse(String(web.mock.calls[3][1]?.body))).toEqual({...common,price:'450',renewal:1,pay_channel:1})
  })
  it('rejects a different login or changed price without ordering',async()=>{
    const {run,web}=fixture()
    web.mockResolvedValueOnce(reply({list:[]}))
    await expect(run('renew')).rejects.toThrow('登录账号')
    await expect(run('renew',async()=>{web.mockResolvedValueOnce(reply({backup_price:{price:555}}));return true})).rejects.toThrow('报价已变化')
    expect(web.mock.calls.some(([url])=>String(url).includes('/order/'))).toBe(false)
  })
  it('never retries a renewal when the order result is unknown',async()=>{
    const {run,web}=fixture()
    await expect(run('renew',async()=>{
      web.mockResolvedValueOnce(reply({backup_price:{price:'450'}})).mockRejectedValueOnce(Error('private details'))
      return true
    })).rejects.toThrow('避免重复扣款')
    expect(web.mock.calls).toHaveLength(4)
  })
})
