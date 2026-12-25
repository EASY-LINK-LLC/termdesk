<script setup lang="ts">
import { notify } from '../../tips'
import {computed,ref,useId,watch} from 'vue'
import {LockKeyhole,Plus,RefreshCw,ShieldCheck} from '@lucide/vue'
import {zoneTargets,isZoneTarget,type OpsInput,blocksCurrentSsh,listPort,templateTypeLabel,newRule,parseRule,ruleLabel,type FirewallRule,type FirewallTemplate,type OpsResponse} from '../../../../shared/operations'
import RootSessionNotice from '../RootSessionNotice.vue'
import { ROOT_SESSION_REQUIRED } from '../../../../shared/linuxAccount'
import Button from '../ui/Button.vue'
import Select from '../ui/Select.vue'
import Dialog from '../ui/Dialog.vue'
import FirewallTable from './FirewallTable.vue'
import {firewallZones,firewalldRows,firewalldOutboundRows,templateRow,ufwRows} from '../../../../shared/firewallRows'
import ListPortFields from './ListPortFields.vue'
import RuleFields from './RuleFields.vue'
import {read,errorText,readFirewallStatus} from './client'
const props=defineProps<{shellRoot?:boolean;visible:boolean;session:string;host:string;templates:FirewallTemplate[]}>()
const info=ref<OpsResponse['firewall']>(),error=ref(''),drafts=ref<FirewallRule[]>([])
const templateOpen=ref(false)
const templateForm=ref<HTMLDivElement>()
const chosen=ref(''),editor=ref(false),review=ref(false),form=ref(newRule()),formError=ref(''),busy=ref(false),loading=ref(false)
const needsRoot=computed(()=>props.shellRoot===false || (info.value?.permissionDenied && info.value.active==null))
const ruleFormId=useId()
const managerLabel=computed(()=>info.value?.manager==='ufw'?'UFW':info.value?.manager ?? '—')
const canReview=computed(()=>!needsRoot.value && !busy.value && !loading.value && info.value?.active!=null)
const direction=ref<'in'|'out'|'forward'>('in')
const panelZone=ref(''), scope=ref(''), portText=ref(''), protocol=ref<FirewallRule['protocol']>('tcp')
const zones=computed(()=>firewallZones(info.value?.zoneStatus || (info.value?.manager==='firewalld'?info.value.status:'' ) || ''))
const zoneOptions=computed(()=>zones.value.map(z=>({value:z.name,label:z.name+(z.interfaces?' · '+z.interfaces:'')+(z.name===info.value?.zone?'（默认）':'')})))
const scopeOptions=computed(()=>info.value?.manager==='firewalld'?zoneOptions.value:[
  {value:'',label:'所有网卡'}, ...(info.value?.interfaces ?? []).map(name=>({value:name,label:name}))
])
const zoneInfo=computed(()=>zones.value.find(z=>z.name===panelZone.value) ?? zones.value.find(z=>z.name===info.value?.zone))
const zoneStatus=computed(()=>zoneInfo.value?.status ?? info.value?.status ?? '')
function resetScope(){ scope.value=info.value?.manager==='firewalld'?zoneInfo.value?.name ?? '':'' }
function scopedRule(rule:FirewallRule):FirewallRule {
  if (info.value?.manager==='firewalld' && rule.direction!=='out' && scope.value) return {...rule,zone:scope.value}
  if (info.value?.manager==='ufw' && scope.value) return {...rule,iface:scope.value}
  return {...rule}
}
const allRows=computed(()=>info.value?.manager==='firewalld'
  ? [...firewalldRows(zoneStatus.value), ...firewalldOutboundRows(info.value.policies ?? '')]
  : ufwRows(info.value?.status ?? ''))
const directions=computed(()=>[
  {value:'in',label:'入站'} as const, {value:'out',label:'出站'} as const,
  ...(allRows.value.some(row=>row.direction==='forward') || direction.value==='forward' ? [{value:'forward',label:'转发'} as const] : [])
])
const rows=computed(()=>allRows.value.filter(row=>row.direction===direction.value))
const outboundUnavailable=computed(()=>info.value?.manager==='firewalld' && info.value.active===true && info.value.policies===undefined)
const needsReload=computed(()=>info.value?.manager==='firewalld' && drafts.value.some(rule=>rule.direction==='out')
  && !/^td-host-out(?:\s|$)/m.test(info.value.policies ?? ''))
