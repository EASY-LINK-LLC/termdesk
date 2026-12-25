import {createHash} from 'node:crypto'
import {maySignPlan,needsOriginal,type PlanTarget,type TeamIdentity,type TeamPlan,type SignedPlan} from '../../shared/team'
import type {TeamClient} from './api'
import type {OriginalChoice} from './signer'
import {saveNewFile} from './files'
import {validID} from './gateway'

export type PlanResponse=TeamPlan & {org_id:string;payload?:string;stop_on_failure:boolean}
const idPattern=/^[a-f0-9]{32}$/
const keyPattern=/^[a-f0-9]{64}$/
function utc(value:string){
  return typeof value==='string'&&Number.isFinite(Date.parse(value))&&new Date(value).toISOString().replace('.000Z','Z')===value&&value.length===20
}
const states=['scheduled','challenging','awaiting_operator','awaiting_review','queued','running','paused','succeeded','failed','cancelled','expired','unknown','closing','closed']
const validText=(s:unknown,max=512)=>typeof s==='string'&&s.length<=max&&!/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(s)
export function planPath(id:string){
  if(!validID(id)||!idPattern.test(id))throw Error('计划编号无效')
  return '/operations/plans/'+id
}

// Drop the raw signatures, challenges, proof data and arbitrary server fields
// before crossing into the renderer.
export function summary(p:PlanResponse,me:TeamIdentity):TeamPlan{
  if(!p||p.org_id!==me.org_id||!validID(p.user_id)||!(['system','admin'].includes(me.role)||me.role==='member'&&(p.user_id===me.user_id||me.can_sign&&p.assigned_signer===me.user_id))||
    !['mode.open','operation.execute'].includes(p.purpose)||!['operations','management','full'].includes(p.mode)||
    !validID(p.action)||(p.action==='mode.open')!==(p.purpose==='mode.open')||
    !validText(p.reason,256)||!p.reason||!states.includes(p.state)||!utc(p.not_before)||!utc(p.expires_at)||
    (p.sign_before!==''&&!utc(p.sign_before))||
    !(Date.parse(p.expires_at)>Date.parse(p.not_before))||typeof p.dual!=='boolean'||p.stop_on_failure!==true||
    !Array.isArray(p.targets)||!p.targets.length||p.targets.length>8||!Number.isInteger(p.batch_size)||p.batch_size<1||p.batch_size>p.targets.length||
    [p.operator_key,p.reviewer_key].some(k=>k!==''&&!(typeof k==='string'&&keyPattern.test(k)))||
    (p.reviewer_id!==''&&!validID(p.reviewer_id)))throw Error('运维计划、登录身份或状态无效')
  planPath(p.plan_id)
  const targets:PlanTarget[]=p.targets.map(t=>{
    const {asset_id,task_id,authorization_id,batch,target,impact,state,reason_code,
      asset_revision,policy_version,resource_id,version,base_revision,digest,preflight}=t
    if(!validID(asset_id)||!validID(task_id)||!idPattern.test(task_id)||!Number.isInteger(batch)||batch<0||batch>7||
      !validID(authorization_id)||!idPattern.test(authorization_id)||!target||!validText(target,256)||!validText(impact)||
      !validText(state,64)||!validText(reason_code,128)||!Number.isSafeInteger(asset_revision)||asset_revision<1||
      !Number.isSafeInteger(policy_version)||policy_version<1||!validText(resource_id,128)||!validText(version,128)||
      !validText(base_revision,128)||!validText(digest,71)||!validText(preflight))
      throw Error('运维目标信息无效')
    return {asset_id,task_id,authorization_id,batch,target,impact,state,reason_code,
      asset_revision,policy_version,resource_id,version,base_revision,digest,preflight}
  })
  const {plan_id,user_id,purpose,mode,action,reason,not_before,expires_at,batch_size,dual,
    assigned_signer,operator_key,reviewer_key,reviewer_id,sign_before,state}=p
  return {plan_id,user_id,purpose,mode,action,reason,not_before,expires_at,batch_size,dual,
    assigned_signer,operator_key,reviewer_key,reviewer_id,sign_before,state,targets}
}

