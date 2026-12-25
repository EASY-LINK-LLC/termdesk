import {app,BrowserWindow} from 'electron'
import {join,dirname} from 'node:path'
import {createHash} from 'node:crypto'
import {spawn} from 'node:child_process'
import {lstatSync,readFileSync} from 'node:fs'
import {createInterface} from 'node:readline'
import {needsOriginal,operationLabels,teamCommands,type TeamEnvelope,type TeamIdentity} from '../../shared/team'
import {consentScript} from './review'
import page from './review.html?asset'
import hashes from './signer-resources.json'

const names:Record<string,string>={
  version:'协议版本',purpose:'签署用途',org_id:'协议范围',user_id:'目标用户',expires_at:'到期时间 UTC',
  name:'成员姓名',role:'角色',nonce:'请求唯一标识',grant_id:'授权编号',asset_id:'资产编号',
  asset_revision:'资产版本',action:'允许操作',account_id:'账号编号',site_id:'站点编号',
  address:'目标地址',port:'目标端口',host_key:'主机指纹',gateway_id:'指定网关',
  username:'登录账号',credential_ref:'凭据引用',approval_id:'审批编号',request_purpose:'申请用途',revision:'版本',command_id:'固定命令',
  instance_id:'实例编号',require_piv:'登录策略',previous_role:'原角色',device_id:'设备或登录钥匙指纹',replacement_id:'新钥匙指纹',
  certificate_hash:'证书摘要',previous_digest:'前一版本摘要',target_type:'策略对象',target_id:'策略范围',
  denied_users:'停用用户',denied_devices:'吊销设备',denied_keys:'吊销签名密钥',denied_actions:'禁用操作',valid_until:'策略失效时间 UTC',
  scope:'应急范围',scope_id:'应急对象',safety_version:'熔断版本',evidence_digest:'独立证据摘要',identity_digest:'身份清单摘要',
  target_count:'目标数量',targets:'完整资产清单',target_index:'目标序号',plan_digest:'签署原文 SHA-256',plan_id:'计划编号',
  mode:'主机模式',reason:'操作原因',not_before:'最早启动时间 UTC',batch_size:'每批数量',stop_on_failure:'失败即停止',dual:'双人双钥匙',
  policy_version:'本机策略版本',task_id:'任务编号',challenge:'一次性主机挑战',authorization_id:'模式授权编号',batch:'批次（0 为首台）',
  resource_id:'资源编号',target_version:'目标版本',digest:'预置制品或模板摘要',base_revision:'原版本',target:'实际目标',impact:'影响',preflight:'执行前检查',
  restriction_digest:'本机限制策略摘要',previous_state:'原任务状态',previous_rollback:'原回滚状态',effective_revision:'已恢复的实际版本',
  evidence_id:'恢复证据编号',verified_at:'现场验证时间 UTC',recovery_digest:'本次恢复原文 SHA-256',safety_blocked:'熔断状态与签收范围'
}
const purposes:Record<string,string>={'access.approve':'批准站点发布申请',
  'identity.recover':'重新登记登录身份','identity.replace':'换绑登录钥匙','identity.backup':'添加备用登录钥匙','identity.lost':'挂失登录钥匙','identity.revoke':'吊销管理设备证书','security.policy':'发布安全策略',
  'mode.open':'开启或续期主机模式','operation.execute':'签署运维任务'
}

type Review =
  | {flow:'operation';planId:string;digest:string;action:string;excludeKey?:string}
  | {flow:'identity';instance:string}
const nativeEnv=()=>process.platform==='win32'?{SystemRoot:process.env.SystemRoot}:{}
function fieldValue(key:string,value:string){
  const labels:Record<string,Record<string,string>>={action:operationLabels,command_id:teamCommands,mode:{operations:'运维',management:'管理',full:'完整管理'},
    scope:{asset:'主机',region:'区域',global:'全局'},dual:{true:'需要',false:'无需'},stop_on_failure:{true:'是'},
    require_piv:{true:'强制使用 PIV 9A 登录',false:'未要求强制使用 PIV 9A 登录'},
    safety_blocked:{true:'已熔断，仅核实处置，保持阻断',false:'未熔断，核实并解除本次故障隔离'}}
  const list=labels[key]
  return list&&Object.hasOwn(list,value)?list[value]+' · '+value:value||'（空）'
}

export function executable(){
  const target=process.platform+'-'+process.arch
  const hash=hashes[target as keyof typeof hashes]
  const dir=app.isPackaged?join(process.resourcesPath,'security'):join(app.getAppPath(),'native/resources',target)
  const path=join(dir,process.platform==='win32'?'termdesk-team.exe':'termdesk-team')
  if(!hash||!lstatSync(path,{throwIfNoEntry:false})?.isFile()||createHash('sha256').update(readFileSync(path)).digest('hex')!==hash)
    throw new Error('团队签署组件缺失或校验失败')
  return path
}