function openRule(){
  resetScope()
  form.value=newRule(direction.value==='out'?'out':'in')
  formError.value=''
  editor.value=true
}
const selectedTemplate=computed(()=>props.templates.find(t=>t.id===chosen.value))
watch(selectedTemplate,t=>{
  portText.value=String(t?.rules[0]?.port ?? '')
  protocol.value=t?.rules[0]?.protocol ?? 'tcp'
})
const templatePreview=computed(()=>{
  const t=selectedTemplate.value
  if (!t) return {rules:[],error:''}
  if(info.value?.manager==='firewalld' && t.rules.some(r=>r.direction!=='out') && !zones.value.some(z=>z.name===scope.value))
    return {rules:[],error:'请选择入站区域'}
  let port: number | null = null
  try { if(t.type) port = listPort(portText.value) }
  catch { return {rules:[],error:''} } // The port field displays its own validation message.
  return {rules:t.rules.map(r=>scopedRule(t.type?{...r,port,protocol:protocol.value,...(t.type==='blocklist'?{blocklist:true as const}:{})}:r)),error:''}
})
function reviewRow(rule:FirewallRule) {
  const row=templateRow(rule)
  if (info.value?.manager==='ufw' && !rule.iface) row.detail=['所有网卡',row.detail].filter(Boolean).join(' · ')
  return row
}
const draftRows=computed(()=>drafts.value.map(reviewRow))
const defaults=computed(()=>info.value?.manager==='firewalld'?zoneStatus.value.match(/^\s*target:\s*(\S+)/m)?.[1]:info.value?.status.split('\n').find(s=>s.startsWith('Default:'))?.slice(9))
const targetOptions=zoneTargets.map(value=>({value,label:value}))
const targetChange=ref<OpsInput['setZoneTarget']>()
const targetReview=ref(false)
function selectTarget(value:string) {
  const zone=zoneInfo.value?.name, previous=defaults.value
  if (!zone || !isZoneTarget(previous) || !isZoneTarget(value) || previous===value) return
  targetChange.value={zone,previous,target:value,confirmReload:true}
  targetReview.value=true
}
async function applyTarget() {
  const change=targetChange.value
  if (needsRoot.value || !targetReview.value || busy.value || !change || !info.value?.active || info.value.permissionDenied) return
  busy.value=true
  try {
    await read(props.session,'setZoneTarget',{...change})
    await refresh()
    notify(change.zone+' 区域策略已更新为 '+change.target)
  } catch(e) {
    await refresh()
    notify(errorText(e),'error')
  } finally {
    targetReview.value=false
    busy.value=false
  }
}
let revision=0
async function refresh(){
 const current=++revision
 loading.value=true
 try{
   const status=await readFirewallStatus(props.session,props.shellRoot)
   if(current===revision){info.value=status;error.value=''}
 }catch(e){
   if(current===revision){info.value=undefined;error.value=errorText(e)}
 }finally{if(current===revision)loading.value=false}
}
function stage(items:FirewallRule[]){
 const rules=items.map(parseRule)
 if(outboundUnavailable.value && rules.some(r=>r.direction==='out'))throw new Error('当前主机无法读取 firewalld 出站策略')
 if(info.value && rules.some(r=>blocksCurrentSsh(r,info.value!.port,info.value!.peer)))throw new Error('拒绝规则涉及当前 SSH 端口')
 const next=[...drafts.value]
 for(const rule of rules)if(!next.some(r=>ruleLabel(r)===ruleLabel(rule)))next.push(rule)
 if(next.length>64)throw new Error('每次最多提交 64 条规则')
 drafts.value=next;error.value=''
}
function openTemplates(){
 resetScope()
 chosen.value=''
 templateOpen.value=true
}
function fromTemplate(){
 const t=selectedTemplate.value
 if(!t || !canReview.value || !templatePreview.value.rules.length)return
 try {
   const previous=drafts.value.length
   stage(templatePreview.value.rules)
   if(info.value?.manager==='firewalld' && scope.value) panelZone.value=scope.value
   templateOpen.value=false
   const added=drafts.value.length-previous
   if(added) notify('已加入 '+added+' 条待应用规则')
   else notify('这些规则已在待应用列表中','info')
 } catch(e){notify(errorText(e),'error')}
}
function add(){
 try{stage([scopedRule(form.value)]);editor.value=false}
 catch(e){formError.value=errorText(e)}
}
async function apply(){
 if(!canReview.value||!review.value||!info.value||!drafts.value.length)return
 busy.value=true;error.value='';notify('正在应用防火墙规则…','info')
 try{
   const enable=!info.value.active
   review.value=false
   const result=await read(props.session,'apply',{enable,manager:info.value.manager,zone:info.value.zone,allowPolicyReload:needsReload.value,rules:drafts.value.map(r=>({...r}))})
   drafts.value.splice(0,result.done)
   review.value=false
   await refresh()
   const summary=(enable && !result.error?'已启用防火墙并验证 SSH 连接。':'')+'已处理 '+result.done+' 条规则'
   if(result.error)notify(summary+'。'+result.error,'error')
   else notify(summary)
 }catch(e){
   review.value=false;await refresh()
   if(errorText(e)!==ROOT_SESSION_REQUIRED || !needsRoot.value)notify(errorText(e)+'。请核对远端规则后再试。','error')
 }finally{busy.value=false}
}
watch([()=>props.visible,()=>props.shellRoot],([visible,root],[,previous])=>{
 if(root!==previous){
   revision++
   info.value=undefined
   error.value=''
   review.value=targetReview.value=false
 }
 if(visible)void refresh()
},{immediate:true})
</script>
<template>
 <header class="fw-heading">
   <h2><ShieldCheck aria-hidden="true"/>防火墙</h2>
   <span class="fw-state" :class="{active:info?.active}">{{loading?'读取中':info?.active==null?'待确认':info.active?'已启用':'未启用'}}</span>
   <Button size="icon-sm" variant="ghost" title="刷新防火墙规则" aria-label="刷新防火墙规则" :aria-busy="loading" :disabled="busy||loading" @click="refresh()"><RefreshCw :class="{spinning:loading}"/></Button>
 </header>
 <RootSessionNotice v-if="needsRoot" class="fw-root-notice"/>
 <div class="fw-overview">
   <dl class="fw-facts">
     <div><dt>管理工具</dt><dd>{{managerLabel}}</dd></div>
     <div v-if="info?.zone"><dt>查看区域</dt><dd><Select v-if="zoneOptions.length>1" :model-value="zoneInfo?.name" :options="zoneOptions" label="查看区域及绑定网卡" @update:model-value="panelZone=$event"/><template v-else>{{zoneOptions[0]?.label || info.zone}}</template></dd></div>
     <div v-if="defaults"><dt>{{info?.manager==='firewalld'?'区域策略':'默认策略'}}</dt><dd><Select v-if="info?.manager==='firewalld' && isZoneTarget(defaults)" :model-value="defaults" :options="targetOptions" label="区域策略" :disabled="busy||loading||needsRoot||!info.active||info.permissionDenied||!zoneInfo" @update:model-value="selectTarget"/><template v-else>{{defaults}}</template></dd></div>
   </dl>
   <div v-if="info" class="fw-connection"><LockKeyhole aria-hidden="true"/><span>当前 SSH 连接</span><code>{{info.peer}} → {{host}}:{{info.port}} / TCP</code></div>
 </div>
 <div class="op-caption rule-toolbar">
   <strong>现有规则</strong>
   <div class="rule-actions">
     <Button size="sm" :disabled="busy" @click="openTemplates">使用模板</Button>
     <Button v-if="direction!=='forward'" size="sm" :disabled="busy || (direction==='out' && outboundUnavailable)" @click="openRule"><Plus/>{{direction==='out'?'添加出站规则':'添加入站规则'}}</Button>
   </div>
 </div>
 <div class="fw-directions" role="group" aria-label="规则方向">
   <button v-for="item in directions" :key="item.value" type="button" :aria-pressed="direction===item.value" @click="direction=item.value">{{item.label}}</button>
 </div>
 <p v-if="direction==='out' && outboundUnavailable" class="op-note">{{info?.policyError || '无法读取此主机的出站策略'}}</p>
 <FirewallTable v-else-if="rows.length" class="current-firewall-rules" hide-direction :rows="rows" label="现有防火墙规则"/><p v-else-if="!needsRoot" class="op-note">{{loading?'正在读取…':info?.active==null?'未能读取规则':'暂无可显示的规则'}}</p>
 <template v-if="drafts.length"><h3>待应用 · {{drafts.length}}</h3><FirewallTable :rows="draftRows" label="待应用的规则"><template #action="{index}"><Button size="sm" :disabled="busy" @click="drafts.splice(index,1)">移除</Button></template></FirewallTable>
 <div class="op-actions"><Button size="sm" variant="primary" :disabled="!canReview" @click="review=true">审查更改</Button></div></template>
 <p v-if="error" class="op-error" role="alert">{{error}}</p>
 <Dialog v-model:open="targetReview" :busy="busy" title="修改区域策略？" :description="[host,targetChange?.zone].join(' · ')">
   <p>{{targetChange?.previous}} → <strong>{{targetChange?.target}}</strong></p>
   <p class="op-note">将保存永久策略并重载 firewalld。重载会替换所有区域的运行时配置，仅在运行时添加的规则可能丢失。请确认永久规则允许当前 SSH 端口 {{info?.port}} / TCP。</p>
   <template #footer><Button :disabled="busy" @click="targetReview=false">取消</Button><Button variant="primary" :disabled="busy" @click="applyTarget">{{busy?'正在应用…':'保存并重载'}}</Button></template>
 </Dialog>
 <Dialog v-model:open="templateOpen" wide title="使用防火墙模板" :title-icon="ShieldCheck" :description="[host,managerLabel].join(' · ')"
   @open-auto-focus="event => { const target=templateForm?.querySelector('button'); if(target){ event.preventDefault(); target.focus() } }">
   <div ref="templateForm" class="ft-use">
     <template v-if="templates.length">
       <label class="ft-name">主机库模板
         <Select v-model="chosen" :options="templates.map(t=>({value:t.id,label:t.name+' · '+templateTypeLabel(t.type)}))" label="防火墙模板">
           <template #value><span class="termdesk-select-value">{{selectedTemplate ? selectedTemplate.name+' · '+templateTypeLabel(selectedTemplate.type) : '请选择模板'}}</span></template>
         </Select>
       </label>
       <template v-if="selectedTemplate">
         <ListPortFields v-if="selectedTemplate.type" v-model:port="portText" v-model:protocol="protocol"/>
         <div v-if="info && (info.manager==='ufw' || selectedTemplate.rules.some(r=>r.direction!=='out'))" class="ft-field">
           <label class="ft-name">{{info.manager==='ufw'?'生效网卡':'入站区域 · 绑定网卡'}}
             <Select v-model="scope" :options="scopeOptions" label="模板生效范围" :aria-invalid="!!templatePreview.error"
               :aria-describedby="templatePreview.error ? ruleFormId+'-zone-error' : undefined"/>
           </label>
           <p v-if="templatePreview.error" :id="ruleFormId+'-zone-error'" class="ft-error" role="alert">{{templatePreview.error}}</p>
         </div>
         <section class="ft-preview" aria-label="规则预览">
           <h3>规则预览 <small v-if="templatePreview.rules.length">{{templatePreview.rules.length}} 条</small></h3>
           <FirewallTable v-if="templatePreview.rules.length" :rows="templatePreview.rules.map(reviewRow)" :label="selectedTemplate.name + '的模板规则'"/>
           <p v-else class="ft-hint">请先检查上方设置。</p>
           <p class="ft-hint">加入后可在待应用列表中审查，再应用到主机。</p>
         </section>
       </template>
       <p v-else class="ft-hint">选择模板后可预览将加入待应用列表的规则。</p>
     </template>
     <div v-else class="ft-empty"><ShieldCheck aria-hidden="true"/><h2>暂无防火墙模板</h2><p>可在主机库的「防火墙模板」中新建。</p></div>
   </div>
   <template #footer>
     <Button size="sm" @click="templateOpen=false">{{templates.length?'取消':'关闭'}}</Button>
     <Button v-if="templates.length" size="sm" variant="primary" :disabled="!canReview || !templatePreview.rules.length" @click="fromTemplate">加入待应用列表</Button>
   </template>
 </Dialog>
 <Dialog v-model:open="editor" title="添加防火墙规则" :title-icon="ShieldCheck" :description="[host,managerLabel,'IPv4'].join(' · ')">
   <form :id="ruleFormId" @submit.prevent="add">
     <RuleFields v-model="form" :outbound-disabled="outboundUnavailable">
       <template #scope>
         <label v-if="info && (info.manager==='ufw' || form.direction!=='out')">
           {{info.manager==='ufw'?'生效网卡':'入站区域 · 绑定网卡'}}
           <Select v-model="scope" :options="scopeOptions" label="规则生效范围"/>
         </label>
       </template>
     </RuleFields>
     <p v-if="formError" class="op-error" role="alert">{{formError}}</p>
   </form>
   <template #footer>
     <Button size="sm" @click="editor=false">取消</Button>
     <Button size="sm" type="submit" :form="ruleFormId" variant="primary">加入待应用列表</Button>
   </template>
 </Dialog>
 <Dialog v-model:open="review" :busy="busy" :title="info?.active===false ? '启用防火墙并应用规则？' : '应用防火墙规则？'" :description="[host,managerLabel,'IPv4'].join(' · ')"><FirewallTable :rows="draftRows" label="即将应用的规则"/><p class="op-note">当前 SSH 端口 {{info?.port}} / TCP。</p><p v-if="info?.active===false" class="op-note">启用前将检查 {{info.peer}} 到 SSH 端口 {{info.port}}/TCP 的访问权限，需要时补充放行规则。启用后将新建 SSH 连接核对主机指纹，验证超时会自动关闭本次启用的防火墙。</p><p v-else-if="needsReload" class="op-note">首次启用出站策略需要重载 firewalld。重载会用永久配置替换运行时配置，仅在运行时添加的规则可能丢失。</p><template #footer><Button :disabled="busy" @click="review=false">取消</Button><Button variant="primary" :disabled="busy" @click="apply">{{busy?'正在应用…':info?.active===false?'启用防火墙并应用规则':needsReload?'重载并应用':'应用规则'}}</Button></template></Dialog>
