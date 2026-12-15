<script setup lang="ts">
import ActionTip from './ui/ActionTip.vue'
import {computed,onBeforeUnmount,onMounted,reactive,ref,shallowRef} from 'vue'
import {ArrowLeft,Check,Pencil,RotateCw,Shield,Trash2,Unlink,X} from '@lucide/vue'
import type {VmrackApi} from '../../../shared/vmrack'
import {displayResourceField,type ResourceRow} from '../../../shared/vmrackResources'
import {firewallProtocols,ruleErrors,type FirewallCommand,type FirewallRule,type RuleDirection} from '../../../shared/vmrackFirewall'
import Button from './ui/Button.vue'
import Input from './ui/Input.vue'
import Select from './ui/Select.vue'
import Dialog from './ui/Dialog.vue'
import {errorText} from './operations/client'
import {notify} from '../tips'

const props=defineProps<{api:VmrackApi;revision:string;account:string;group:ResourceRow}>()
const emit=defineEmits<{back:[];updated:[group:ResourceRow]}>()
const scope=[props.revision,props.account,props.group.id] as const
const field=(key:string,value:string)=>displayResourceField('firewall',key,value)
const info=ref(props.group.values)
const rules=ref<ResourceRow[]>([]),bindings=ref<ResourceRow[]>([])
const tabs={'1':'入站规则','2':'出站规则',bindings:'关联实例'}
const tab=ref<keyof typeof tabs>('1')
const part=computed(()=>tab.value==='bindings'?'bindings':'rules')
const addressLabel=computed(()=>tab.value==='1'?'来源':'目标')
const visible=computed(()=>rules.value.filter(row=>row.values.direction===tab.value))
const unknown=computed(()=>rules.value.filter(row=>!['1','2'].includes(row.values.direction)).length)
const loading=reactive({info:false,rules:false,bindings:false})
const errors=reactive({info:'',rules:'',bindings:''})
const saving=ref(false)
const busy=computed(()=>saving.value||Object.values(loading).some(Boolean))
let alive=true

async function load(key:keyof typeof loading){
  if(loading[key])return
  loading[key]=true
  errors[key]=''
  try{
    if(key==='info'){
      const row=await props.api.firewallDetail(...scope)
      if(alive){info.value=row.values;emit('updated',row)}
    }else if(key==='rules'){
      const rows=await props.api.resources(props.revision,props.account,'firewall',props.group.id)
      if(alive)rules.value=rows
    }else{
      const rows=await props.api.firewallBindings(...scope)
      if(alive)bindings.value=rows
    }
  }catch(e){
    if(alive)errors[key]=/No handler registered|is not a function/.test(errorText(e))
      ?'请完全退出并重新启动 TermDesk 以启用防火墙接口。':errorText(e)
  }finally{if(alive)loading[key]=false}
}
function refresh(){
  reset()
  return Promise.all([load('info'),load('rules'),load('bindings')])
}
function count(key:'rules'|'bindings'){
  if(loading[key])return '…'
  if(errors[key])return '—'
  return key==='rules'?rules.value.length:bindings.value.length
}
onMounted(refresh)
onBeforeUnmount(()=>{alive=false})

const protocols=firewallProtocols.map((label,i)=>({label,value:String(i)})).slice(1)
const defaults:Record<string,string>={'1':'-1/-1','4':'-1/-1','5':'80','6':'443','7':'22'}
const draft=ref<FirewallRule>(blank('1'))
const editing=ref(''),checked=ref(false)
const validation=computed(()=>checked.value?ruleErrors(draft.value):{})
const fixedPort=computed(()=>['1','4'].includes(draft.value.protocol))
function blank(direction:RuleDirection):FirewallRule{
  return {direction,protocol:'1',port_range:'-1/-1',cidr:'',description:''}
}
function reset(){
  checked.value=false
  editing.value=''
  draft.value=blank(tab.value==='2'?'2':'1')
}
function select(key:keyof typeof tabs){
  if(tab.value===key)return
  tab.value=key
  reset()
}
function protocolChanged(protocol:string){
  if(protocol===draft.value.protocol)return
  draft.value.protocol=protocol
  draft.value.port_range=defaults[protocol]??''
}
function edit(row:ResourceRow){
  reset()
  editing.value=row.id
  const {protocol,port_range,cidr,description}=row.values
  Object.assign(draft.value,{protocol,port_range,cidr,description})
}
const editorRows=computed(()=>editing.value?visible.value:[{id:'',values:{} as Record<string,string>},...visible.value])
const pending=shallowRef<{command:FirewallCommand;title:string;summary:string}>()
function preview(){
  checked.value=true
  const rule={...draft.value,cidr:draft.value.cidr.trim(),port_range:draft.value.port_range.trim(),description:draft.value.description.trim()}
  draft.value=rule
  if(Object.keys(validation.value).length)return
  pending.value={
    command:editing.value?{type:'update',id:editing.value,rule}:{type:'create',rule},
    title:(editing.value?'修改':'新增')+tabs[rule.direction],
    summary:['允许',field('protocol',rule.protocol),rule.port_range,addressLabel.value+' '+rule.cidr,rule.description].filter(Boolean).join(' · ')
  }
}
function remove(row:ResourceRow){
  const v=row.values
  if(tab.value==='bindings'){
    if(v.resource_type!=='1')return
    pending.value={command:{type:'unbind',id:row.id,resourceType:'1'},title:'解绑实例',summary:(v.resource_name||'未命名实例')+' · '+row.id}
  }else{
    pending.value={command:{type:'delete',id:row.id},title:'删除'+tabs[tab.value],
      summary:[field('action',v.action),field('protocol',v.protocol),v.port_range,addressLabel.value+' '+v.cidr,v.description].filter(Boolean).join(' · ')}
  }
}
async function submit(){
  if(!pending.value||saving.value)return
  const {command}=pending.value
  saving.value=true
  try{
    await props.api.firewallCommand(...scope,command)
    if(!alive)return
    pending.value=undefined
    reset()
    notify('操作指令已提交')
    await load(command.type==='unbind'?'bindings':'rules')
  }catch(e){if(alive)notify(errorText(e),'error')}
  finally{if(alive)saving.value=false}
}
</script>

