<script setup lang="ts">
import {computed,ref,watch,type Component} from 'vue'
import type {PurchaseKind} from '../../../shared/vmrackPurchase'
import VmrackPurchaseActions from './VmrackPurchaseActions.vue'
import {Cloud,Server,HardDrive,Layers,Archive,Shield,KeyRound,Globe,Network,FileBadge,ArrowLeft,MapPin,ReceiptText,Wallet} from '@lucide/vue'
import VmrackRecharge from './VmrackRecharge.vue'
import VmrackServerDetail from './VmrackServerDetail.vue'
import {vmrackRegionLabel,type VmrackConnection,type VmrackApi,type VmrackServer} from '../../../shared/vmrack'
import type {ResourceRow,ResourceSection} from '../../../shared/vmrackResources'
import VmrackPurchasePanel from './VmrackPurchasePanel.vue'
import Button from './ui/Button.vue'
import VmrackBackups from './VmrackBackups.vue'
import VmrackSnapshots from './VmrackSnapshots.vue'
import VmrackResourcePanel from './VmrackResourcePanel.vue'
const props=defineProps<{account:VmrackConnection;revision:string;api:VmrackApi;servers:VmrackServer[]}>()
defineEmits<{back:[];updated:[server:VmrackServer]}>()
const section=defineModel<ResourceSection>('section',{required:true})
const current=ref<VmrackServer>()
const content=ref<HTMLElement>()
const selectedResource=ref<ResourceRow>()
let resourceScroll=0
watch(selectedResource,row=>{if(row)resourceScroll=content.value?.scrollTop??0},{flush:'sync'})
let scroll=0
function openDetails(server:VmrackServer){
  scroll=content.value?.scrollTop??0
  current.value=server
}
function navigate(next:ResourceSection){
  current.value=undefined
  selectedResource.value=undefined
  section.value=next
}
watch([()=>props.revision,()=>props.account.revision,section],()=>{current.value=undefined;selectedResource.value=undefined})
watch([current,section,selectedResource],([server,page,row],[,previousPage,previousRow])=>{
  if(content.value)content.value.scrollTop=!server&&page==='vps'?scroll:page===previousPage&&previousRow&&!row?resourceScroll:0
},{flush:'post'})
const checkout=ref<InstanceType<typeof VmrackPurchasePanel>>()
function fromBackup(kind:'disk'|'vps',row:ResourceRow){checkout.value?.start(kind,'1',undefined,row)}
function buy(kind:PurchaseKind){checkout.value?.start(kind,section.value==='metal'?'2':'1')}
const groups:{title:string;items:{id:ResourceSection;name:string;icon:Component}[]}[]=[
  {title:'计算',items:[{id:'vps',name:'云服务器',icon:Cloud},{id:'metal',name:'裸金属',icon:Server}]},
  {title:'存储',items:[{id:'disk',name:'云硬盘',icon:HardDrive},{id:'snapshot',name:'快照',icon:Layers},{id:'backup',name:'备份',icon:Archive}]},
  {title:'安全',items:[{id:'firewall',name:'防火墙',icon:Shield},{id:'ssh',name:'SSH 密钥',icon:KeyRound}]},
  {title:'域名',items:[
    {id:'domain',name:'域名管理',icon:Globe},
    {id:'dns',name:'DNS 解析',icon:Network},
    {id:'ssl',name:'SSL 证书',icon:FileBadge}
  ]},
  {title:'交易',items:[{id:'purchase',name:'订单列表',icon:ReceiptText},{id:'topup',name:'USDT 充值',icon:Wallet}]}
]
const items=groups.flatMap(group=>group.items)
const selectedItem=computed(()=>items.find(item=>item.id===section.value))
</script>
<template>
<div class="vm-console">
  <header class="console-head">
    <Button variant="ghost" size="sm" @click="$emit('back')"><ArrowLeft/>返回账号列表</Button>
    <span class="head-divider"></span><Cloud class="brand"/><strong>VMRack 控制台</strong><span class="account" :title="account.account">{{account.account}}</span>
    <span v-if="account.summary?.email" class="account-email" :title="account.summary.email"><span class="sr-only">账号邮箱 </span>{{account.summary.email}}</span>
    <span class="region"><MapPin/>{{vmrackRegionLabel(account.region)}}</span>
  </header>
  <div class="console-layout">
    <nav aria-label="VMRack 资源导航">
      <div v-for="group in groups" :key="group.title" :class="{transactions:group.title==='交易'}"><h2>{{group.title}}</h2>
        <button v-for="item in group.items" :key="item.id" type="button" :aria-current="section===item.id?'page':undefined" @click="navigate(item.id)"><component :is="item.icon"/>{{item.name}}</button>
      </div>
    </nav>
    <section ref="content" class="console-content" :aria-label="selectedItem?.name">
      <template v-if="section==='vps'">
        <VmrackServerDetail v-if="current" :key="current.id" :server="current" :account="account.revision" :revision="revision" :api="api"
          @from-backup="fromBackup" @back="current=undefined" @updated="$emit('updated',$event)" @buy="(kind,server)=>checkout?.start(kind,'1',server)"/>
        <template v-else>
          <header class="vps-head"><h1>云服务器</h1><div class="vps-actions"><VmrackPurchaseActions :section="section" @buy="buy"/><slot name="refresh"/></div></header>
          <slot :open-details="openDetails"/>
        </template>
      </template>
      <template v-else-if="section==='domain'||section==='dns'||section==='ssl'">
        <h1>{{selectedItem?.name}}</h1>
        <div class="domain-unavailable" role="status">
          <component :is="selectedItem?.icon" aria-hidden="true"/>
          <p>VMRack暂未开放</p>
        </div>
      </template>
      <VmrackBackups v-else-if="section==='backup'" :key="'backups'+account.revision+revision" :api="api"
        :account="account.revision" :revision="revision" @create="buy('backup')" @from-backup="fromBackup"/>
      <VmrackSnapshots v-else-if="section==='snapshot'" :key="account.revision+revision" :servers="servers" :api="api"
        :account="account.revision" :revision="revision" @create="buy('snapshot')"/>
      <VmrackResourcePanel :servers="servers" v-model:selected-resource="selectedResource" v-else-if="section!=='purchase'&&section!=='topup'" :key="account.revision+revision+section" :api="api" :account="account.revision" :revision="revision" :kind="section">
        <template #tools><VmrackPurchaseActions :section="section" @buy="buy"/></template>
      </VmrackResourcePanel>
      <VmrackRecharge v-show="section==='topup'" :key="'recharge-'+revision+account.revision" :api="api" :account="account" :revision="revision"/>
      <VmrackPurchasePanel ref="checkout" :key="account.revision+revision" :account="account" :revision="revision" :api="api" :show-orders="section==='purchase'" @ordered="navigate('purchase')"/>
    </section>
  </div>
