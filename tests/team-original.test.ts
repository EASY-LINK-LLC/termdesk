import {afterEach,beforeEach,expect,it,vi} from 'vitest'
import {createHash} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {mkdtemp,readdir,readFile,rm,stat,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import type {BrowserWindow} from 'electron'
import {prepareSignature,saveOriginal,type PlanResponse} from '../src/main/team/operations'
import {TeamWorkspace} from '../src/main/team/workspace'
import type {withTeamSignature} from '../src/main/team/signer'
import {needsOriginal,operationLabels,type TeamIdentity} from '../src/shared/team'

const choose=vi.hoisted(()=>vi.fn())
const sign=vi.hoisted(()=>vi.fn())
vi.mock('electron',()=>({dialog:{showSaveDialog:choose}}))
vi.mock('../src/main/team/signer',()=>({withTeamSignature:sign}))
vi.mock('../src/main/team/review.html?asset',()=>({default:'review.html'}))

let dir:string,filePath:string
const id='a'.repeat(32),key='b'.repeat(64),operator='c'.repeat(64)
const utc=(add=0)=>new Date(Date.now()+add).toISOString().split('.')[0]+'Z'
function setup(review=false,action='kernel.upgrade'){
  const me:TeamIdentity={org_id:'org',user_id:review?'reviewer':'provider',role:review?'security':'ops',name:'tester',
    device_id:'device',expires_at:utc(300000)}
  const template={schema:1,action,resource_id:'linux',version:'6.2',
    base_revision:action.startsWith('host.')?'00000000-0000-0000-0000-000000000001':'6.1'}
  const digest='sha256:'+createHash('sha256').update(JSON.stringify(template)).digest('hex')
  const clear={
    version:1,purpose:'operation.execute' as const,org_id:me.org_id,user_id:'provider',plan_id:id,action,mode:'full' as const,
    reason:'升级 <kernel>',not_before:utc(),expires_at:utc(240000),batch_size:1,stop_on_failure:true,dual:true,
    targets:[{task_id:'1'.repeat(32),asset_id:'node-a',authorization_id:'2'.repeat(32),asset_revision:3,policy_version:4,batch:0,
      challenge:'5'.repeat(64),resource_id:template.resource_id,version:template.version,digest,base_revision:template.base_revision,
      target:'node-a',impact:'维护窗口内服务中断',preflight:'备份已核实'}]
  }
  // The Go encoder escapes the angle brackets. A re-encoded JSON value is not the original.
  const bytes=Buffer.from(JSON.stringify(clear).replace('<','\\u003c').replace('>','\\u003e'),'utf8')
  const incoming:PlanResponse={...clear,payload:bytes.toString('base64'),operator_key:review?operator:'',reviewer_key:'',reviewer_id:'',
    sign_before:utc(120000),state:review?'awaiting_review':'awaiting_operator',
    targets:clear.targets.map(t=>({...t,state:'challenged',reason_code:''}))}
  const prepared=prepareSignature(incoming,me,id)
  const receipt={...prepared.plan,operator_key:review?operator:key,reviewer_key:review?key:'',reviewer_id:review?me.user_id:'',
    state:review?'queued':'awaiting_review'}
  const control=new AbortController()
  const closed=vi.fn(()=>false)
  const choice={window:{isDestroyed:closed} as unknown as BrowserWindow,signal:control.signal}
  const client={active:{me,server:'https://ops.test',grants:[]},
    checkConnection:vi.fn(async()=>{})}
  return {me,bytes,template,client,closed,control,prepared,receipt,save:()=>saveOriginal(choice,client,me,prepared,receipt,key)}
}
beforeEach(async()=>{
  dir=await mkdtemp(join(tmpdir(),'td-own-original-'))
  filePath=join(dir,'fresh.json')
  choose.mockReset().mockResolvedValue({canceled:false,filePath})
})
afterEach(async()=>{await rm(dir,{recursive:true,force:true})})

it('limits post-operation evidence to the five actions consumed by the independent tool',()=>{
  expect(Object.keys(operationLabels).filter(action=>needsOriginal('operation.execute',action)).sort()).toEqual(
    ['component.update','host.reboot','host.shutdown','kernel.upgrade','os.upgrade'])
  expect(needsOriginal('mode.open','kernel.upgrade')).toBe(false)
  expect(needsOriginal('operation.execute','os.patch')).toBe(false)
})
it.each([true,false])('retains the exact verified bytes without envelope or trailing LF (review=%s)',async review=>{
  const {save,bytes,client,prepared}=setup(review)
  await expect(save()).resolves.toBe('saved')
  expect(choose).toHaveBeenCalledOnce()
  expect(choose.mock.calls[0][1]).toMatchObject({defaultPath:'opsdesk-'+id+'-manifest.json',properties:['dontAddToRecent'],
    title:'保存核验原文',message:'签署原文 SHA-256 '+prepared.digest})
  expect(client.checkConnection).toHaveBeenCalledOnce()
  expect(await readdir(dir)).toEqual(['fresh.json'])
  const original=await readFile(filePath)
  expect(original.equals(bytes)).toBe(true)
  expect(createHash('sha256').update(original).digest('hex')).toBe(prepared.digest)
  expect(original.toString()).not.toMatch(/key_id|signature|payload|\n/)
  if(process.platform!=='win32')expect((await stat(filePath)).mode&0o777).toBe(0o600)
})
it('does not prompt for changed original, actor, action, key or expired identity',async()=>{
  for(const bad of ['payload','digest','actor','action','operator','reviewer','issuer','expiry','plan','same-key','excluded','state']){
    const test=setup(!['actor','operator'].includes(bad),bad==='excluded'?'os.patch':'kernel.upgrade')
    const {receipt,prepared}=test
    if(bad==='payload')prepared.payload='e30='
    if(bad==='digest')prepared.digest='e'.repeat(64)
    if(bad==='actor')receipt.user_id='other'
    if(bad==='action')receipt.action='os.upgrade'
    if(bad==='state')receipt.state='cancelled'
    if(bad==='operator')receipt.operator_key='d'.repeat(64)
    if(bad==='reviewer')receipt.reviewer_id='other'
    if(bad==='issuer')receipt.operator_key='d'.repeat(64)
    if(bad==='expiry')test.me.expires_at=utc(-10000)
    if(bad==='plan')receipt.plan_id='d'.repeat(32)
    if(bad==='same-key')receipt.operator_key=prepared.plan.operator_key=key
    await expect(test.save()).resolves.toBe('failed')
  }
  expect(choose).not.toHaveBeenCalled()
  expect(await readdir(dir)).toEqual([])
})
// Optional sibling checkout. Exercise the independent issuer's input checks
// without producing an attestation or reading a physical card.
if(process.env.OPSDESK_DESKTOP_EVIDENCE==='1')it('passes all five originals through native review and the independent health reader',async()=>{
  for(const action of ['component.update','kernel.upgrade','os.upgrade','host.reboot','host.shutdown']){
    const path=join(dir,action+'.json')
    choose.mockResolvedValueOnce({canceled:false,filePath:path})
    const test=setup(true,action)
    await expect(test.save()).resolves.toBe('saved')
    const templatePath=join(dir,action+'.template')
    await writeFile(templatePath,JSON.stringify(test.template),{flag:'wx',mode:0o600})
    execFileSync('python3',['-I','-B','-c',`
import datetime as dt,hashlib,runpy,sys
from pathlib import Path
reader=runpy.run_path(sys.argv[1])
raw,plan=reader["load"](Path(sys.argv[2]),15360)
content,template=reader["load"](Path(sys.argv[3]))
assert hashlib.sha256(raw).hexdigest()==sys.argv[4]
off=template["action"]=="host.shutdown"
record=dict(org_id="org",asset_id="node-a",task_id="1"*32,policy_version=4,healthy=True,agent_connected=not off,
  observed_at=reader["stamp"](dt.datetime.now(dt.timezone.utc)),source="console",power="off" if off else "on",
  boot_id="00000000-0000-0000-0000-000000000001" if off else "00000000-0000-0000-0000-000000000002")
result=reader["observation"](record,template,"sha256:"+hashlib.sha256(content).hexdigest(),plan)
assert result["purpose"]=="host.health" and result["action"]==template["action"]
    `,resolve('../agent/packaging/opsdesk-evidence.py'),path,templatePath,test.prepared.digest])
  }
  execFileSync('go',['test','-mod=vendor','-tags','opsdesk_lab','-count=1','-run','^TestSavedOriginals$','./cmd/termdesk-team'],
    {cwd:resolve('native/security'),env:{...process.env,OPSDESK_SAVED_ORIGINALS:dir},stdio:'inherit'})
},45000)
it('discards a late save when cancelled, locked, signed out, switched or denied on revalidation',async()=>{
  for(const reason of ['cancel','lock','closed','switched','denied','delayed','extension']){
    const test=setup()
    choose.mockImplementationOnce(async()=>{
      if(reason==='lock')test.control.abort()
      if(reason==='closed')test.closed.mockReturnValue(true)
      if(reason==='switched')test.client.active.me={...test.me,org_id:'other'}
      return {canceled:reason==='cancel',filePath:reason==='extension'?filePath+'.txt':filePath}
    })
    if(reason==='denied')test.client.checkConnection.mockRejectedValueOnce(Error('session changed'))
    if(reason==='delayed')test.client.checkConnection.mockImplementationOnce(async()=>{test.control.abort()})
    await expect(test.save()).resolves.toBe(['cancel','lock','delayed'].includes(reason)?'cancelled':'failed')
    expect(await readdir(dir)).toEqual([])
  }
})
it('does not overwrite an existing file or retain any temporary data',async()=>{
  await writeFile(filePath,'reserved',{flag:'wx'})
  await expect(setup().save()).resolves.toBe('failed')
  expect(await readFile(filePath,'utf8')).toBe('reserved')
  expect(await readdir(dir)).toEqual(['fresh.json'])
})
it.each(['saved','cancelled','existing','unchecked','wrong-key','declined','aborted'])('returns only the scoped status to the workspace (%s)',async outcome=>{
  const {client,prepared,receipt,control}=setup()
  const workspace=new TeamWorkspace({} as BrowserWindow,vi.fn())
  const submitted=vi.fn(async()=>{
    expect(choose).not.toHaveBeenCalled()
    if(outcome==='aborted')control.abort()
    if(outcome==='declined')throw Error('rejected')
    return outcome==='wrong-key'?{...receipt,operator_key:'d'.repeat(64)}:receipt
  })
  Object.assign(workspace,{current:{client:{...client,origin:'https://ops.test',preparePlan:async()=>prepared,submitPlan:submitted}}})
  sign.mockImplementationOnce(async(...args:Parameters<typeof withTeamSignature>)=>{
    const finish=args[6]
    const choice=outcome==='unchecked'?undefined:{window:{isDestroyed:()=>false} as BrowserWindow,signal:control.signal}
    return finish({key_id:key,payload:prepared.payload,signature:'test-only'},choice)
  })
  if(outcome==='existing')await writeFile(filePath,'reserved',{flag:'wx'})
  if(outcome==='cancelled')choose.mockResolvedValueOnce({canceled:true})
  const pending=workspace.signPlan(id)
  if(outcome==='wrong-key'||outcome==='declined'){
    await expect(pending).rejects.toThrow(/钥匙|rejected/)
    expect(choose).not.toHaveBeenCalled()
  }else{
    const result=await pending
    const status=outcome==='existing'?'failed':outcome==='aborted'?'cancelled':outcome
    expect(result).toEqual(outcome==='unchecked'?receipt:{...receipt,local_copy:status})
    expect(JSON.stringify(result)).not.toMatch(/local_path|filePath|signature|test-only|payload|challenge"|fresh.json/)
    expect(choose).toHaveBeenCalledTimes(['aborted','unchecked'].includes(outcome)?0:1)
  }
  expect(submitted).toHaveBeenCalledOnce()
  expect(await readdir(dir)).toEqual(['existing','saved'].includes(outcome)?['fresh.json']:[])
})
