<script setup lang="ts">
import {computed,onBeforeUnmount,ref} from 'vue'
import {type RechargeReceipt} from '../../../shared/vmrackRecharge'
import {Cloud,ShieldCheck,Check,ArrowRight} from '@lucide/vue'
import {formatVmrackBalance,type VmrackApi,type VmrackConnection} from '../../../shared/vmrack'
import RechargeDialog from './VmrackRechargeDialog.vue'
import {notify} from '../tips'
import {errorText} from './operations/client'
import Button from './ui/Button.vue'
const props=defineProps<{api:VmrackApi;account:VmrackConnection;revision:string}>()
const network=ref('2'),amount=ref('50'),busy=ref(false),receipt=ref<RechargeReceipt>()
const open=ref(false),step=ref<'notice'|'receipt'>('notice'),form=ref<HTMLFormElement>()
const networks=[{id:'2',name:'TRON',standard:'TRC20'},{id:'1',name:'Ethereum',standard:'ERC20'}] as const
const updated=computed(()=>{
  const raw=props.account.summary?.updatedAt
  if(!raw)return ''
  const date=new Date(raw)
  if(!Number.isFinite(date.getTime()))return ''
  const time=date.toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit',hourCycle:'h23'})
  return (date.toDateString()===new Date().toDateString()?'今天':date.toLocaleDateString('zh-CN'))+' '+time
})
const valid=computed(()=>/^[1-9]\d{0,15}$/.test(amount.value))
const now=ref(Date.now()),expired=computed(()=>!!receipt.value&&now.value>=receipt.value.expires)
let timer:ReturnType<typeof setInterval>|undefined,alive=true
onBeforeUnmount(()=>{alive=false;clearInterval(timer)})
const pending=computed(()=>!!receipt.value&&!expired.value)
function openRecharge(){
  if(busy.value)return
  now.value=Date.now()
  if(!pending.value&&!valid.value)return
  step.value=pending.value?'receipt':'notice'
  open.value=true
}
function restoreFocus(event:Event){
  event.preventDefault()
  form.value?.querySelector<HTMLButtonElement>('button[type="submit"]')?.focus({preventScroll:true})
}
async function submit(){
  if(!open.value||step.value!=='notice'||busy.value||!valid.value||pending.value)return
  busy.value=true;receipt.value=undefined;clearInterval(timer)
  try{
    if(!props.api.recharge)throw new Error('请完全退出并重启 TermDesk，以启用充值接口。')
    const result=await props.api.recharge(props.revision,props.account.revision,network.value==='1'?1:2,amount.value)
    if(!alive)return
    now.value=Date.now();receipt.value=result;step.value='receipt'
    timer=setInterval(()=>{now.value=Date.now();if(expired.value)clearInterval(timer)},1000)
  }catch(e){if(alive)notify(errorText(e),'error')}
  finally{if(alive)busy.value=false}
}
</script>
<template>
<section class="recharge">
  <h1>USDT 充值</h1>
  <section class="account-card" aria-label="当前账号">
    <svg class="contours" viewBox="0 0 320 160" preserveAspectRatio="xMaxYMid slice" aria-hidden="true">
      <path v-for="i in 18" :key="i" :transform="'translate('+i*7+' '+i*3+')'" d="M-40 190Q65 185 110 98T245 24T355 -78"/>
    </svg>
    <div class="identity"><span class="avatar"><Cloud aria-hidden="true"/></span><div class="identity-details">
      <span class="summary-label">当前账号</span><h2>{{account.alias||'VMRack 账号'}}</h2>
      <div class="email">{{account.summary?.email||'暂无邮箱记录'}}</div>
      <code>AK　{{account.maskedAccessKey}}</code>
    </div></div>
    <div class="balance"><span class="summary-label">可用余额 · USD</span>
      <strong>{{account.summary?formatVmrackBalance(account.summary.balanceCents):'—'}}</strong>
      <small>上次更新　<time v-if="updated" :datetime="account.summary?.updatedAt">{{updated}}</time><span v-else>暂无记录</span></small>
    </div>
  </section>


    <h2 class="section-title">充值设置</h2>
    <form ref="form" class="panel" @submit.prevent="openRecharge">
      <div class="inner">
        <label class="field" for="vmrack-usdt-amount">充值金额</label>
        <div class="amount-row"><div class="input-group"><span aria-hidden="true">$</span>
          <input id="vmrack-usdt-amount" v-model="amount" aria-label="充值金额（美元）" inputmode="numeric" maxlength="16" autocomplete="off" placeholder="输入整数金额" :disabled="busy||pending" :aria-invalid="!!amount&&!valid" aria-describedby="vmrack-usdt-hint" autocorrect="off" autocapitalize="off" spellcheck="false"/><small>USD</small></div>
          <div class="presets" role="group" aria-label="常用金额"><button v-for="n in ['25','50','100']" :key="n" type="button" :disabled="busy||pending" :aria-pressed="amount===n" @click="amount=n">{{n}}</button></div>
        </div>
        <p id="vmrack-usdt-hint" :class="{'bad':amount&&!valid}">{{amount&&!valid?'请输入大于零的整数美元金额。':'按整数美元充值'}}</p>
        <fieldset :disabled="busy||pending"><legend class="field">转账网络</legend><div class="networks">
          <label v-for="net in networks" :key="net.id" class="network">
            <input v-model="network" type="radio" name="vmrack-usdt-network" :value="net.id"/>
            <span class="coin" :class="{eth:net.id==='1'}"><svg viewBox="0 0 24 24" aria-hidden="true"><path :d="net.id==='2'?'m2 3 16 3 4 5-12 11zM2 3l11 8 5-5m-8 16 3-11h9':'m12 2 6 10-6 4-6-4zm-6 13 6 7 6-7-6 4z'"/></svg></span>
            <span><b>{{net.name}}</b><small>{{net.standard}}</small></span><span class="check"><Check v-if="network===net.id" aria-hidden="true"/></span>
          </label></div></fieldset>

      </div>
      <div class="actions"><span>{{pending?'已有待转账充值单，可重新查看收款信息。':expired?'上一笔充值单已过期，请重新获取收款信息。':'实际应付的 USDT 金额以收款信息为准。'}}</span>
        <Button type="submit" variant="primary" :disabled="busy||(!pending&&!valid)">{{pending?'查看收款信息':'获取收款信息'}}<ArrowRight aria-hidden="true"/></Button></div>
    </form>
  <RechargeDialog v-model:open="open" :step="step" :busy="busy" :expired="expired" :receipt="receipt"
    :account="account" :amount="amount" :network="network==='1'?1:2" @confirm="submit" @restore-focus="restoreFocus"/>
  <p class="note"><ShieldCheck aria-hidden="true"/>请核对账号，并确保钱包的转账网络与收款单一致。</p>
