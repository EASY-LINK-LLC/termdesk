<script setup lang="ts">
import {ref} from 'vue'
import type {PurchaseKind} from '../../../shared/vmrackPurchase'
import VmrackPurchaseActions from './VmrackPurchaseActions.vue'
import {Cloud,Server,HardDrive,Layers,Archive,Shield,KeyRound,FileBadge,ArrowLeft,MapPin,ReceiptText,Wallet} from '@lucide/vue'
import VmrackRecharge from './VmrackRecharge.vue'
import {type VmrackConnection,type VmrackApi} from '../../../shared/vmrack'
import {resourceTypes,type ResourceSection} from '../../../shared/vmrackResources'
import VmrackPurchasePanel from './VmrackPurchasePanel.vue'
import Button from './ui/Button.vue'
import VmrackResourcePanel from './VmrackResourcePanel.vue'
const props=defineProps<{account:VmrackConnection;revision:string;api:VmrackApi}>()
defineEmits<{back:[]}>()
const section=defineModel<ResourceSection>('section',{required:true})
const checkout=ref<InstanceType<typeof VmrackPurchasePanel>>()
function buy(kind:PurchaseKind){checkout.value?.start(kind,section.value==='metal'?'2':'1')}
const groups=[
  {title:'计算',items:[{id:'vps',name:'云服务器',icon:Cloud},{id:'metal',name:'裸金属',icon:Server}]},
  {title:'存储',items:[{id:'disk',name:'云硬盘',icon:HardDrive},{id:'snapshot',name:'快照',icon:Layers},{id:'backup',name:'备份',icon:Archive}]},
  {title:'安全',items:[{id:'firewall',name:'防火墙',icon:Shield},{id:'ssh',name:'SSH 密钥',icon:KeyRound},{id:'ssl',name:'SSL 证书',icon:FileBadge}]},
  {title:'交易',items:[{id:'purchase',name:'订单列表',icon:ReceiptText},{id:'topup',name:'USDT 充值',icon:Wallet}]}
] as const
</script>
<template>
<div class="vm-console">
  <header class="console-head">
    <Button variant="ghost" size="sm" @click="$emit('back')"><ArrowLeft/>返回账号列表</Button>
    <span class="head-divider"></span><Cloud class="brand"/><strong>VMRack 控制台</strong><span class="account" :title="account.account">{{account.account}}</span>
    <span v-if="account.summary?.email" class="account-email" :title="account.summary.email"><span class="sr-only">账号邮箱 </span>{{account.summary.email}}</span>
    <span class="region"><MapPin/>洛杉矶</span>
  </header>
  <div class="console-layout">
    <nav aria-label="VMRack 资源导航">
      <div v-for="group in groups" :key="group.title" :class="{transactions:group.title==='交易'}"><h2>{{group.title}}</h2>
        <button v-for="item in group.items" :key="item.id" type="button" :aria-current="section===item.id?'page':undefined" @click="section=item.id"><component :is="item.icon"/>{{item.name}}</button>
      </div>
    </nav>
    <section class="console-content" :aria-label="section==='vps'?'云服务器':section==='ssl'?'SSL 证书':section==='purchase'?'订单列表':section==='topup'?'USDT 充值':resourceTypes[section].title">
      <template v-if="section==='vps'">
        <header class="vps-head"><h1>云服务器</h1><div class="vps-actions"><VmrackPurchaseActions :section="section" @buy="buy"/><slot name="refresh"/></div></header>
        <slot/>
      </template>
      <template v-else-if="section==='ssl'">
        <h1>SSL 证书</h1>
        <div class="certificate" role="status"><FileBadge aria-hidden="true"/><h2>证书列表暂不可用</h2>
          <p>VMRack 尚未开放 SSL 证书列表的 OpenAPI，TermDesk 暂时无法读取此账号的证书。</p>
        </div>
      </template>
      <VmrackResourcePanel v-else-if="section!=='purchase'&&section!=='topup'" :key="account.revision+revision+section" :api="api" :account="account.revision" :revision="revision" :kind="section">
        <template #tools><VmrackPurchaseActions :section="section" @buy="buy"/></template>
      </VmrackResourcePanel>
      <VmrackRecharge v-show="section==='topup'" :key="'recharge-'+revision+account.revision" :api="api" :account="account" :revision="revision"/>
      <VmrackPurchasePanel ref="checkout" :key="account.revision+revision" :account="account" :revision="revision" :api="api" :show-orders="section==='purchase'" @ordered="section='purchase'"/>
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
.console-content :deep(h1){font-size:20px;line-height:28px;margin:0;font-weight:600}.certificate{padding:36px 24px;margin-top:16px;border:1px solid var(--toolbar-divider);background:var(--card);border-radius:12px}
.certificate>svg{width:30px;height:30px;color:var(--primary)}.certificate h2{font-size:16px}.certificate p{color:var(--muted-foreground);line-height:1.6;margin-bottom:16px}
@container(max-width:760px){nav .transactions{margin-top:0}.console-layout{display:flex;flex-direction:column}nav{flex:none;display:flex;flex-flow:row nowrap;gap:9px;overflow-x:auto;padding:8px 12px;border:0;border-bottom:1px solid var(--toolbar-divider)}nav div{display:flex;flex:0 0 auto;gap:2px}nav h2{display:none}nav button{width:auto;white-space:nowrap}.console-content{flex:1;padding:16px}.console-head{padding:0 8px}.console-head .brand{display:none}}
</style>
