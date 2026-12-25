import {beforeEach,describe,expect,it,vi} from 'vitest'
import {createHash} from 'node:crypto'
import {TeamClient} from '../src/main/team/api'
import {prepareSignature,summary,type PlanResponse} from '../src/main/team/operations'
import {ModeWatch} from '../src/main/team/mode'
import type {TeamIdentity} from '../src/shared/team'

const observer=vi.hoisted(()=>({lose:()=>{},release:vi.fn(),start:vi.fn()}))
vi.mock('../src/main/team/signer',()=>({
  watchTeamKey:async(_key:string,_signal:AbortSignal,lost:()=>void)=>{
    observer.start()
    observer.lose=lost
    return observer.release
  }
}))

const server='https://team.invalid/'+'1'.repeat(32)
const operator:TeamIdentity={org_id:'org',role:'member',can_sign:true,user_id:'op',name:'op',device_id:'device1',expires_at:new Date(Date.now()+300000).toISOString()}
const reviewer={...operator,role:'member',user_id:'sec'}
const id='a'.repeat(32),task='b'.repeat(32),key='d'.repeat(64)
const instant=(add=0)=>new Date(Date.now()+add).toISOString().split('.')[0]+'Z'
function fixture():PlanResponse{
  const raw={
    version:1 as const,purpose:'mode.open' as const,org_id:operator.org_id,user_id:operator.user_id,plan_id:id,action:'mode.open',mode:'management' as const,
    reason:'test window',not_before:instant(),expires_at:instant(240000),batch_size:1,stop_on_failure:true,dual:true,
    targets:[{task_id:task,asset_id:'web',authorization_id:task,asset_revision:1,policy_version:1,batch:0,challenge:'5'.repeat(64),
      resource_id:'',version:'',digest:'',base_revision:'',target:'web.lab.invalid',impact:'',preflight:''}]
  }
  return {...raw,payload:Buffer.from(JSON.stringify(raw)).toString('base64'),state:'awaiting_operator',sign_before:instant(120000),
    targets:[{...raw.targets[0],state:'challenged',reason_code:''}],assigned_signer:'sec',operator_key:'',reviewer_key:'',reviewer_id:''}
}
async function session(ack:Partial<PlanResponse>={state:'closing'}){
  const send=vi.fn(async(url:string,init:RequestInit)=>{
    if(url.endsWith('/me'))return Response.json(operator)
    if(url.endsWith('/assets'))return Response.json({items:[]})
    if(url.endsWith('/close')&&init.method==='POST'){
      return Response.json({...fixture(),plan_id:url.split('/').at(-2),...ack})
    }
    throw Error()
  })
  const client=new TeamClient(server,send,()=>{})
  await client.load()
  return {client,send}
}
beforeEach(()=>{observer.start.mockClear();observer.release.mockClear()})