export function prepareSignature(p:PlanResponse,me:TeamIdentity,expected:string){
  const plan=summary(p,me)
  if(plan.plan_id!==expected||!(Date.parse(plan.expires_at)>Date.now()&&Date.parse(plan.sign_before)>Date.now()))throw Error('签署挑战已到期，请刷新后重新申请')
  if(!maySignPlan(plan,me,Date.now()))
    throw Error('当前角色或计划状态不允许签署，不能自行复核')
  if(typeof p.payload!=='string'||!p.payload||p.payload.length>20480)throw Error('未收到完整的计划原文')
  const bytes=Buffer.from(p.payload,'base64')
  if(bytes.toString('base64')!==p.payload)throw Error('运维计划原文编码无效')
  try{
    // Compare preview to the original. Native code separately rejects duplicate
    // fields, non-canonical types and missing values before touching the key.
    const fields=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes))
    for(const k of ['plan_id','user_id','purpose','org_id','mode','action','reason','not_before','expires_at','batch_size','stop_on_failure','dual'] as const){
      if(fields[k]!==p[k])throw Error()
    }
    if(!Array.isArray(fields.targets)||fields.targets.length!==plan.targets.length)throw Error()
    for(const [i,t] of plan.targets.entries()){
      for(const key of ['asset_id','task_id','authorization_id','batch','target','impact','asset_revision','policy_version',
        'resource_id','version','base_revision','digest','preflight'] as const){
        if(fields.targets[i][key]!==t[key])throw Error()
      }
    }
  }catch{throw Error('签署原文与运维计划不一致，请重新核对')}
  return {plan,payload:p.payload,digest:createHash('sha256').update(bytes).digest('hex')}
}

// The exact reviewed bytes stay in the main process. A failed local save
// cannot turn a successful submission into a request to sign again.
export async function saveOriginal(choice:OriginalChoice,client:Pick<TeamClient,'active'|'checkConnection'>,me:TeamIdentity,
  prepared:ReturnType<typeof prepareSignature>,receipt:TeamPlan,key:string):Promise<NonNullable<SignedPlan['local_copy']>>{
  const {window,signal}=choice
  const {plan,payload,digest}=prepared
  const current=()=>{
    signal.throwIfAborted()
    if(window.isDestroyed()||client.active.me!==me||!(Date.parse(me.expires_at)>Date.now()))throw Error()
  }
  const bytes=Buffer.from(payload,'base64')
  try{
    current()
    if(!needsOriginal(plan.purpose,plan.action)||!idPattern.test(plan.plan_id)||!keyPattern.test(key)||
      receipt.plan_id!==plan.plan_id||receipt.user_id!==plan.user_id||receipt.action!==plan.action||receipt.purpose!==plan.purpose||
      receipt.dual!==plan.dual||receipt.state!==(me.user_id===plan.user_id&&plan.dual?'awaiting_review':'queued')||
      !(me.user_id===plan.user_id&&receipt.operator_key===key&&!receipt.reviewer_id&&!receipt.reviewer_key||
        plan.assigned_signer===me.user_id&&plan.dual&&me.user_id!==plan.user_id&&receipt.reviewer_id===me.user_id&&receipt.reviewer_key===key&&
        plan.operator_key!==key&&keyPattern.test(plan.operator_key)&&receipt.operator_key===plan.operator_key)||
      !payload||bytes.toString('base64')!==payload||createHash('sha256').update(bytes).digest('hex')!==digest)return 'failed'
    const {dialog}=await import('electron')
    current()
    const target=await dialog.showSaveDialog(window,{
      title:'保存核验原文',buttonLabel:'保存核验原文',message:'签署原文 SHA-256 '+digest,
      defaultPath:'opsdesk-'+plan.plan_id+'-manifest.json',properties:['dontAddToRecent'],filters:[{name:'JSON',extensions:['json']}]
    })
    current()
    if(target.canceled)return 'cancelled'
    if(!target.filePath?.endsWith('.json'))return 'failed'
    await client.checkConnection()
    current()
    await saveNewFile(target.filePath,signal,out=>out.writeFile(bytes))
    return 'saved'
  }catch{return signal.aborted?'cancelled':'failed'}
  finally{bytes.fill(0)}
}
