<script setup lang="ts">
import {computed,onActivated,onBeforeUnmount,onDeactivated,onMounted,ref,watch} from 'vue'
import {CircleStop,RefreshCw,ShieldCheck} from '@lucide/vue'
import {maySignPlan,operationLabels,needsOriginal,evidenceHint,type TeamIdentity,type TeamPlan,type SignedPlan} from '../../../shared/team'
import {notify} from '../tips'
import {securityState} from '../security'
import {pageItems,reportTeamError,teamTime} from '../teamView'
import Input from './ui/Input.vue'
import Button from './ui/Button.vue'
import Select from './ui/Select.vue'

const props=defineProps<{me:TeamIdentity;busy:boolean;now:number}>()
const emit=defineEmits<{working:[boolean]}>()
const api=window.termdesk!.team!
const all=ref<TeamPlan[]>([]),loading=ref(false),failed=ref(false),search=ref(''),filter=ref('')
const stopping=ref(''),expanded=ref('')
const filters=[{label:'全部计划',value:''},{label:'待本人签署',value:'pending'},{label:'开启模式',value:'mode.open'},{label:'运维任务',value:'operation.execute'}]
const modes={operations:'运维',management:'管理',full:'完整管理'}
const states:Record<string,string>={
  scheduled:'等待维护窗口',pending:'等待准备',challenging:'等待主机挑战',challenged:'已收到挑战',leased:'等待主机确认',
  awaiting_operator:'待运维签署',awaiting_review:'待安全复核',
  queued:'等待执行',running:'执行中',paused:'已暂停',succeeded:'执行成功',failed:'执行失败',cancelled:'已取消',
  expired:'已到期',unknown:'结果待核实',closing:'等待主机确认关闭',closed:'主机已关闭授权',skipped:'已跳过',ready:'准备就绪',
  DENIED:'授权被拒绝',CONFLICT:'版本或模板不一致',REVISION_CONFLICT:'版本冲突',OPERATION_EXPIRED:'窗口或挑战已过期',
  MODE_REQUIRED:'等待模式授权',INVENTORY_STALE:'等待新清单',WINDOW_MISSED:'已错过窗口',INVALID_FIELD:'计划参数无效',
  SIGNATURE_REQUIRED:'需要有效签名',TASK_STARTED:'目标已开始执行',REBOOT_REQUIRED:'等待重启验证',EVIDENCE_REQUIRED:'等待独立证据',
  RESULT_UNKNOWN:'需核实主机结果',MODE_CLOSED:'模式已关闭',MODE_EXPIRED:'模式已过期',REVIEWER_STOPPED:'签署人已终止',
  ASSET_DRAINING:'资产正在停管',ASSET_REVISED:'资产信息有变化',BATCH_STOPPED:'后续批次已停止',CANARY_FAILED:'首台未通过',
  HEALTH_CHECK_FAILED:'健康检查未通过',POWER_OFF_VERIFIED:'独立确认已关机',WITHDRAWN:'已撤回'
}
const state=(value:string)=>Object.hasOwn(states,value)?states[value]:value
const label=(p:TeamPlan)=>Object.hasOwn(operationLabels,p.action)?operationLabels[p.action]:p.action
function left(timestamp:string){
  const seconds=Math.max(0,Math.ceil((Date.parse(timestamp)-props.now)/1000))
  if(!seconds)return '已到期'
  return seconds>=86400?'还剩 '+Math.ceil(seconds/86400)+' 天':'还剩 '+Math.floor(seconds/60)+' 分 '+seconds%60+' 秒'
}
const deadline=(p:TeamPlan)=>Date.parse(p.sign_before)>props.now&&Date.parse(p.expires_at)>props.now
const pending=(p:TeamPlan)=>['awaiting_operator','awaiting_review'].includes(p.state)
const eligible=(p:TeamPlan)=>maySignPlan(p,props.me,props.now)
function status(p:TeamPlan){
  if(p.purpose!=='mode.open'||p.state!=='succeeded')return state(p.state)
  if(!(Date.parse(p.expires_at)>props.now))return '已到期'
  return p.dual&&p.operator_key&&p.reviewer_key&&p.reviewer_key!==p.operator_key&&p.reviewer_id&&
    p.reviewer_id!==p.user_id&&Date.parse(p.not_before)<=props.now&&p.targets.length===1&&p.targets[0].state==='succeeded'?
    '主机已确认开启':'结果待核实'
}
const reason=(code:string)=>Object.hasOwn(states,code)?state(code)+' · '+code:code
const closable=(p:TeamPlan)=>!['closed','closing','cancelled','expired','failed'].includes(p.state)&&
  (p.purpose==='mode.open'||p.targets.some(t=>['pending','challenging','challenged','queued','leased'].includes(t.state)))