<template>
<section class="firewall" aria-label="防火墙详情">
  <div class="bar">
    <Button size="sm" variant="ghost" aria-label="返回防火墙列表" @click="emit('back')"><ArrowLeft/>防火墙</Button>
    <Button size="sm" :disabled="busy||!!editing" @click="refresh"><RotateCw/>刷新详情</Button>
  </div>
  <header>
    <div class="identity"><span class="symbol"><Shield/></span><div><h1>{{info.name||group.id}}</h1><small>安全组 ID {{group.id}}</small></div></div>
    <p v-if="info.description">{{info.description}}</p>
    <dl>
      <div><dt>规则数量</dt><dd>{{count('rules')}}</dd></div>
      <div><dt>关联实例数</dt><dd>{{count('bindings')}}</dd></div>
      <div><dt>创建时间</dt><dd>{{field('created_at',info.created_at)}}</dd></div>
    </dl>
    <div v-if="errors.info" class="error" role="alert">安全组信息未更新，{{errors.info}} <Button size="sm" @click="load('info')">重试</Button></div>
  </header>
  <nav aria-label="防火墙配置">
    <button v-for="(label,key) in tabs" :key="key" type="button" :aria-current="tab===key?'page':undefined" :disabled="saving" @click="select(key)">{{label}}</button>
  </nav>
  <div class="panel">
    <p v-if="loading[part]" class="empty" role="status">正在读取{{tabs[tab]}}…</p>
    <div v-else-if="errors[part]" role="alert" class="empty error">{{tabs[tab]}}读取失败，{{errors[part]}} <Button size="sm" @click="load(part)">重试</Button></div>
    <template v-else-if="tab==='bindings'">
      <table v-if="bindings.length">
        <thead><tr><th>实例名称</th><th>地域</th><th>关联时间</th><th>操作</th></tr></thead>
        <tbody><tr v-for="{id,values:v} in bindings" :key="id">
          <td>{{v.resource_name||'未命名实例'}}<small>{{id}}</small></td>
          <td>{{v.region_name||'洛杉矶'}}</td><td>{{field('created_at',v.linked_at)}}</td>
          <td><ActionTip :label="v.resource_type==='1'?'解绑实例':'仅支持解绑 VPS 云服务器'"><Button size="icon-sm" variant="ghost" :aria-label="'解绑实例 '+(v.resource_name||id)" :disabled="saving||v.resource_type!=='1'" @click="remove({id,values:v})"><Unlink/></Button></ActionTip></td>
        </tr></tbody>
      </table>
      <p v-else class="empty">暂无关联实例</p>
    </template>
    <template v-else>
      <p v-if="unknown" class="error" role="alert">有 {{unknown}} 条规则未指定方向，无法归入入站或出站列表。</p>
      <form @submit.prevent="preview">
        <table class="rules">
          <thead><tr><th>动作</th><th>协议</th><th>端口或范围</th><th>{{addressLabel}} CIDR</th><th>备注</th><th>操作</th></tr></thead>
          <tbody>
            <tr v-for="row in editorRows" :key="row.id">
              <template v-if="editing===row.id">
                <td>允许</td>
                <td><Select :model-value="draft.protocol" label="协议" :options="protocols" :disabled="saving" @update:model-value="protocolChanged"/><small class="error" v-if="validation.protocol">{{validation.protocol}}</small></td>
                <td><Input v-model="draft.port_range" label="端口或范围" placeholder="80 或 80-443" :disabled="fixedPort||saving"/><small class="error" v-if="validation.port_range">{{validation.port_range}}</small></td>
                <td><Input v-model="draft.cidr" :label="addressLabel+' CIDR'" placeholder="192.0.2.0/24" :disabled="saving"/><small class="error" v-if="validation.cidr">{{validation.cidr}}</small></td>
                <td><Input v-model="draft.description" label="规则备注" placeholder="选填" :disabled="saving"/><small class="error" v-if="validation.description">{{validation.description}}</small></td>
                <td><div class="actions">
                  <ActionTip :label="editing?'保存规则':'新增规则'"><Button size="icon-sm" variant="primary" type="submit" :disabled="saving" :aria-label="editing?'保存规则':'新增规则'"><Check/></Button></ActionTip>
                  <ActionTip v-if="editing" label="取消编辑"><Button size="icon-sm" variant="ghost" :disabled="saving" aria-label="取消编辑" @click="reset"><X/></Button></ActionTip>
                </div></td>
              </template>
              <template v-else>
                <td>{{field('action',row.values.action)}}</td><td>{{field('protocol',row.values.protocol)}}</td><td>{{row.values.port_range||'—'}}</td><td>{{row.values.cidr||'—'}}</td><td>{{row.values.description||'—'}}</td>
                <td><div class="actions">
                  <ActionTip label="编辑规则"><Button size="icon-sm" variant="ghost" :disabled="saving||!!editing||row.values.action!=='1'" :aria-label="'编辑规则 '+row.id" @click="edit(row)"><Pencil/></Button></ActionTip>
                  <ActionTip label="删除规则"><Button size="icon-sm" variant="ghost" :disabled="saving||!!editing" :aria-label="'删除规则 '+row.id" @click="remove(row)"><Trash2/></Button></ActionTip>
                </div></td>
              </template>
            </tr>
            <tr v-if="!visible.length"><td colspan="6" class="empty">暂无{{tabs[tab]}}</td></tr>
          </tbody>
        </table>
      </form>
    </template>
  </div>