describe('trusted operation manifest',()=>{
  it('sends no raw payload, challenge, credential or details through the list API',()=>{
    const p=fixture()
    p.targets[0]=Object.assign(p.targets[0],{details:{secret:'should not cross'}})
    const view=summary(p,operator)
    expect(view.targets[0].target).toBe('web.lab.invalid')
    expect(JSON.stringify(view)).not.toMatch(/payload|challenge"|secret|details/)
  })
  it('requires identical organized targets and operation preview before native confirmation',()=>{
    const plan=fixture()
    const review=prepareSignature(plan,operator,id)
    expect(review.digest).toBe(createHash('sha256').update(Buffer.from(plan.payload!,'base64')).digest('hex'))
    for(const change of [{org_id:'other'},{user_id:'other'},{reason:'different'},{action:'os.patch'},{plan_id:task},
      {sign_before:instant(-1000)},{state:'running'},{mode:'full'},{batch_size:2},{payload:'e30='},
      {targets:[{...plan.targets[0],target:'unrelated'}]},{targets:[{...plan.targets[0],task_id:id}]},
      {targets:[{...plan.targets[0],policy_version:2}]},{targets:[{...plan.targets[0],asset_revision:2}]},
      {targets:[{...plan.targets[0],state:'pending'}]},{sign_before:instant(250000)},{reviewer_id:'already'}]){
      expect(()=>prepareSignature({...plan,...change} as PlanResponse,operator,id)).toThrow()
    }
  })
  it('separates the operator and the second signer on the same bytes',()=>{
    const p=fixture()
    expect(()=>prepareSignature(p,reviewer,id)).toThrow()
    p.state='awaiting_review'
    p.operator_key=key
    expect(prepareSignature(p,reviewer,id).payload).toBe(p.payload)
    expect(()=>prepareSignature(p,operator,id)).toThrow()
    expect(()=>prepareSignature(p,{...reviewer,user_id:operator.user_id},id)).toThrow()
    expect(()=>prepareSignature({...p,dual:false},reviewer,id)).toThrow()
    expect(()=>prepareSignature({...p,reviewer_key:key},reviewer,id)).toThrow()
  })
})
describe('mode lifetime',()=>{
  it('keeps one reader for all signed modes, cancels pending approval and requests every close on removal',async()=>{
    const {client,send}=await session()
    const emit=vi.fn(),abort=vi.fn(),watch=new ModeWatch(emit,abort)
    const plan=fixture()
    await watch.protect(client,plan,key)
    await watch.protect(client,{...plan,plan_id:task},key)
    await expect(watch.protect(client,plan,key)).rejects.toThrow()
    await expect(watch.protect(client,{...plan,plan_id:'f'.repeat(32)},'c'.repeat(64))).rejects.toThrow()
    expect(observer.start).toHaveBeenCalledOnce()
    watch.reconcile([{...plan,state:'succeeded'}])
    expect(watch.active).toBe(true)
    watch.reconcile([{...plan,state:'unknown'},{...plan,plan_id:task,state:'closing'}])
    expect(watch.active).toBe(true)
    observer.lose()
    observer.lose()
    await vi.waitFor(()=>expect(emit).toHaveBeenCalledTimes(2))
    for(const expected of [id,task]){
      expect(emit).toHaveBeenCalledWith({type:'key-removed',id:expected,confirmed:true})
      expect(send).toHaveBeenCalledWith(server+'/api/v1/operations/plans/'+expected+'/close',
        expect.objectContaining({method:'POST',body:'{}',headers:expect.not.objectContaining({'X-Organization-ID':expect.anything()})}))
    }
    expect(observer.release).toHaveBeenCalledOnce()
    expect(abort).toHaveBeenCalledOnce()
    expect(watch.active).toBe(false)
    client.stop()
  })
  it('treats a wrong receipt as unconfirmed and still attempts cleanup after the local login stops',async()=>{
    for(const ack of [{state:'running'},{state:'closed',org_id:'another'},{state:'closed',plan_id:task},{state:'closed',purpose:'operation.execute' as const},{state:'cancelled'}]){
      const {client,send}=await session(ack)
      const watch=new ModeWatch(()=>{},()=>{})
      await watch.protect(client,fixture(),key)
      client.stop()
      expect(await watch.closeAll()).toBe(ack.state==='cancelled')
      expect(send.mock.calls.at(-1)?.[0]).toMatch(/\/close$/)
    }
  })
  it('stops observing expired or closed modes and ignores late removal notifications',async()=>{
    const {client,send}=await session()
    const emit=vi.fn(),abort=vi.fn(),watch=new ModeWatch(emit,abort)
    const plan=fixture()
    await watch.protect(client,plan,key)
    watch.reconcile([{...plan,state:'closed'}])
    observer.lose()
    expect(watch.active).toBe(false)
    expect(abort).not.toHaveBeenCalled()
    expect(emit).not.toHaveBeenCalled()
    expect(send.mock.calls.some(([url])=>url.endsWith('/close'))).toBe(false)
    await expect(watch.protect(client,{...plan,expires_at:instant(-1000)},key)).rejects.toThrow()
    client.stop()
  })
})
