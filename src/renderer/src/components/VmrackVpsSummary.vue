<script setup lang="ts">
import {ref,watch} from 'vue'
import rack from '../assets/vmrack-server.svg'
import {formatVmrackBalance} from '../../../shared/vmrack'
import {purchaseFields,type PurchaseQuote} from '../../../shared/vmrackPurchase'
import Select from './ui/Select.vue'
const props=defineProps<{account:string;product:string;rows:{name:string;value:string}[];period:string;quote?:PurchaseQuote;busy:boolean}>()
defineEmits<{period:[value:string]}>()
const expanded=ref(false)
const summary=ref<HTMLElement>()
watch(()=>props.quote,q=>{
  if(q&&summary.value)summary.value.scrollTop=summary.value.scrollHeight
},{flush:'post'})
const periods=purchaseFields.vps.find(f=>f.key==='tenancy_months')!.options!
</script>
<template>
<aside ref="summary" class="vps-summary" :class="{expanded}" aria-label="配置摘要">
  <h3>配置摘要</h3><button class="compact" type="button" :aria-expanded="expanded" @click="expanded=!expanded">配置摘要 · {{period}} 个月{{quote?' · '+formatVmrackBalance(quote.total):''}} <span>{{expanded?'收起':'展开'}}</span></button>
  <div class="summary-body"><div class="hero"><img :src="rack" alt=""/><div><b>{{product||'待选择规格'}}</b><span>洛杉矶 · LA</span></div></div>
    <dl><div v-for="r in [{name:'账号',value:props.account},...rows]" :key="r.name"><dt>{{r.name}}</dt><dd>{{r.value}}</dd></div></dl>
    <div class="period"><span>购买时长</span><Select label="购买时长" :options="periods" :model-value="period" :disabled="busy" @update:model-value="$emit('period',$event)"/></div>
    <div class="pricing" aria-live="polite">
      <template v-if="quote">
        <div v-if="quote.subtotal" class="breakdown"><span>原价</span><span>{{formatVmrackBalance(quote.subtotal)}}</span></div>
        <div v-if="quote.discount" class="breakdown"><span>优惠</span><span>{{formatVmrackBalance(quote.discount)}}</span></div>
      </template>
      <div class="cost"><span>{{quote?'预计支付':'预计费用'}}</span> <strong>{{quote?formatVmrackBalance(quote.total):'待报价'}}</strong></div>
      <p v-if="quote">使用当前账号余额支付，实际金额以订单为准。</p>
    </div>
  </div>
</aside>
</template>
<style scoped>
.vps-summary{min-width:0;background:var(--vps-side);padding:24px 20px;border-left:1px solid var(--toolbar-divider);overflow:auto}.vps-summary h3{margin:0 0 14px;font-size:14px;font-weight:600}.compact{display:none}.hero{background:linear-gradient(140deg,light-dark(#e3eaf4,#303b4b),light-dark(#d4deeb,#252b35));border:1px solid light-dark(#bdc8d7,#46505e);border-radius:11px;overflow:hidden}.hero img{display:block;width:100%;height:98px}.hero div,.cost,.breakdown,.period,dl div{display:flex;align-items:center;justify-content:space-between;gap:10px}.hero div{padding:9px 12px;border-top:1px solid var(--toolbar-divider);font-size:12px}.hero b,dd{font-family:ui-monospace,Menlo,monospace;overflow-wrap:anywhere}.hero span{white-space:nowrap}.vps-summary dl{display:block;margin:12px 0}.vps-summary dt{flex:none;white-space:nowrap}dl div{padding:6px 0;align-items:baseline;font-size:12px}dt,.period{color:var(--muted-foreground)}dd{margin:0;text-align:right}.pricing{margin-top:12px;border-top:1px solid var(--toolbar-divider);padding-top:12px}.cost{font-size:13px}.breakdown,.pricing p{font-size:12px;color:var(--muted-foreground)}.breakdown{margin-bottom:5px}.pricing p{margin:7px 0 0}.cost strong{font-size:16px}.period{margin-top:12px;font-size:12px;justify-content:flex-start}.period :deep(.input){width:100px;height:30px}
@media(max-width:740px){.vps-summary{padding:12px 16px;border:0;border-top:1px solid var(--toolbar-divider);overflow:visible}.vps-summary h3,.hero{display:none}.compact{display:flex;width:100%;justify-content:space-between}.compact span{color:var(--primary)}.vps-summary:not(.expanded) .summary-body{display:none}}
</style>