export function signTeam(parent:BrowserWindow,me:TeamIdentity|undefined,origin:string,payload:string,signal:AbortSignal,review?:Review){
  return withTeamSignature(parent,me,origin,payload,signal,review,envelope=>envelope)
}

export interface OriginalChoice {window:BrowserWindow;signal:AbortSignal}
export async function withTeamSignature<T>(parent:BrowserWindow,me:TeamIdentity|undefined,origin:string,payload:string,signal:AbortSignal,review:Review|undefined,
  finish:(envelope:TeamEnvelope,copy?:OriginalChoice)=>T|Promise<T>):Promise<T>{
  if(!me||!(Date.parse(me.expires_at)>Date.now())||
    !(['system','admin'].includes(me.role)||me.role==='member'&&me.can_sign))throw new Error('请使用具有签署权限的账号登录')
  if(typeof payload!=='string'||!payload||payload.length>54616||Buffer.from(payload,'base64').toString('base64')!==payload)
    throw new Error('请粘贴完整的 Base64 待签原文')
  signal.throwIfAborted()
  const file=executable()
  const child=new BrowserWindow({parent,modal:true,show:false,width:660,height:760,minWidth:480,minHeight:400,title:'TermDesk · 确认团队授权',autoHideMenuBar:true,
    webPreferences:{sandbox:true,nodeIntegration:false,contextIsolation:true,devTools:false}})
  const wc=child.webContents
  child.setMenu(null)
  wc.setWindowOpenHandler(()=>({action:'deny'}))
  wc.on('will-navigate',e=>e.preventDefault())
  const processHandle=spawn(file,[],{cwd:dirname(file),env:nativeEnv(),windowsHide:true,stdio:['pipe','pipe','ignore']})
  const stop=new AbortController()
  let reviewing=false,readerLost=false,submitting=false
  const cancel=()=>stop.abort()
  const deadline=AbortSignal.timeout(90000)
  const active=AbortSignal.any([signal,stop.signal,deadline])
  const abort=()=>{processHandle.kill('SIGKILL');if(!child.isDestroyed())child.destroy()}
  active.addEventListener('abort',abort,{once:true})
  child.once('closed',cancel)
  wc.once('render-process-gone',cancel)
  processHandle.once('error',cancel)
  processHandle.once('exit',code=>{
    if(code!==0&&reviewing&&!active.aborted){
      readerLost=true
      cancel()
    }
  })
  processHandle.stdin.on('error',()=>{})
  const lines=createInterface({input:processHandle.stdout})
  const replies=lines[Symbol.asyncIterator]()
  async function read(){
    const line=await replies.next()
    if(line.done||line.value.length>131072)throw new Error('团队签署组件未返回有效结果')
    const reply=JSON.parse(line.value)
    if(reply.error)throw new Error(reply.error)
    return reply
  }
  try{
    processHandle.stdin.write(JSON.stringify({Payload:payload,Actor:me.user_id,Org:me.org_id,Role:review?.flow==='operation'&&!review.excludeKey?'ops':'security',
      Flow:review?.flow==='identity'?'':review?.flow,Instance:review?.flow==='identity'?review.instance:undefined,
      PlanID:review?.flow==='operation'?review.planId:undefined,Digest:review?.flow==='operation'?review.digest:undefined})+'\n')
    const preview=await read()
    active.throwIfAborted()
    reviewing=true
    if(processHandle.exitCode!=null)throw Error('签署组件已结束，请重新核对签署钥匙')
    if(review?.flow==='operation'&&review.excludeKey&&preview.key_id===review.excludeKey)
      throw Error('复核必须使用另一把已登记钥匙')
    const rows:[string,string][]=preview.rows
    const purpose=rows.find(row=>row[0]==='purpose')?.[1]
    if(!purpose||!Object.hasOwn(purposes,purpose)||!rows.every(([key])=>Object.hasOwn(names,key))||
      (review?.flow==='operation')!==['mode.open','operation.execute'].includes(purpose))throw new Error('不支持的签署用途')
    const allowCopy=review?.flow==='operation'&&needsOriginal(purpose,review.action)
    if(review?.flow==='operation'){
      const matches=(key:string,value:string)=>{
        const values=rows.filter(([k])=>k===key)
        return values.length===1&&values[0][1]===value
      }
      if(!matches('plan_id',review.planId)||!matches('action',review.action)||!matches('plan_digest',review.digest)||
        createHash('sha256').update(Buffer.from(payload,'base64')).digest('hex')!==review.digest)throw Error('签署计划或原文摘要不匹配')
    }
    const actor=me.user_id+' · '+(me.role==='system'?'系统管理员':me.role==='admin'?'管理员':'签署人')
    const title=(review?.flow==='operation'&&review.excludeKey?'复核 · ':'')+purposes[purpose]
    // Keep the digest beside the opt-in choice after the last target.
    const fields=allowCopy?rows.filter(([key])=>key!=='plan_digest').concat(rows.filter(([key])=>key==='plan_digest')):rows
    const display=[['服务',origin],['签署人',actor],['专用签名公钥',preview.key_id],
      ...fields.map(([key,value])=>[key==='user_id'&&review?.flow==='operation'?'运维申请人':names[key],fieldValue(key,value)])]
    await child.loadFile(page)
    active.throwIfAborted()
    // The primary renderer only passes the untrusted input. It cannot supply the PIN or approve.
    const cancelled=new Promise<never>((_,reject)=>active.addEventListener('abort',()=>reject(new Error('已取消签署')),{once:true}))
    const consent=wc.executeJavaScriptInIsolatedWorld(101,[{code:consentScript(title,display,allowCopy)}])
    child.show()
    active.throwIfAborted()
    const choice=await Promise.race([consent,cancelled])
    if(choice!==true&&!(allowCopy&&choice==='original'))throw new Error('未确认本次签署')
    active.throwIfAborted()
    reviewing=false
    processHandle.stdin.write(JSON.stringify({Confirm:true})+'\n')
    let result=await read()
    active.throwIfAborted()
    if(result.request_pin===true){
      reviewing=true
      if(processHandle.exitCode!=null)throw Error('签署组件已结束，请重新核对签署钥匙')
      const prompt=wc.executeJavaScriptInIsolatedWorld(101,[{code:`new Promise(resolve=>{
        const pin=document.getElementById('pin'),approve=document.getElementById('approve')
        const status=document.getElementById('status')
        status.textContent='YubiKey 请求验证 9C 签署 PIN。'
        pin.parentElement.hidden=false
        pin.focus()
        approve.textContent='验证 PIN'
        pin.addEventListener('input',()=>{const n=new TextEncoder().encode(pin.value).length;approve.disabled=n<6||n>8})
        approve.onclick=e=>{
          if(!e.isTrusted||approve.disabled)return
          approve.disabled=true;pin.disabled=true
          status.textContent='正在签署，指示灯闪烁时请触摸 YubiKey。'
          resolve(pin.value);pin.value=''
        }
      })`}])
      const pin=await Promise.race([prompt,cancelled])
      active.throwIfAborted()
      reviewing=false
      if(typeof pin!=='string'||!pin)throw new Error('未完成 PIN 验证')
      const input=Buffer.from(JSON.stringify({PIN:pin})+'\n')
      processHandle.stdin.write(input,()=>input.fill(0))
      result=await read()
      active.throwIfAborted()
    }
    if(result.payload!==payload||result.key_id!==preview.key_id||!result.signature||me&&!(Date.parse(me.expires_at)>Date.now()))
      throw new Error('签署结果或会话无效')
    const envelope={key_id:result.key_id,payload:result.payload,signature:result.signature}
    if(choice!=='original'){
      cancel()
      return finish(envelope)
    }
    // Keep this modal and its cancellation scope until the user finishes saving.
    await wc.executeJavaScriptInIsolatedWorld(101,[{code:`
      document.getElementById('pin').parentElement.hidden=true
      document.getElementById('approve').hidden=true
      document.getElementById('cancel').textContent='关闭'
      document.getElementById('status').textContent='正在核对签署回执，关闭窗口将放弃另存。请在计划中检查签署状态。'
    `}])
    active.throwIfAborted()
    submitting=true
    return await finish(envelope,{window:child,signal:active})
  }catch(error){
    if(active.aborted&&submitting)throw Error('签署结果待核实，请先检查 Web「主机运维」计划详情，已签署时无需重签')
    if(active.aborted)throw new Error(deadline.aborted?'团队签署已超时':readerLost?'签署钥匙已移除或读取已中断，已取消团队签署':'已取消团队签署')
    throw error
  }finally{
    lines.close()
    cancel()
    active.removeEventListener('abort',abort)
  }
}