</div>
</template>
<style scoped>
.vps-head,.vps-actions{display:flex;align-items:center;flex-wrap:wrap;gap:8px}.vps-head{justify-content:space-between;margin-bottom:21px}.vps-actions{margin-left:auto;justify-content:flex-end}.vps-actions :deep(svg){width:15px;height:15px}
.vm-console{container-type:inline-size;height:100%;display:flex;flex-direction:column}
.console-head{display:flex;align-items:center;gap:10px;min-height:52px;padding:0 18px;border-bottom:1px solid var(--toolbar-divider);background:var(--card)}
.console-head strong,.region{white-space:nowrap}.console-head svg{width:16px;height:16px}.head-divider{height:18px;border-left:1px solid var(--toolbar-divider)}.brand{color:var(--primary)}
.account,.account-email{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--muted-foreground)}
.account{flex-shrink:0}.region{display:flex;align-items:center;gap:5px;margin-left:auto;color:var(--muted-foreground);font-size:12px}
.console-layout{display:grid;grid-template-columns:148px minmax(0,1fr);flex:1;min-height:0}
nav{display:flex;flex-direction:column;overflow:auto;border-right:1px solid var(--toolbar-divider);padding:14px 9px}
nav>div{flex:none}nav .transactions{margin-top:auto}
nav h2{margin:14px 10px 5px;color:var(--muted-foreground);font-size:11px;font-weight:550}
nav button{display:flex;align-items:center;gap:9px;width:100%;min-height:34px;padding:6px 10px;border-radius:6px;text-align:left}
nav button svg{width:15px;height:15px}nav button:hover{background:var(--control-background)}nav button[aria-current]{color:var(--primary);background:color-mix(in srgb,var(--primary) 12%,transparent);font-weight:600}
nav button:focus-visible{outline:2px solid var(--primary);outline-offset:-2px}.console-content{min-width:0;overflow:auto;padding:22px}
.console-content :deep(h1){font-size:20px;line-height:28px;margin:0;font-weight:600}
.domain-unavailable{display:grid;justify-items:center;gap:12px;padding:48px 24px;margin-top:16px;border:1px solid var(--toolbar-divider);background:var(--card);border-radius:12px}
.domain-unavailable>svg{width:30px;height:30px;color:var(--primary)}.domain-unavailable p{margin:0;color:var(--muted-foreground);font-size:14px}
@container(max-width:760px){nav .transactions{margin-top:0}.console-layout{display:flex;flex-direction:column}nav{flex:none;display:flex;flex-flow:row nowrap;gap:9px;overflow-x:auto;padding:8px 12px;border:0;border-bottom:1px solid var(--toolbar-divider)}nav div{display:flex;flex:0 0 auto;gap:2px}nav h2{display:none}nav button{width:auto;white-space:nowrap}.console-content{flex:1;padding:16px}.console-head{padding:0 8px}.console-head .brand{display:none}}
</style>