</template>

<style scoped>
.fw-heading, .fw-heading h2, .fw-state, .fw-connection { display:flex; align-items:center; gap:8px; }
.fw-heading, .fw-root-notice { margin-bottom:10px; }
.fw-heading h2 { flex:1; margin:0; font-size:15px; color:var(--foreground); }
.fw-heading h2 svg, .fw-connection svg { width:16px; height:16px; flex:none; }
.fw-state, .fw-facts dt, .fw-connection { font-size:12px; color:var(--muted-foreground); }
.fw-state::before { content:''; width:7px; height:7px; border-radius:50%; background:currentColor; }
.fw-state.active::before { background:var(--success); }
.fw-overview { background:var(--toolbar-control-background); border:1px solid var(--toolbar-divider); border-radius:10px; }
.fw-facts { display:block; margin:0; padding:0 12px; }
.fw-facts > div { display:flex; align-items:baseline; justify-content:space-between; gap:12px; padding:7px 0; }
.fw-facts > div + div, .fw-connection { border-top:1px solid var(--toolbar-divider); }
.fw-facts dt { flex:none; }
.fw-facts dd { display:block; font-size:13px; margin:0; text-align:end; overflow-wrap:anywhere; font-weight:500; }
.fw-connection { flex-wrap:wrap; padding:8px 12px; gap:4px 8px; }
.fw-connection code { font-size:12px; color:var(--foreground); overflow-wrap:anywhere; }
.fw-directions { display:flex; align-self:flex-start; padding:2px; gap:2px; margin-bottom:8px; border-radius:7px; background:var(--toolbar-control-background); }
.fw-directions button { padding:3px 12px; border-radius:5px; font:inherit; color:var(--muted-foreground); }
.fw-directions button[aria-pressed=true] { background:var(--card); color:var(--foreground); box-shadow:0 0 0 1px var(--toolbar-divider); }
@container (min-width:440px) {
  .fw-facts { display:flex; padding:10px 0; }
  .fw-facts > div { flex:1; display:block; padding:0 14px; }
  .fw-facts > div + div { border-top:0; border-inline-start:1px solid var(--toolbar-divider); }
  .fw-facts dd { margin-top:3px; text-align:start; }
}
.rule-toolbar, .rule-actions { flex-wrap: wrap; }
.rule-actions { display: flex; gap: 6px; margin-inline-start: auto; justify-content: flex-end; }
</style>
