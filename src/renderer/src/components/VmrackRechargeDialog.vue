<script setup lang="ts">
import {computed,nextTick,ref,watch} from 'vue'
import {ArrowLeftRight,ArrowRight,Check,Cloud,Copy,ReceiptText,ShieldCheck,TriangleAlert} from '@lucide/vue'
import {renderSVG} from 'uqr'
import type {VmrackConnection} from '../../../shared/vmrack'
import {networkNames,type RechargeReceipt} from '../../../shared/vmrackRecharge'
import {notify} from '../tips'
import Button from './ui/Button.vue'
import Dialog from './ui/Dialog.vue'

const props=defineProps<{
  open:boolean;step:'notice'|'receipt';account:VmrackConnection;amount:string;network:1|2
  busy:boolean;expired:boolean;receipt?:RechargeReceipt
}>()
const emit=defineEmits<{'update:open':[value:boolean];confirm:[];'restore-focus':[event:Event]}>()
const notice=computed(()=>props.step==='notice')
const status=ref<HTMLElement>()
watch(notice,async first=>{
  if(!first&&props.open){await nextTick();status.value?.focus({preventScroll:true})}
})
const qr=computed(()=>{
  if(!props.open||notice.value||props.expired||!props.receipt)return ''
  const svg=renderSVG(props.receipt.address,{ecc:'M',border:4})
  return 'data:image/svg+xml;charset=utf-8,'+encodeURIComponent(svg)
})
async function copy(field:'amount'|'address'){
  const order=props.receipt
  if(!order||Date.now()>=order.expires)return
  try{
    await navigator.clipboard.writeText(order[field])
    notify(field==='amount'?'实际转账金额已复制':'收款地址已复制','success')
  }catch{notify('复制失败，请检查剪贴板权限','error')}
}
</script>
<template>
  <Dialog :open="open" appearance="recharge" :busy="busy"
    :title="notice?'转账前请核对':expired?'充值单已过期':'收款信息'"
    :description="notice?'确认充值账号与网络后，即可获取本次收款信息。':(account.alias||'VMRack 账号')+'　·　'+account.maskedAccessKey"
    @update:open="emit('update:open',$event)" @close-auto-focus="emit('restore-focus',$event)">
    <template #before-title>
      <ol class="steps" aria-label="充值步骤">
        <li :aria-current="notice?'step':undefined"><i><Check v-if="!notice" aria-label="已完成"/><template v-else>1</template></i>转账须知</li>
        <li :aria-current="!notice?'step':undefined"><i>2</i>收款信息</li>
      </ol>
    </template>
    <template v-if="notice">
      <div class="summary">
        <span class="cloud"><Cloud aria-hidden="true"/></span><div><small>充值账号</small><b>{{account.alias||'VMRack 账号'}}</b><small>{{account.maskedAccessKey}}</small></div>
        <div class="dollars"><small>申请充值</small><b>{{amount}} <em>USD</em></b></div>
      </div>
      <ul class="rules">
        <li><ShieldCheck/><div><b>仅使用本次收款地址</b><p>已选 {{networkNames[network]}}。付款前请核对本次订单的网络和地址，勿使用旧地址。</p></div></li>
        <li><ArrowLeftRight/><div><b>按订单金额转账</b><p>实际应付 USDT 按汇率计算，请以收款信息显示的金额为准。</p></div></li>
        <li><ReceiptText/><div><b>核对扣费后的到账金额</b><p>从交易所提现时，请确认扣除手续费后，到账金额与订单一致。</p></div></li>
      </ul>
    </template>
    <template v-else-if="receipt">
      <div ref="status" tabindex="-1" class="receipt" :aria-label="expired?'充值单已过期':'收款信息'">
        <p v-if="receipt.existing&&!expired" class="existing" role="status">已有待转账充值单，请使用下方订单的网络与金额。</p>
        <div v-if="!expired" class="paybox">
          <small>实际转账金额</small>
          <div class="amount-line"><strong>{{receipt.amount}} <em>USDT</em></strong><Button size="sm" @click="copy('amount')"><Copy/>复制金额</Button></div>
          <div class="destination">
            <img :src="qr" alt="本单收款地址二维码" width="104" height="104" draggable="false"/>
            <div class="address"><b>{{networkNames[receipt.network]}}</b><small>收款地址</small>
              <code>{{receipt.address}}</code><Button size="sm" variant="ghost" @click="copy('address')"><Copy/>复制地址</Button></div>
          </div>
        </div>
        <dl><dt>订单号</dt><dd>{{receipt.id}}</dd><dt>有效期至</dt><dd>{{new Date(receipt.expires).toLocaleString('zh-CN',{hour12:false})}}</dd></dl>
        <p class="warning" role="status"><TriangleAlert/>{{expired?'请勿向此单转账。若未付款，可返回重新获取收款信息。':'请在有效期内完成转账。已付款请勿重复转账。'}}</p>
      </div>
    </template>
    <template #footer>
      <template v-if="notice"><Button size="sm" :disabled="busy" @click="emit('update:open',false)">返回修改</Button>
        <Button size="sm" variant="primary" :disabled="busy" @click="emit('confirm')">{{busy?'正在获取…':'已知晓，获取收款信息'}}<ArrowRight/></Button></template>
      <template v-else><small>{{expired?'订单已过期':'关闭弹窗不会取消订单'}}</small><Button size="sm" @click="emit('update:open',false)">关闭</Button></template>
    </template>
  </Dialog>