const stopText=(p:TeamPlan)=>p.purpose==='mode.open'?'关闭模式':p.user_id!==props.me.user_id?'拒绝或停止后续':'撤回或停止后续'
const matches=computed(()=>{
  const q=search.value.trim().toLowerCase()
  return all.value.filter(p=>(!filter.value||(filter.value==='pending'?eligible(p):p.purpose===filter.value))&&
    (!q||[p.plan_id,p.user_id,p.reason,label(p),p.action,...p.targets.flatMap(t=>[t.asset_id,t.target])].some(s=>s.toLowerCase().includes(q))))
})
const {page,pages,items}=pageItems(matches,6)
watch([filter,search],()=>{page.value=1;stopping.value=''})
let alive=true,visible=true,timer:ReturnType<typeof setInterval>
function current(){return alive&&!securityState.locked}
async function refresh(background=false){
  if(loading.value||props.busy||!current()||!visible)return
  loading.value=true
  try{
    const plans=await api.plans()
    if(!current())return
    all.value=plans
    failed.value=false
    if(!background)stopping.value=''
  }catch(error){
    if(!current())return
    if(!background||!failed.value)reportTeamError(error)
    failed.value=true
    all.value=[]
  }finally{loading.value=false}
}
async function submit(p:TeamPlan,close:boolean){
  if(loading.value||props.busy||!current())return
  emit('working',true)
  try{
    const next:SignedPlan=close?await api.stopPlan(p.plan_id):await api.signPlan(p.plan_id)
    if(!current())return
    all.value=all.value.map(plan=>plan.plan_id===next.plan_id?next:plan)
    if(!visible)return
    if(next.local_copy==='saved')return notify('已提交硬件签名并保存核验原文，请核对计划状态')
    if(next.local_copy==='cancelled')return notify('签名已提交，已取消保存。可在 Web「主机运维」计划详情中保存核验原文','info')
    if(next.local_copy==='failed')return notify('签名已提交，保存未确认。请从 Web「主机运维」计划详情保存核验原文，无需重新签署','error')
    notify(close?'已提交'+stopText(p)+'请求，请核对主机状态':'已提交硬件签名，请核对计划状态')
  }catch(error){
    if(current())reportTeamError(error)
  }finally{
    stopping.value=''
    emit('working',false)
  }
}
const stop=api.onEvent(event=>{if(event.type==='key-removed')void refresh(true)})
onMounted(()=>{
  void refresh()
  timer=setInterval(()=>{if(!stopping.value&&!document.hidden)void refresh(true)},15000)
})
onDeactivated(()=>{visible=false})
onActivated(()=>{visible=true;void refresh(true)})
onBeforeUnmount(()=>{alive=false;clearInterval(timer);stop()})
</script>
<template>
  <section class="authorizations" aria-label="高级授权中心">
    <div class="row"><h1>高级授权中心</h1>
      <Button size="sm" :disabled="busy||loading" @click="refresh()"><RefreshCw/>{{loading?'加载中…':'刷新计划'}}</Button>
    </div>
    <p>双人复核时请用另一把已登记的 9C 钥匙核对同一清单。开启模式后请保留签署钥匙，拔钥会请求关闭模式，已开始的任务以主机回执为准。</p>
    <div class="row plan-search">
      <Input v-model="search" label="搜索计划" placeholder="计划、申请人、主机、操作或原因" type="search"/>
      <Select v-model="filter" label="计划类型" :options="filters"/>
    </div>
    <p v-if="failed">无法读取计划。请核对团队登录和角色后刷新。</p>
    <p v-else-if="!items.length">{{loading?'正在核对计划…':all.length?'没有匹配的计划。':'暂无可见的运维计划。'}}</p>
    <article v-for="p in items" :key="p.plan_id">
      <div class="row">
        <h2>{{label(p)}} · {{modes[p.mode]}}模式</h2>
        <strong>{{status(p)}}</strong>
      </div>
      <p>{{p.user_id}} · {{p.reason}} · {{p.targets.length}} 台 · {{p.dual?'双人双钥匙':'运维签署'}}</p>
      <p>窗口 {{teamTime(p.not_before)}} 至 {{teamTime(p.expires_at)}} · {{left(p.expires_at)}}</p>
      <p v-if="pending(p)">签署{{left(p.sign_before)}}{{deadline(p)?'':'，请重新申请主机挑战'}}</p>
      <p v-if="needsOriginal(p.purpose,p.action)&&(pending(p)||expanded===p.plan_id)" class="original">后置核验需保留原文。{{evidenceHint}}</p>
      <div class="row">
        <Button size="sm" :aria-expanded="expanded===p.plan_id" @click="expanded=expanded===p.plan_id?'':p.plan_id">{{expanded===p.plan_id?'收起':'目标和签署钥匙'}}</Button>
        <div class="actions">
          <Button v-if="closable(p)" size="sm" :disabled="busy||loading" @click="stopping=p.plan_id"><CircleStop/>{{stopText(p)}}</Button>
          <Button v-if="eligible(p)" size="sm" variant="primary" :disabled="busy||loading" @click="submit(p,false)"><ShieldCheck/>{{p.user_id!==me.user_id?'复核同一清单':p.purpose==='mode.open'?'核对并开启模式':'核对并签署任务'}}</Button>
        </div>
      </div>
      <div v-if="stopping===p.plan_id" class="confirm">
        <p>确认{{stopText(p)}}？已执行的操作不会自动撤销。请核对计划 {{p.plan_id}}。</p>
        <div class="actions">
          <Button size="sm" :disabled="busy" @click="stopping=''">取消</Button>
          <Button size="sm" variant="destructive" :disabled="busy||loading" @click="submit(p,true)">确认{{stopText(p)}}</Button>
        </div>
      </div>
      <div v-if="expanded===p.plan_id" class="plan-details">
        <p>计划 {{p.plan_id}} · 每批 {{p.batch_size}} 台 · 失败即停</p>
        <p>运维 {{p.user_id}} · {{p.operator_key||'未签署'}}</p>
        <p v-if="p.dual">复核 {{p.reviewer_id}} · {{p.reviewer_key||'未复核'}}</p>
        <div v-for="t in p.targets" :key="t.task_id" class="target">
          <b>{{p.targets.length===1?'单台':t.batch?'第 '+t.batch+' 批':'首台'}} · {{t.asset_id}} · {{state(t.state)}}</b>
          <p>{{t.target}}{{t.impact?' · '+t.impact:''}}</p>
          <p>资产版本 {{t.asset_revision}} · 策略版本 {{t.policy_version}}</p>
          <p v-if="t.resource_id">资源 {{t.resource_id}} · {{t.base_revision||'无'}} → {{t.version||'无'}} · {{t.digest}}</p>
          <p v-if="t.preflight">执行前检查 · {{t.preflight}}</p>
          <p v-if="t.reason_code">主机原因 · {{reason(t.reason_code)}}</p>
          <p>任务 {{t.task_id}} · 模式授权 {{t.authorization_id||'待确认'}}</p>
        </div>
      </div>
      <template v-else>
        <p v-for="t in p.targets.filter(t=>t.reason_code)" :key="t.task_id">{{t.asset_id}} · {{reason(t.reason_code)}}</p>
      </template>
    </article>
    <div class="row" v-if="pages>1">
      <Button size="sm" :disabled="page<=1" @click="page--">上一页</Button>
      <span>{{page}} / {{pages}} · {{matches.length}} 项</span>
      <Button size="sm" :disabled="page>=pages" @click="page++">下一页</Button>
    </div>
  </section>
</template>
<style scoped>
.authorizations,article,.plan-details,.confirm{display:grid;gap:12px;min-width:0;overflow-wrap:anywhere}
article{border:1px solid var(--border);border-radius:10px;background:var(--card);padding:15px;gap:9px}
.row,.actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.row{justify-content:space-between}
.plan-search :deep(input){min-width:160px;flex:1}
.plan-search :deep(.termdesk-select-trigger){width:165px}
h1,h2,p{margin:0}h1{font-size:20px}h2{font-size:14px}
p{color:var(--muted-foreground);line-height:1.6;user-select:text}
strong{font-weight:500;color:var(--primary)}
.plan-details,.target,.confirm{border-top:1px solid var(--border);padding-top:10px}
</style>