</section>
<Dialog :open="!!pending" :title="pending?.title||''" :busy="saving" @update:open="!$event&&(pending=undefined)">
  <template v-if="pending">
    <strong>{{info.name}} · {{group.id}}</strong>
    <p class="summary">{{pending.summary}}</p>
    <p>{{pending.command.type==='unbind'?'解绑后，该实例将不再使用此安全组。':'规则变更会影响此安全组下的所有关联实例，可能改变网络访问权限。'}}</p>
  </template>
  <template #footer>
    <Button :disabled="saving" @click="pending=undefined">取消</Button>
    <Button :disabled="saving" :variant="pending?.command.type==='delete'||pending?.command.type==='unbind'?'destructive':'primary'" @click="submit">{{saving?'正在提交…':'确认'+pending?.title}}</Button>
  </template>
</Dialog>
</template>

<style scoped>
.firewall{display:grid;grid-template-columns:minmax(0,1fr);gap:16px}
.bar,.identity,.actions,nav{display:flex;align-items:center;gap:12px}
.bar{justify-content:space-between}.bar svg,td svg{width:15px;height:15px}
header,.panel{border:1px solid var(--toolbar-divider);border-radius:12px;background:var(--card)}
header{padding:16px 18px;background:linear-gradient(110deg,color-mix(in srgb,var(--primary) 9%,var(--card)),var(--card) 78%);overflow-wrap:anywhere;user-select:text}
header p{margin:10px 0 0}.symbol{display:grid;place-items:center;flex:none;width:44px;height:44px;border-radius:12px;background:linear-gradient(145deg,#62b3ff,#2266e8);color:white}
small,dt,header p,.empty{color:var(--muted-foreground);font-size:12px}small{display:block;margin-top:3px}
dl{display:grid;grid-template-columns:1fr 1fr 1.5fr;gap:10px;margin:16px 0 0}dd{margin:5px 0 0;font-weight:550;font-variant-numeric:tabular-nums}
nav{flex-direction:row;gap:20px;overflow:auto;border-bottom:1px solid var(--toolbar-divider)}
nav button{flex:none;width:auto;border-radius:0;padding:8px 1px 11px;color:var(--muted-foreground);white-space:nowrap;border-bottom:2px solid transparent}
nav button[aria-current]{color:var(--primary);border-color:currentColor;font-weight:600}
.panel{overflow:auto}table{width:100%;border-collapse:collapse;text-align:left;font-size:13px}
th,td{padding:10px;overflow-wrap:anywhere}td{border-top:1px solid var(--toolbar-divider);user-select:text}
th{font-weight:500;font-size:12px;background:var(--control-background);white-space:nowrap;color:var(--muted-foreground)}
.rules{table-layout:fixed;min-width:650px}.rules th:first-child{width:56px}.rules th:nth-child(2){width:134px}.rules th:nth-child(3){width:136px}.rules th:nth-child(4){width:25%}
td:last-child,th:last-child{width:92px;text-align:center}.actions{justify-content:center;gap:4px}
.rules :deep(.input){width:100%;min-width:0;box-sizing:border-box;padding-inline:8px;font-size:12px}
.empty{text-align:center;padding:26px 16px;margin:0}.error{color:var(--destructive);overflow-wrap:anywhere}.summary{overflow-wrap:anywhere;user-select:text}
</style>