</section>
</template>
<style scoped>
.recharge{min-width:0;container-type:inline-size;color:var(--foreground)}
.note,.actions span,.summary-label,small,.identity-details code,#vmrack-usdt-hint{color:var(--muted-foreground)}
.note{display:flex;align-items:center;gap:7px;font-size:12px}
.account-card,.panel{border:1px solid var(--toolbar-divider);border-radius:15px;background:var(--card)}
.account-card{margin-top:16px;position:relative;overflow:hidden;isolation:isolate;display:flex;align-items:center;justify-content:space-between;gap:20px;padding:20px 25px;background:linear-gradient(110deg,var(--card) 40%,color-mix(in srgb,#49998c 15%,var(--card)))}
.contours{position:absolute;right:0;top:0;z-index:-1;height:100%;width:42%;stroke:currentColor;color:color-mix(in srgb,#70a69a 12%,transparent);fill:none;pointer-events:none}
.identity,.amount-row,.presets,.network,.actions{display:flex;align-items:center;gap:10px}.identity{min-width:0;gap:14px}.avatar,.coin,.check{display:grid;place-items:center;flex:none}.avatar{width:43px;height:43px;border-radius:13px;color:var(--primary);background:color-mix(in srgb,var(--primary) 13%,var(--card));border:1px solid color-mix(in srgb,var(--primary) 25%,var(--toolbar-divider))}.avatar svg{width:23px}.identity-details{min-width:0;overflow-wrap:anywhere}.identity-details h2{font-size:18px;margin:2px 0;font-weight:600}.identity-details code{font-size:11px}.email{font-size:14px;margin:2px 0}.summary-label,small,.actions span,#vmrack-usdt-hint{font-size:12px}
.balance{text-align:right;min-width:0;overflow-wrap:anywhere}.balance strong{font-size:clamp(28px,5cqi,42px);font-weight:600;letter-spacing:-1.5px;line-height:1.2;font-variant-numeric:tabular-nums;display:block}.balance small{display:block;margin-top:4px}
.section-title{font-size:19px;margin:22px 0 10px;font-weight:600}.panel{overflow:hidden}.inner{padding:20px 24px}.field{display:block;font-weight:600;font-size:14px;margin-bottom:8px;padding:0}.amount-row,.presets,.actions{flex-wrap:wrap}.presets{gap:6px}.input-group{display:flex;align-items:center;gap:10px;padding:0 12px;max-width:300px;flex:1 1 160px;border:1px solid var(--input,var(--toolbar-divider));border-radius:8px;background:var(--background)}.input-group:focus-within,.network:has(input:focus-visible),.presets button:focus-visible{outline:2px solid var(--primary);outline-offset:2px}.input-group input{border:0;outline:0;background:none;color:inherit;min-width:0;width:100%;height:40px;font-size:18px;font-variant-numeric:tabular-nums}
.presets button,.network{background:var(--control-background);border:1px solid var(--toolbar-divider);border-radius:8px;color:inherit;cursor:pointer}.presets button{padding:5px 11px}.presets [aria-pressed=true],.network:has(input:checked){background:color-mix(in srgb,var(--primary) 10%,var(--card));border-color:color-mix(in srgb,var(--primary) 75%,var(--toolbar-divider))}
#vmrack-usdt-hint{margin:6px 0 18px}.recharge .bad,#vmrack-usdt-hint.bad{color:var(--destructive)}fieldset{padding:0;margin:0;border:0;min-width:0}.networks{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}.network{position:relative;padding:11px 14px}.network input{position:absolute;opacity:0;width:1px;height:1px}.network b,.network small{display:block}.coin{width:31px;height:31px;background:color-mix(in srgb,#ea8179 15%,var(--card));color:color-mix(in srgb,#ea8179 80%,var(--foreground));border-radius:50%}.coin.eth{background:color-mix(in srgb,#889add 18%,var(--card));color:color-mix(in srgb,#889add 80%,var(--foreground))}.coin svg{width:19px;height:19px;fill:none;stroke:currentColor;stroke-width:1.5;stroke-linejoin:round}
.check{margin-left:auto;width:16px;height:16px;border:1px solid var(--muted-foreground);border-radius:50%}.network:has(input:checked) .check{background:var(--primary);border-color:var(--primary);color:var(--primary-foreground)}.check svg{width:12px;height:12px}.actions{justify-content:space-between;padding:14px 24px;border-top:1px solid var(--toolbar-divider)}.actions svg,.note svg{height:15px;width:15px;flex:none}.note{margin:12px 2px}
@container(max-width:500px){.account-card,.inner,.actions{padding:16px}.account-card{align-items:stretch;flex-direction:column;gap:12px}.balance{text-align:left;border-top:1px solid var(--toolbar-divider);padding-top:10px}.networks{grid-template-columns:1fr}.actions{align-items:flex-start}}
</style>