export function watchTeamKey(key:string,signal:AbortSignal,lost:()=>void){
  signal.throwIfAborted()
  if(!/^[a-f0-9]{64}$/.test(key))throw Error('签署钥匙标识无效')
  const file=executable()
  return new Promise<()=>void>((resolve,reject)=>{
    const proc=spawn(file,['watch'],{cwd:dirname(file),env:nativeEnv(),windowsHide:true,stdio:['pipe','pipe','ignore']})
    let ready=false,closed=false
    const end=(removed:boolean)=>{
      if(closed)return
      closed=true
      clearTimeout(timer)
      signal.removeEventListener('abort',stop)
      proc.kill('SIGKILL')
      if(!ready)reject(Error('无法持续确认签署钥匙在场，未提交本次签名'))
      else if(removed)lost()
    }
    const stop=()=>end(false)
    const timer=setTimeout(stop,8000)
    signal.addEventListener('abort',stop,{once:true})
    proc.once('exit',()=>end(true))
    proc.once('error',()=>end(true))
    proc.stdin.once('error',()=>end(true))
    proc.stdout.once('error',()=>end(true))
    const lines=createInterface({input:proc.stdout})
    lines.on('line',line=>{
      if(closed||ready||line!=='ready')return end(true)
      clearTimeout(timer)
      ready=true
      resolve(stop)
    })
    proc.stdin.write(key+'\n')
  })
}
