<script setup lang="ts">
import {computed,onBeforeUnmount,onMounted,ref} from 'vue'
import {ChevronLeft,ChevronRight,RotateCw,Search} from '@lucide/vue'
import {formatVmrackBalance,type VmrackApi} from '../../../shared/vmrack'
import {deliveryStates,orderState,orderStates,paymentMethods,paymentStates,type PurchaseOrder,type PurchaseOrderPage} from '../../../shared/vmrackPurchase'
import {errorText} from './operations/client'
import Button from './ui/Button.vue'
import Dialog from './ui/Dialog.vue'
import ActionTip from './ui/ActionTip.vue'
import VmrackSearch from './VmrackSearch.vue'
import Select from './ui/Select.vue'

const props=defineProps<{api:VmrackApi;revision:string;account:string;initial?:PurchaseOrder}>()
const {api,revision,account}=props
const loading=ref(false),listError=ref('')
const page=ref(1),limit=ref('20'),result=ref<PurchaseOrderPage>({list:[]})
const sizes=['10','20','50','100'].map(value=>({value,label:value+' 条 / 页'}))
const size=computed(()=>Number(limit.value))
const total=computed(()=>result.value.total)
const pages=computed(()=>total.value===undefined?undefined:Math.max(1,Math.ceil(total.value/size.value)))
const hasNext=computed(()=>pages.value===undefined?result.value.list.length===size.value:page.value<pages.value)
let listEpoch=0,detailEpoch=0
const message=(e:unknown)=>/No handler registered for .*vmrack:/.test(errorText(e))
  ?'请完全退出并重新启动 TermDesk，以启用订单接口。':errorText(e)

async function load(next=page.value){
  const epoch=++listEpoch
  loading.value=true
  listError.value=''
  try{
    if(!api.orders)throw new Error('请完全退出并重新启动 TermDesk，以启用订单接口。')
    const data=await api.orders(revision,account,(next-1)*size.value,size.value)
    if(epoch!==listEpoch)return
    if(!data.list.length&&next>1){
      // The count may shrink between requests, or the API may omit it.
      if(data.total===undefined&&next===page.value+1){
        result.value.total=(next-1)*size.value
        return
      }
      if(data.total===undefined||data.total<=(next-1)*size.value)
        return load(Math.max(1,Math.ceil((data.total??0)/size.value)))
    }
    page.value=next
    result.value=data
  }catch(e){
    if(epoch===listEpoch)listError.value=message(e)
  }finally{if(epoch===listEpoch)loading.value=false}
}
function resize(value:string){
  limit.value=value
  page.value=1
  void load()
}

const query=ref(''),selected=ref<PurchaseOrder>(),detailId=ref(''),looking=ref(false),detailError=ref('')
const invalid=computed(()=>!!query.value.trim()&&!/^[1-9]\d{0,19}$/.test(query.value.trim()))
function close(){
  detailEpoch++
  selected.value=undefined
  detailId.value=''
  looking.value=false
  detailError.value=''
}
function show(row:PurchaseOrder){
  selected.value=row
  detailId.value=row.id
}
async function lookup(id:string){
  if(!id||looking.value)return
  const epoch=++detailEpoch
  detailId.value=id
  detailError.value=''
  looking.value=true
  try{
    const detail=await api.order(revision,account,id)
    if(epoch!==detailEpoch)return
    selected.value=detail
    const index=result.value.list.findIndex(item=>item.id===id)
    if(index>=0)result.value.list[index]=detail
  }catch(e){
    if(epoch===detailEpoch)detailError.value=message(e)
  }finally{if(epoch===detailEpoch)looking.value=false}
}
onMounted(()=>{
  void load()
  if(props.initial){show(props.initial);void lookup(props.initial.id)}
})
onBeforeUnmount(()=>{listEpoch++;detailEpoch++})
</script>

