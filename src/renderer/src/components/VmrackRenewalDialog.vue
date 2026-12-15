<script setup lang="ts">
import {computed,onBeforeUnmount,onMounted,ref} from 'vue'
import {CalendarClock,Check,RefreshCw} from '@lucide/vue'
import {formatVmrackBalance as money,type RenewalQuote,type VmrackApi} from '../../../shared/vmrack'
import {displayResourceField} from '../../../shared/vmrackResources'
import {orderState,orderStates,deliveryStates,paymentStates,type PurchaseOrder} from '../../../shared/vmrackPurchase'
import {notify} from '../tips'
import {errorText} from './operations/client'
import Dialog from './ui/Dialog.vue'
import Button from './ui/Button.vue'

const props=defineProps<{api:VmrackApi;revision:string;account:string;target:{resource:RenewalQuote['resource'];id:string;name:string;expires:string}}>()
const emit=defineEmits<{close:[];submitted:[]}>()
const disk=props.target.resource==='disk',metal=props.target.resource==='metal'
const scope=[props.revision,props.account] as const
const quotes=ref<RenewalQuote[]>([]),selected=ref(''),busy=ref(false),loading=ref(false)
const quote=computed(()=>quotes.value.find(item=>item.months===selected.value))
const order=ref<PurchaseOrder>(),failed=ref(false)
let alive=true
async function load(){
  if(loading.value||order.value)return
  loading.value=true;failed.value=false;quotes.value=[]
  try{
    const rows=await props.api.renewalQuotes(...scope,props.target.id,props.target.resource)
    if(!alive)return
    if(rows.some(row=>row.resource!==props.target.resource||row.resourceId!==props.target.id))
      throw new Error('续费报价与当前资源不匹配，请重启 TermDesk 后重试')
    quotes.value=rows
    if(!quote.value)selected.value=rows[0]?.months??''
  }catch(e){if(alive){failed.value=true;notify(errorText(e),'error')}}
  finally{loading.value=false}
}
async function refresh(){
  const previous=order.value
  if(!previous||loading.value)return
  loading.value=true
  try{
    const latest=await props.api.order(...scope,previous.id)
    if(alive)order.value={...latest,payment:Number(latest.payment)?latest.payment:previous.payment,
      reason:latest.reason||previous.reason,amount:latest.amount||previous.amount}
  }catch(e){if(alive)notify(errorText(e),'error')}
  finally{loading.value=false}
}
async function submit(){
  const q=quote.value
  if(!q||busy.value||loading.value||order.value)return
  busy.value=true
  try{
    const result=await props.api.purchase(...scope,q.ticket)
    if(!alive)return
    quotes.value=[]
    if(!result){void load();return}
    order.value=result
    if(result.payment==='1')notify('续费支付发起失败，'+(result.reason||'请核对订单状态'),'error')
    else void refresh()
  }catch(e){
    if(alive){
      quotes.value=[];failed.value=true
      notify(errorText(e),'error')
    }
  }finally{busy.value=false}
}
function close(){
  if(busy.value)return
  if(order.value)emit('submitted')
  else emit('close')
}
onMounted(load)
onBeforeUnmount(()=>{alive=false})
</script>
<template>
  <Dialog open :busy="busy" :title-icon="CalendarClock" :title="order?'续费订单':disk?'云硬盘续费':metal?'裸金属续费':'云服务器续费'" :description="target.name+' · '+target.id" @update:open="!$event&&close()">
    <div v-if="order" class="receipt">
      <dl>
        <dt>订单号</dt><dd>{{order.id}}</dd>
        <dt>续费时长</dt><dd>{{selected}} 个月</dd>
        <dt>订单金额</dt><dd>{{money(order.amount)}}</dd>
        <dt>支付状态</dt><dd>{{orderState(paymentStates,order.payment)}}</dd>
        <dt>订单状态</dt><dd>{{orderState(orderStates,order.status)}}</dd>
        <dt>交付状态</dt><dd>{{orderState(deliveryStates,order.delivery)}}</dd>
      </dl>
      <p v-if="order.reason" class="error">{{order.reason}}</p>
      <p>可在「订单列表」继续查看进度。关闭后将刷新到期时间。</p>
    </div>
    <template v-else>
      <div class="row"><span>当前到期时间</span><b>{{displayResourceField('disk','expire_at',target.expires)}}</b></div>
      <p v-if="loading" role="status">正在查询可用期限和费用…</p>
      <p v-else-if="failed" role="alert">当前没有可用报价。{{disk?'套餐内数据盘请随云服务器续费。':''}}如已确认续费，请先核对订单和到期时间，避免重复扣款。</p>
      <template v-else-if="quote">
        <h3>续费时长</h3>
        <div class="terms" role="group" aria-label="续费时长">
          <button v-for="item in quotes" :key="item.months" type="button" :disabled="busy" :aria-pressed="selected===item.months" @click="selected=item.months">
            <Check v-if="selected===item.months"/>{{item.months}} 个月<strong>{{money(item.total)}}</strong>
          </button>
        </div>
        <p>{{disk?'仅独立数据盘可单独续费，套餐内数据盘随云服务器续费。':metal?'报价包含裸金属和随实例续费的普通公网 IP。':'报价包含随实例续费的系统盘、套餐内数据盘和普通公网 IP。'}}使用账号余额支付，最终费用以平台下单时计价为准。</p>
        <div class="price">
          <div v-if="quote.subtotal" class="row">原价<span>{{money(quote.subtotal)}}</span></div>
          <div v-if="Number(quote.discount)>0" class="row">优惠<span>− {{money(quote.discount)}}</span></div>
          <div class="row">预计支付<strong>{{money(quote.total)}}</strong></div>
        </div>
      </template>
    </template>
    <template #footer>
      <Button v-if="order" :disabled="loading" @click="refresh"><RefreshCw/>刷新订单状态</Button>
      <Button :disabled="busy" @click="close">{{order?'关闭':'取消'}}</Button>
      <Button v-if="failed" variant="primary" @click="load">重新询价</Button>
      <Button v-else-if="!order" :disabled="busy||!quote||loading" variant="primary" @click="submit">核对并续费</Button>
    </template>
  </Dialog>
</template>
<style scoped>
.row{display:flex;align-items:center;justify-content:space-between;gap:10px}
h3{font-size:13px;margin:20px 0 10px}.terms{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px}
.terms button{position:relative;border:1px solid var(--toolbar-divider);border-radius:8px;padding:12px 5px;font-size:13px;background:var(--control-background)}
.terms button[aria-pressed=true],.terms button:hover{color:var(--primary);border-color:currentColor;background:var(--primary-soft)}
.terms svg{position:absolute;right:5px;top:5px;width:13px;height:13px}.terms strong{display:block;margin-top:6px;overflow-wrap:anywhere}
p,dt{color:var(--muted-foreground);font-size:12px;line-height:1.65}p{margin:14px 0 0}.error{color:var(--destructive)}
.price{display:grid;gap:8px;border-top:1px solid var(--toolbar-divider);padding-top:14px;margin-top:14px}.price strong{font-size:18px;color:var(--primary)}
dl{display:grid;grid-template-columns:auto 1fr;gap:12px 24px;margin:0}dd{margin:0;user-select:text}
</style>
