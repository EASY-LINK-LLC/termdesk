<script setup lang="ts">
import {computed,onMounted,onBeforeUnmount,ref} from 'vue'
import type {MetalDetail,MetalWebResult,VmrackApi} from '../../../shared/vmrack'
import Dialog from './ui/Dialog.vue'
import Input from './ui/Input.vue'
import Button from './ui/Button.vue'
import {notify} from '../tips'
import {errorText} from './operations/client'

const props=defineProps<{api:VmrackApi;revision:string;account:string;server:MetalDetail}>()
const emit=defineEmits<{close:[];submitted:[]}>()
const {server,api}=props
const scope=[props.revision,props.account,server.serverId] as const
const busy=ref(false),loading=ref(false),value=ref('')
const limits=ref<{min:number;max:number;step:number}>()
const receipt=ref<Extract<MetalWebResult,{type:'ordered'}>>()
const valid=computed(()=>{
  const l=limits.value,n=Number(value.value)
  return l&&/^[1-9]\d*$/.test(value.value)&&n>=l.min&&n<=l.max&&(n-l.min)%l.step===0
})
let alive=true
async function load(){
  loading.value=true
  try{
    const {min,max,step}=await api.metalLimits(...scope)
    const next=min+Math.max(0,Math.floor((Number(server.bandwidth)-min)/step)+1)*step
    limits.value={min:next,max,step};value.value=String(next)
  }catch(e){if(alive)notify(errorText(e),'error')}
  finally{loading.value=false}
}
function close(){if(receipt.value)emit('submitted');else emit('close')}
async function open(){
  try{await api.metalOpen(...scope,'overview')}catch(e){notify(errorText(e),'error')}
}
async function submit(){
  if(!valid.value||busy.value||receipt.value)return
  busy.value=true
  try{
    const result=await api.metalWeb(...scope,{type:'upgrade',current:server.bandwidth,lineId:server.lineId,bandwidth:value.value})
    if(alive&&result?.type==='ordered'){
      receipt.value=result
      if(result.payment==='1')notify('升级订单支付发起失败，请核对账号余额和订单状态','error')
    }
  }catch(e){if(alive)notify(errorText(e),'error')}
  finally{busy.value=false}
}
onMounted(load)
onBeforeUnmount(()=>{alive=false})
</script>
<template>
  <Dialog open :busy="busy" title="升级带宽" :description="server.name+' · '+server.serverId" @update:open="!$event&&close()">
    <template v-if="receipt">
      <strong>订单号　{{receipt.orderId}}</strong>
      <p>{{receipt.payment==='1'?'支付发起失败。':receipt.payment==='2'?'已发起余额支付。':'支付状态待确认。'}}请在官网核对订单，刷新详情查看实际带宽。</p>
    </template>
    <p v-else-if="loading">正在读取当前线路规格…</p>
    <p v-else-if="!limits">读取带宽规格失败。<Button size="sm" @click="load">重试</Button> <Button size="sm" @click="open">前往官网</Button></p>
    <p v-else-if="limits.min>limits.max">当前线路已达带宽上限。</p>
    <template v-else>
      <div>当前带宽　{{server.bandwidth}} Mbps</div>
      <label>目标带宽（Mbps）<Input v-model="value" label="目标带宽（Mbps）" type="number" :min="String(limits.min)" :max="String(limits.max)" :step="String(limits.step)" :disabled="busy"/></label>
      <small :class="{invalid:!valid}">可选 {{limits.min}} 至 {{limits.max}} Mbps，每次递增 {{limits.step}} Mbps。</small>
      <p>在临时窗口登录该实例所属的 VMRack 账号，获取报价。核对金额并确认后才会从余额扣款。</p>
    </template>
    <template #footer>
      <Button :disabled="busy" @click="close">{{receipt?'关闭':'取消'}}</Button>
      <Button v-if="limits&&limits.min<=limits.max&&!receipt" :disabled="!valid||busy" variant="primary" @click="submit">登录并询价</Button>
    </template>
  </Dialog>
</template>
<style scoped>
label{display:grid;gap:7px;margin:15px 0 5px}p,small{font-size:12px;line-height:1.7;color:var(--muted-foreground)}p{margin:12px 0 0}
.invalid{color:var(--destructive)}strong{user-select:text}
</style>