</template>
<style scoped>
.steps,.rules{margin:0;padding:0;list-style:none}
.steps,.steps li,.summary,.rules li,.amount-line,.destination,.warning{display:flex;align-items:center}
.steps{gap:8px;margin:0 36px 22px 0;min-height:24px;color:var(--muted-foreground);font-size:12px;font-weight:600}
.steps li{gap:6px}.steps i{width:19px;height:19px;display:grid;place-items:center;background:var(--muted);border-radius:50%;font-style:normal}.steps svg{width:13px}
.steps li+li:before{content:'';width:19px;height:1px;margin-right:2px;background:var(--border)}
.steps [aria-current]{color:var(--primary)}.steps [aria-current] i,.cloud{background:var(--primary-soft);color:var(--primary)}
.summary{gap:11px;padding:13px 16px;border:1px solid var(--border);border-radius:11px;background:repeating-radial-gradient(ellipse at 145% 155%,transparent 0 7px,color-mix(in srgb,#74aa9e 12%,transparent) 8px 9px,transparent 10px 14px) right / 24% 100% no-repeat,linear-gradient(105deg,var(--card),color-mix(in srgb,#549985 16%,var(--card)))}
.cloud{width:34px;height:34px;flex:none;display:grid;place-items:center;border-radius:10px}.cloud svg{width:19px}
small,.rules p,dt{color:var(--muted-foreground)}small{font-size:12px}.summary small,.summary b,.address small,.address code{display:block}.summary b{font-size:15px;overflow-wrap:anywhere}.summary small{margin:2px 0}
.dollars{margin-left:auto;text-align:right}.dollars b{font-size:18px}.dollars em,.amount-line em{font-size:13px;font-style:normal;font-weight:550}
.rules{margin-top:12px}.rules li{align-items:flex-start;gap:13px;padding:12px 0}.rules li+li{border-top:1px solid var(--toolbar-divider)}.rules svg,.warning svg{width:18px;height:18px;flex:none;margin-top:2px;color:var(--muted-foreground)}.rules b,.address b{font-size:14px}.rules p,.error,.existing{margin:4px 0 0;font-size:13px;line-height:1.55}.error{color:var(--destructive)}
.receipt:focus{outline:none}.existing{margin:0 0 9px}.paybox{padding:15px 16px;border:1px solid var(--border);border-radius:12px;background:var(--background)}
.amount-line{justify-content:space-between;gap:8px;flex-wrap:wrap}.amount-line strong{font-size:clamp(26px,5vw,42px);line-height:1.2;font-weight:600;letter-spacing:-.03em;font-variant-numeric:tabular-nums;overflow-wrap:anywhere;min-width:0}.amount-line em{color:var(--muted-foreground);font-size:16px;letter-spacing:normal}
.destination{gap:16px;border-top:1px solid var(--border);margin-top:13px;padding-top:14px}.destination img{flex:none;border-radius:7px;background:white;image-rendering:pixelated}.address{min-width:0}.address small{margin:6px 0 3px}.address code{font:13px/1.5 ui-monospace,Menlo,Consolas,monospace;overflow-wrap:anywhere;user-select:text}.address .button{color:var(--primary);padding-inline:2px}.receipt .button{min-height:28px;height:auto}.receipt svg,.button svg{width:15px;height:15px}
dl{display:grid;grid-template-columns:auto 1fr;gap:6px 12px;margin:13px 0;font-size:12px}dd{text-align:right;margin:0;font-variant-numeric:tabular-nums;overflow-wrap:anywhere;user-select:text}.warning{gap:8px;margin:0;background:light-dark(#fff5e6,#403a32);color:light-dark(#704a16,#eed2ab);padding:9px 11px;border-radius:8px;font-size:12px;line-height:1.5}.warning svg{color:inherit;margin:0}
@media(max-width:410px){.destination{gap:10px}.destination img{width:84px;height:84px}.steps{margin-bottom:12px}}
</style>
