import {describe,expect,it,vi} from 'vitest'
import {listResources,snapshotCommand} from '../src/main/vmrackResources'
import {preparePurchase} from '../src/main/vmrackPurchase'
import type {VmrackKeys} from '../src/shared/vmrack'

const keys:VmrackKeys={region:'la',accessKey:'FIXTURE',secretKey:'fixture-key'}
const signal=()=>new AbortController().signal
const id='2013000000000000008',diskId='2013000000000000002',serverId='2013000000000000003'
const snapshot={id,disk_id:diskId,status:1,created_at:1700000000,name:'before-upgrade',size_gb:80,expire_at:4102444800}
const disk={id:diskId,disk_type:1,server_id:serverId,status:4}
const rollback={type:'rollback',diskId,serverId}
const remove={type:'delete',diskId}
const ok=async()=>true
const list=(row:object=snapshot)=>Response.json({list:[row],total:1})
const verify=()=>{}
describe('VMRack system disk snapshots',()=>{
  it('keeps the original disk and retention term for pricing and purchase',()=>{
    const input={disk_id:diskId,retention_days:'7'}
    expect(preparePurchase('snapshot',input)).toMatchObject({quote:input,buy:input})
    expect(()=>preparePurchase('snapshot',{...input,retention_days:'6'})).toThrow()
  })
  it('requests only the chosen disk across pages and filters unrelated or private fields',async()=>{
    const send=vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({list:[{...snapshot,token:'hidden'}],total:'2'}))
      .mockResolvedValueOnce(Response.json({list:[{...snapshot,id:'99',disk_id:'9'}],total:'2'}))
    const rows=await listResources(keys,'snapshot',diskId,signal(),send)
    expect(rows.map(row=>row.id)).toEqual([id])
    expect(rows[0].values).toMatchObject({disk_id:diskId,created_at:'1700000000',expire_at:'4102444800'})
    expect(JSON.stringify(rows)).not.toContain('hidden')
    expect(send.mock.calls.map(([url])=>new URL(String(url)).search)).toEqual([0,1].map(i=>'?disk_id='+diskId+'&limit=100&offset='+i+'&order=asc&sort=created_at'))
  })
  it('checks the original system disk after approval and uses distinct rollback and deletion requests',async()=>{
    const send=vi.fn<typeof fetch>().mockResolvedValueOnce(list()).mockResolvedValueOnce(Response.json({disk}))
      .mockResolvedValueOnce(Response.json({snapshot})).mockResolvedValueOnce(list()).mockResolvedValueOnce(new Response(null,{status:204}))
    const confirm=vi.fn(ok)
    expect(await snapshotCommand(keys,id,rollback,confirm,verify,signal,send)).toBe(true)
    expect(confirm).toHaveBeenCalledWith({id,diskId,serverId,name:snapshot.name,time:expect.stringContaining('2023')})
    expect(await snapshotCommand(keys,id,remove,confirm,verify,signal,send)).toBe(true)
    expect(confirm).toHaveBeenLastCalledWith({id,diskId,serverId:undefined,name:snapshot.name,time:expect.stringContaining('2023')})
    expect(send.mock.calls.filter(([,init])=>init?.method).map(([url,init])=>[new URL(String(url)).pathname,init?.method,init?.body]))
      .toEqual([['/v1/cloud/snapshots/'+id+'/rollback','POST','{}'],['/v1/cloud/snapshots/'+id,'DELETE',undefined]])
  })
  it('never sends a mutation on cancellation, lock, stale data, different instance, data disk or invalid request',async()=>{
    const send=vi.fn<typeof fetch>()
    for(const cmd of [{...rollback,diskId:'../x'},{type:'other',diskId},{type:'rollback',diskId}])
      await expect(snapshotCommand(keys,id,cmd,ok,verify,signal,send)).rejects.toThrow()
    expect(send).not.toHaveBeenCalled()
    for(const cmd of [remove,rollback]){
      send.mockResolvedValueOnce(list())
      expect(await snapshotCommand(keys,id,cmd,async()=>false,verify,signal,send)).toBe(false)
      send.mockResolvedValueOnce(list())
      await expect(snapshotCommand(keys,id,cmd,ok,vi.fn().mockImplementationOnce(verify).mockImplementation(()=>{throw Error('locked')}),signal,send)).rejects.toThrow('locked')
    }
    for(const change of [{disk_id:'999'},{status:2},{status:3},{id:'999'}]){
      send.mockResolvedValueOnce(list({...snapshot,...change}))
      await expect(snapshotCommand(keys,id,rollback,ok,verify,signal,send)).rejects.toThrow('状态')
    }
    for(const change of [{server_id:'999'},{disk_type:2},{status:7},{id:'999'}]){
      send.mockResolvedValueOnce(list()).mockResolvedValueOnce(Response.json({disk:{...disk,...change}}))
      await expect(snapshotCommand(keys,id,rollback,ok,verify,signal,send)).rejects.toThrow('系统盘')
    }
    send.mockResolvedValueOnce(list({...snapshot,expire_at:1})).mockResolvedValueOnce(Response.json({disk}))
    await expect(snapshotCommand(keys,id,rollback,ok,verify,signal,send)).rejects.toThrow('过期')
    expect(send.mock.calls.every(([,init])=>!init?.method||init.method==='GET')).toBe(true)
  })
})
