// Optional extension to the disposable Server + desktop integration. Generate
// a real Server challenge through the Agent mTLS API, review the exact bytes
// in the native validator, then cancel in the application. No key is accessed.
import assert from 'node:assert/strict'
import {armTeamKey} from './team-login-modules.mjs'
import {execFileSync} from 'node:child_process'
import {createHash,randomBytes,randomUUID} from 'node:crypto'
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'

const sha=value=>createHash('sha256').update(value).digest('hex')
const root=resolve(import.meta.dirname,'../..')

async function challenge(lab,admin,review,operator,asset,utc){
  const {address,port,host_key}=lab.gateway.target
  const {asset_id}=asset
  const gateway_id='qa-gateway'
  const {enrollment_id}=await admin('/assets/'+asset_id+'/enrollments',{fingerprint:lab.agent.fingerprint})
  await lab.agent.post('/enroll',{asset_id,enrollment_id})
  await admin('/grants',{user_id:'deploy',asset_ids:[asset_id],expires_at:utc(3600)})
  const observation={asset_id,boot_id:randomUUID(),observed_at:utc(),sequence:1}
  await lab.agent.post('/heartbeats',{...observation,version:'test',mode:'management',helper:true,actions:['service.restart'],sites:[]})
  await lab.agent.post('/inventory',{...observation,policy_version:1,items:[],unavailable:[],truncated:[],offers:[
    {action:'service.restart',resource_id:'desktop',version:'v2',base_revision:'v1',digest:'sha256:'+sha('isolated-test-template'),
      minimum_mode:'operations',critical:true,dual:true,target:'test.service',impact:'仅测试',preflight:'隔离验证'}
  ]})
  const plan=await operator('/operations/plans',{action:'mode.open',mode:'management',reason:'桌面联调',expires_at:utc(900),batch_size:1,targets:[{asset_id}]})
  assert.equal(plan.state,'challenging')
  const lease=await lab.agent.post('/operations/claim',{asset_id})
  assert.equal(lease.kind,'challenge')
  assert.equal(lease.task_id,plan.targets[0].task_id)
  await lab.agent.post('/operations/'+lease.task_id+'/events',{asset_id,lease_id:lease.lease_id,state:'challenged',reason_code:'',
    rollback:'not_needed',active_revision:'',details:{},challenge:randomBytes(32).toString('hex'),expires_at:utc(540)})
  const current=await operator('/operations/plans/'+plan.plan_id)
  assert.equal(current.state,'awaiting_operator')
  assert(current.payload)
  return current
}

function reviewServerPayload(plan){
  const dir=mkdtempSync(join(tmpdir(),'termdesk-plan-'))
  try{
    const file=join(dir,'server.json')
    writeFileSync(file,JSON.stringify(plan),{flag:'wx',mode:0o600})
    const env={...process.env,OPSDESK_TERM_PLAN:file}
    execFileSync('go',['test','-tags','opsdesk_lab','-mod=vendor','-count=1','-run','^TestDesktopServerManifest$','./cmd/termdesk-team'],
      {cwd:resolve(root,'native/security'),env,stdio:'inherit'})
    execFileSync(process.execPath,['node_modules/vitest/vitest.mjs','run','tests/integration/team-interop.test.ts'],
      {cwd:root,env,stdio:'inherit'})
  }finally{rmSync(dir,{recursive:true,force:true})}
}

export async function testPlan({lab,admin,review,operator,audit,asset,utc,page,app,authenticator}){
  const current=await challenge(lab,admin,review,operator,asset,utc)
  reviewServerPayload(current)
  const path='/operations/plans/'+current.plan_id
  // The lab audit account is a security administrator and reviews the same signed bytes.
  assert.equal((await audit(path)).payload,current.payload)
  assert(!('payload' in await admin(path,undefined,[403])))
  const button=name=>page.getByRole('button',{name,exact:true})
  await button('团队工作区').click()
  await button('添加工作区').click()
  await page.getByLabel('OpsDesk Server',{exact:true}).fill(lab.address)
  await button('继续登录').click()
  // Continue the disposable authenticator after its first Web login.
  await app.evaluate(armTeamKey,{...lab.keys.deploy.credential,signCount:1})
  await button('使用 YubiKey 登录').click({timeout:12000})
  await button('高级授权中心').click()
  await button('目标和签署钥匙').click()
  const detail=page.locator('.plan-details')
  await detail.getByText('计划 '+current.plan_id,{exact:false}).waitFor()
  assert((await detail.textContent()).includes(asset.asset_id))
  assert((await detail.textContent()).includes(current.targets[0].task_id))
  await button('核对并开启模式').waitFor()
  assert.equal(await button('复核同一清单').count(),0)
  const plans=await page.evaluate(()=>window.termdesk.team.plans())
  assert.equal(plans.length,1)
  assert.equal(plans[0].plan_id,current.plan_id)
  assert(!('payload' in plans[0])&&!('challenge' in plans[0].targets[0]))
  await button('关闭模式').click()
  await button('确认关闭模式').click()
  await page.getByText('已取消',{exact:true}).waitFor()
  assert.equal((await operator(path)).state,'cancelled')
  assert.equal(await lab.agent.post('/operations/claim',{asset_id:asset.asset_id},[204]),null)
  await button('退出团队').click()
  await button('继续登录').waitFor()
  console.log('PASS Server + Agent mTLS challenge, native and TS manifest verification, desktop mode cancellation and no execution lease')
}
