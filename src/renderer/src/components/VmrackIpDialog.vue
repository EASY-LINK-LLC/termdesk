<script setup lang="ts">
import {computed,onBeforeUnmount,ref} from 'vue'
import {Globe,Network,RefreshCw} from '@lucide/vue'
import {formatVmrackBalance as money,type VmrackApi,type VmrackDetail} from '../../../shared/vmrack'
import {deliveryStates,fixedSettings,orderState,orderStates,paymentStates,type PurchaseOrder,type PurchaseQuote} from '../../../shared/vmrackPurchase'
import {notify} from '../tips'
import {errorText} from './operations/client'
import Button from './ui/Button.vue'
import Dialog from './ui/Dialog.vue'
import Input from './ui/Input.vue'

const props=defineProps<{api:VmrackApi;revision:string;account:string;server:Pick<VmrackDetail,'serverId'|'name'|'address'|'region'>;metal?:boolean;action:'ip'|'ipChange'|'private';address:string}>()
const emit=defineEmits<{close:[];submitted:[]}>()
const scope=[props.revision,props.account] as const
const {action,server,address}=props
const title={ip:'添加 IPv4',ipChange:'更换公网 IP',private:'启用内网 IP'}[action]
const busy=ref(false),quantity=ref('1'),quote=ref<PurchaseQuote>(),order=ref<PurchaseOrder>()
const valid=computed(()=>/^[1-9]\d{0,9}$/.test(quantity.value)&&Number(quantity.value)<=2147483647)
let alive=true
async function refresh(){
  const current=order.value
  if(!current||busy.value)return
  busy.value=true
  try{
    const latest=await props.api.order(...scope,current.id)
    if(alive)order.value={...latest,amount:latest.amount||current.amount,payment:Number(latest.payment)?latest.payment:current.payment,reason:latest.reason||current.reason}
  }catch(e){if(alive)notify(errorText(e),'error')}
  finally{busy.value=false}
}
async function submit(){
  if(busy.value||order.value||!valid.value)return
  busy.value=true
  try{
    if(action==='private'){
      const result=await props.api.enablePrivateIp(...scope,server.serverId)
      if(!alive||result==='cancelled')return
      notify(result==='submitted'?'启用内网 IP 指令已提交':'内网 IP 已启用','info')
      emit('submitted')
    }else if(!quote.value){
      const values:Record<string,string>={server_id:server.serverId,resource_type:props.metal?'2':'1'}
      if(action==='ipChange')values.address=address
      else Object.assign(values,{quantity:quantity.value})
      const result=await props.api.quote(...scope,action,values)
      if(alive)quote.value=result
    }else{
      const result=await props.api.purchase(...scope,quote.value.ticket)
      quote.value=undefined
      if(!alive||!result)return
      order.value=result
      if(result.payment==='1')notify(result.reason||'订单支付发起失败，请检查账号余额和订单状态','error')
    }
  }catch(e){if(alive){quote.value=undefined;notify(errorText(e),'error')}}
  finally{busy.value=false}
  if(alive&&order.value&&order.value.payment!=='1')void refresh()
}
function close(){
  if(busy.value)return
  if(order.value)emit('submitted')
  else emit('close')
}
onBeforeUnmount(()=>{alive=false})
</script>
<template>
  <Dialog open :title="order?title+'订单':title" :title-icon="action==='private'?Network:Globe" :busy="busy" @update:open="!$event&&close()">
    <div class="purchase-target">{{server.name}} · {{server.serverId}}<small>{{server.address||'无公网 IP'}} · {{server.region||'洛杉矶'}}</small></div>
    <template v-if="order">
      <dl>
        <dt>订单号</dt><dd>{{order.id}}</dd><dt>订单金额</dt><dd>{{money(order.amount)}}</dd>
        <dt>支付状态</dt><dd>{{orderState(paymentStates,order.payment)}}</dd>
        <dt>订单状态</dt><dd>{{orderState(orderStates,order.status)}}</dd>
        <dt>交付状态</dt><dd>{{orderState(deliveryStates,order.delivery)}}</dd>
      </dl>
      <p v-if="order.reason" class="error">{{order.reason}}</p>
      <p>关闭后将刷新 IP 地址。若仍在交付中，可稍后查看「订单列表」并刷新服务器详情。</p>
    </template>
    <template v-else-if="action==='private'">
      <p>启用后，同一账号、同一机房的实例可通过内网通信。内网 IP 的有效期与实例一致。</p>
      <p>请在临时窗口登录该实例所属的 VMRack 账号。登录后将自动核对实例并提交启用请求，本次登录会话仅用于此次操作。</p>
    </template>
    <template v-else>
      <template v-if="action==='ipChange'">
        <div class="row">待更换地址<b>{{address}}</b></div>
        <p class="warning">{{fixedSettings('ipChange')}}</p>
      </template>
      <template v-else>
        <label class="row">添加数量<Input v-model="quantity" label="IPv4 数量" inputmode="numeric" maxlength="10" :disabled="busy||!!quote"/></label>
        <small v-if="!valid" class="error">请输入有效的正整数。</small>
        <p>新增的公网 IPv4 将绑定到当前{{metal?'裸金属':'云服务器'}}，保留原有 IP 地址。</p>
      </template>
      <p v-if="metal">交付后请在裸金属操作系统内手动更新网络配置。</p>
      <div v-if="quote" class="price" aria-label="报价明细">
        <div v-if="quote.subtotal" class="row">原价<span>{{money(quote.subtotal)}}</span></div>
        <div v-if="Number(quote.discount)>0" class="row">优惠<span>− {{money(quote.discount)}}</span></div>
        <div class="row">预计支付<strong>{{money(quote.total)}}</strong></div>
        <p>从账号余额扣款，实际金额以平台下单时计价为准。</p>
      </div>
    </template>
    <template #footer>
      <Button v-if="order" :disabled="busy" @click="refresh"><RefreshCw/>刷新订单状态</Button>
      <Button :disabled="busy" @click="close">{{order?'关闭':'取消'}}</Button>
      <Button v-if="quote&&action==='ip'" :disabled="busy" @click="quote=undefined">返回修改</Button>
      <Button v-if="!order" :disabled="busy||!valid" variant="primary" @click="submit">{{action==='private'?'登录并启用':quote?'核对并下单':'获取报价'}}</Button>
    </template>
  </Dialog>
</template>
<style scoped>
.purchase-target{padding:13px 15px;border-radius:8px;background:var(--control-background);font-weight:550;overflow-wrap:anywhere;user-select:text}
small,p,dt{font-size:12px;color:var(--muted-foreground);font-weight:400;line-height:1.65}small{display:block;margin-top:4px}p{margin:12px 0 0}
.row{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-top:14px}.row .input{width:110px}
.price{border-top:1px solid var(--toolbar-divider);margin-top:16px}.price strong{color:var(--primary);font-size:17px}
.warning{border-left:3px solid var(--destructive);padding-left:10px;color:var(--foreground)}.error{color:var(--destructive)}
dl{display:grid;grid-template-columns:auto minmax(0,1fr);gap:12px 22px;margin:16px 0 0}dd{margin:0;user-select:text;overflow-wrap:anywhere}
</style>