<template>
  <header>
    <h1>订单列表</h1>
    <Button size="sm" :disabled="loading" @click="load()"><RotateCw/>刷新列表</Button>
  </header>
  <section class="orders" aria-label="订单列表">
    <div class="tools">
      <form @submit.prevent="!invalid&&lookup(query.trim())">
        <VmrackSearch v-model="query" label="订单号" placeholder="输入购买订单号" inputmode="numeric" :aria-invalid="invalid"/>
        <Button size="sm" type="submit" :disabled="looking||invalid||!query.trim()"><Search/>查询订单</Button>
        <small v-if="invalid" class="error">请输入 1 至 20 位有效订单号</small>
      </form>
      <span v-if="!loading&&!listError&&total!==undefined">共 {{total}} 笔</span>
    </div>
    <p v-if="loading" class="empty" role="status">正在读取订单…</p>
    <div v-else-if="listError" role="alert" class="empty">
      <p class="error">订单列表读取失败 · {{listError}}</p>
      <Button size="sm" @click="load()">重试</Button>
    </div>
    <template v-else>
      <div v-if="result.list.length" class="scroll">
        <table aria-label="平台订单">
          <thead><tr><th>订单号</th><th>订单金额</th><th>支付方式</th><th>订单状态</th><th>支付发起状态</th><th>资源交付</th></tr></thead>
          <tbody><tr v-for="row in result.list" :key="row.id">
            <td><button class="link" @click="show(row)">{{row.id}}</button></td>
            <td>{{formatVmrackBalance(row.amount)}}</td>
            <td>{{orderState(paymentMethods,row.paymentMethod)}}</td>
            <td><span class="state" :data-status="row.status">{{orderState(orderStates,row.status)}}</span></td>
            <td :class="{error:row.payment==='1'}">{{orderState(paymentStates,row.payment)}}</td>
            <td :class="{error:row.delivery==='2'}">{{orderState(deliveryStates,row.delivery)}}</td>
          </tr></tbody>
        </table>
      </div>
      <p v-else class="empty">此账号暂无平台订单</p>
      <footer v-if="result.list.length">
        <Select :model-value="limit" label="每页行数" :options="sizes" @update:model-value="resize"/>
        <ActionTip label="上一页"><Button size="icon-sm" aria-label="上一页" :disabled="page<=1" @click="load(page-1)"><ChevronLeft/></Button></ActionTip>
        <span>{{page}}{{pages===undefined?'':' / '+pages}}</span>
        <ActionTip label="下一页"><Button size="icon-sm" aria-label="下一页" :disabled="!hasNext" @click="load(page+1)"><ChevronRight/></Button></ActionTip>
      </footer>
    </template>
  </section>
  <Dialog :open="!!detailId" title="订单详情" @update:open="!$event&&close()">
    <div class="receipt">
      <dl>
        <dt>订单号</dt><dd>{{detailId}}</dd>
        <template v-if="selected">
          <dt>订单金额</dt><dd>{{formatVmrackBalance(selected.amount)}}</dd>
          <dt>订单状态</dt><dd>{{orderState(orderStates,selected.status)}}</dd>
          <dt>支付方式</dt><dd>{{orderState(paymentMethods,selected.paymentMethod)}}</dd>
          <dt>支付发起状态</dt><dd>{{orderState(paymentStates,selected.payment)}}</dd>
          <template v-if="selected.payment==='1'&&selected.reason"><dt>失败原因</dt><dd class="error">{{selected.reason}}</dd></template>
          <dt>资源交付</dt><dd>{{orderState(deliveryStates,selected.delivery)}}</dd>
          <template v-if="selected.resourceIds.length"><dt>资源 ID</dt><dd>{{selected.resourceIds.join('、')}}</dd></template>
        </template>
      </dl>
      <p v-if="looking" role="status">正在查询订单…</p>
      <p v-else-if="detailError" role="alert" class="error">订单查询失败 · {{detailError}}</p>
    </div>
    <template #footer><Button size="sm" :disabled="looking" @click="lookup(detailId)"><RotateCw/>刷新订单状态</Button></template>
  </Dialog>
</template>

<style scoped src="./vmrackResourceList.css"></style>
<style scoped>
header,.tools,footer,.empty{display:flex;align-items:center;gap:10px}
header,.tools{justify-content:space-between;flex-wrap:wrap}
header{margin-bottom:16px}
.orders{background:var(--card);border:1px solid var(--toolbar-divider);border-radius:12px;overflow:hidden;font-size:13px}
.tools{padding:14px 16px}footer{padding:12px 16px}
form{display:flex;align-items:center;flex-wrap:wrap;gap:6px 8px;flex:1 1 430px;min-width:0}
form small{flex-basis:100%}form .button,footer :deep([role=combobox]){height:32px;min-height:32px;font-size:12px}
.tools>span,footer,th,dt{font-size:12px;color:var(--muted-foreground)}
.scroll{overflow:auto}
table{width:100%;border-collapse:collapse;text-align:left;white-space:nowrap;font-variant-numeric:tabular-nums}
td,th,footer{border-top:1px solid var(--toolbar-divider)}td,th{padding:14px 16px}
th{background:var(--control-background);font-weight:500;padding-block:10px}
dd{user-select:text}
.state::before{content:'';display:inline-block;width:6px;height:6px;background:var(--muted-foreground);margin-right:7px;border-radius:50%;vertical-align:2px}
.state:is([data-status="5"],[data-status="7"])::before{background:var(--success)}
.state[data-status="6"]::before{background:var(--destructive)}
.state:is([data-status="1"],[data-status="2"])::before{background:var(--primary)}
footer{justify-content:flex-end}footer :deep([role=combobox]){width:116px}
.empty{flex-direction:column;justify-content:center;min-height:170px;padding:24px;color:var(--muted-foreground)}
.error{color:var(--destructive);overflow-wrap:anywhere}
dl{display:grid;grid-template-columns:auto minmax(0,1fr);gap:12px 20px;align-items:baseline;margin:0}
dd{margin:0;overflow-wrap:anywhere;font-variant-numeric:tabular-nums}.receipt p{margin-top:12px}
</style>
