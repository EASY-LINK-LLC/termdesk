<script setup lang="ts">
import {metalHardware} from '../../../shared/vmrackMetalHardware'
import {computed,nextTick,onBeforeUnmount,ref,watch} from 'vue'
import {networkNames,type RechargeRecord} from '../../../shared/vmrackRecharge'
import {RotateCw,Server,Eye,EyeOff} from '@lucide/vue'
import {formatVmrackBalance,type VmrackApi,type VmrackConnection} from '../../../shared/vmrack'
import {isServerPurchase,validServerPassword,purchaseNames,purchaseFields,activeFields,catalogFor,fixedSettings,orderState,orderStates,paymentStates,deliveryStates,type PurchaseKind,type Catalog,type CatalogOption,type PurchaseOrder,type PurchaseQuote,type PurchaseField} from '../../../shared/vmrackPurchase'
import Button from './ui/Button.vue'
import Dialog from './ui/Dialog.vue'
import VmrackImagePicker from './VmrackImagePicker.vue'
import VmrackVpsSummary from './VmrackVpsSummary.vue'
import VmrackVpsConfig from './VmrackVpsConfig.vue'
import Input from './ui/Input.vue'
import PasswordVisibilityButton from './ui/PasswordVisibilityButton.vue'
import Select from './ui/Select.vue'
import {notify} from '../tips'
import {errorText} from './operations/client'

const props=defineProps<{account:VmrackConnection;revision:string;api:VmrackApi;showOrders:boolean}>()
const emit=defineEmits<{ordered:[]}>()
const open=ref(false),vpsValid=ref(false),catalogError=ref('')
const kind=ref<PurchaseKind>('vps'),values=ref<Record<string,string>>({})
const quote=ref<PurchaseQuote>(),busy=ref(false),order=ref<PurchaseOrder>(),orderInput=ref(''),orderError=ref(''),looking=ref(false),history=ref<string[]>([])
const choices=ref<Partial<Record<Catalog,CatalogOption[]>>>({}),loadingCatalog=ref(new Set<Catalog>()),imageErrors=ref<Partial<Record<Catalog,string>>>({})
const serverPurchase=computed(()=>isServerPurchase(kind.value))
const productCatalog=computed(()=>kind.value==='metal'?'metalProducts':'vpsProducts')
const imageCatalog=computed(()=>kind.value==='metal'?'metalImages':'vpsImages')
const loginMode=ref<'password'|'key'>('password'),password=ref(''),revealed=ref(false)
function clearPassword(){password.value='';revealed.value=false}
function switchLogin(mode:'password'|'key'){
  if(loginMode.value===mode)return
  clearPassword();updateKey('key_pair_id','');loginMode.value=mode
}
function generatePassword(){
  const chars='ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789'
  let value=''
  do{value=Array.from(crypto.getRandomValues(new Uint8Array(24)),b=>chars[b%chars.length]).join('')}while(!validServerPassword(value))
  password.value=value
}
const passwordInvalid=computed(()=>!!password.value&&!validServerPassword(password.value))
const loginLabel=computed(()=>loginMode.value==='key'?'SSH 密钥':password.value?'自定义密码':'平台生成密码')
const username=computed(()=>{
  if(kind.value==='vps'&&values.value.os_source!=='1')return '以系统盘备份为准'
  const name=choices.value[imageCatalog.value]?.find(o=>o.value===values.value.image_id)?.label??''
  if(/windows/i.test(name))return 'Administrator'
  return /centos|rocky|ubuntu|debian|linux|fedora|alma/i.test(name)?'root':'以系统镜像为准'
})
const vpsTabs={compute:'计算与存储',network:'网络与 IP',system:'系统与登录'} as const
type VpsTab=keyof typeof vpsTabs
const activeTab=ref<VpsTab>('compute'),invalidTab=ref<VpsTab>('compute'),invalidReason=ref('')
const purchaseMain=ref<HTMLElement>()
watch(activeTab,async()=>{await nextTick();if(serverPurchase.value)purchaseMain.value?.scrollTo(0,0)})
function validity(ok:boolean,reason:string,tab:'compute'|'network'){vpsValid.value=ok;invalidTab.value=tab;invalidReason.value=reason}
const summaryProduct=computed(()=>choices.value[productCatalog.value]?.find(p=>p.value===values.value.product_id))
const soldOut=computed(()=>{
  if(kind.value!=='vps')return false
  const p=summaryProduct.value,s=p?.vps
  return !!(p?.soldOut||(s?.lines.length?s.lines:s?.regionalBandwidth)?.find(l=>l.id===values.value.bandwidth_type_id)?.soldOut)
})
watch(soldOut,out=>{if(out)quote.value=undefined})
const summaryRows=computed(()=>{
  const v=values.value,sys=v.os_source==='2'?choices.value.systemBackups?.find(b=>b.value===v.backup_id)?.label??v.backup_id:choices.value[imageCatalog.value]?.find(i=>i.value===v.image_id)?.label
  const extra=v.data_disk_gb?.split(',').reduce((a,b)=>a+Number(b||0),0)
  const net=v.bandwidth_type_id?(choices.value.lines?.find(l=>l.value===v.bandwidth_type_id)?.label||'线路 '+v.bandwidth_type_id):''
  return [...(kind.value==='metal'?[...metalHardware(summaryProduct.value?.metal?.configuration),{name:'基础 IPv4',value:String(summaryProduct.value?.metal?.baseIps??'未提供')}]:[{name:'计算',value:v.cpu+' vCPU / '+v.memory+' GB'},{name:'存储',value:(v.system_disk_gb||'—')+' GB'+(extra?' + '+extra+' GB':'')}]),
    {name:'网络',value:net?(net+' · '+(kind.value==='vps'&&v.billing_mode==='2'?(v.traffic_limit||'—')+(v.traffic_unit==='2'?' TB/月':' GB/月')+' · ':'')+(v.bandwidth||'—')+' Mbps'):'待选择线路'},{name:'系统',value:sys||(v.os_source==='2'?'待选择备份':'待选择镜像')},{name:'登录',value:loginLabel.value}]
})
const keyOptions=computed(()=>loadingCatalog.value.has('keys')||imageErrors.value.keys?[]:choices.value.keys??[])
const keyMenuMessage=computed(()=>loadingCatalog.value.has('keys')?'正在读取密钥…':imageErrors.value.keys?'读取失败，重新打开可重试。':'暂无密钥，可在「SSH 密钥」页导入公钥。')
const selectedKey=computed(()=>choices.value.keys?.find(k=>k.value===values.value.key_pair_id))
const blocker=computed(()=>{
  if(!vpsValid.value)return {tab:invalidTab.value,text:catalogError.value?'规格目录读取失败':!summaryProduct.value?'请先选择可购买规格':invalidReason.value||'请检查规格配置'}
  if((kind.value==='metal'||values.value.os_source==='1')&&!choices.value[imageCatalog.value]?.some(x=>x.value===values.value.image_id))return {tab:'system' as const,text:'请选择系统镜像和版本'}
  if(values.value.os_source==='2'&&!values.value.backup_id)return {tab:'system' as const,text:'请选择系统盘备份'}
  if(loginMode.value==='key'&&loadingCatalog.value.has('keys'))return {tab:'system' as const,text:'正在读取 SSH 密钥…'}
  if(loginMode.value==='key'&&imageErrors.value.keys)return {tab:'system' as const,text:'请打开密钥列表重试'}
  if(passwordInvalid.value||loginMode.value==='key'&&!selectedKey.value)return {tab:'system' as const,text:'请检查登录凭证'}
  return undefined
})
const fields=computed(()=>activeFields(kind.value,values.value))
const accountId=props.account.revision
let alive=true,lookupEpoch=0
const restart='请完全退出并重新启动 TermDesk，以启用 VMRack 购买接口。'
const message=(e:unknown)=>/No handler registered for .*vmrack:/.test(errorText(e))?restart:errorText(e)
function resetForm(){activeTab.value='compute';invalidTab.value='compute';invalidReason.value='';clearPassword();loginMode.value='password';values.value=Object.fromEntries(purchaseFields[kind.value].map(f=>[f.key,f.initial??'']));quote.value=undefined;vpsValid.value=false}
function start(k:PurchaseKind,serverType:'1'|'2'){
  if(open.value||busy.value)return
  kind.value=k;resetForm()
  if(k==='vps')delete choices.value.vpsProducts
  if(k==='ip')values.value.resource_type=serverType
  open.value=true
}
defineExpose({start})
function close(){if(busy.value)return;clearPassword();open.value=false;quote.value=undefined}
const catalog=(f:PurchaseField)=>catalogFor(kind.value,f,values.value)
const catalogs=computed(()=>!open.value?[]:[...new Set(fields.value.map(catalog).filter((v):v is Catalog=>!!v))])
async function loadCatalog(c:Catalog,refresh=false){
  if((!refresh&&choices.value[c])||loadingCatalog.value.has(c))return
  loadingCatalog.value.add(c);delete imageErrors.value[c];if(c===productCatalog.value)catalogError.value=''
  try{if(!props.api.catalog)throw new Error(restart);const result=await props.api.catalog(props.revision,accountId,c);if(!alive)return
    choices.value[c]=result
    if(c==='keys'&&serverPurchase.value&&values.value.key_pair_id&&!result.some(k=>k.value===values.value.key_pair_id))updateKey('key_pair_id','')
  }
  catch(e){
    if(!alive)return
    notify(message(e),'error')
    if(c.endsWith('Images')||c==='keys'||c==='lines')imageErrors.value[c]='可重新读取。'
    if(c===productCatalog.value)catalogError.value='规格目录未加载。'
  }
  finally{loadingCatalog.value.delete(c)}
}
watch(catalogs,cs=>{for(const c of cs)void loadCatalog(c)},{immediate:true})
function refreshNetwork(){
  for(const c of [productCatalog.value,'lines'] as const){delete choices.value[c];void loadCatalog(c)}
}
function refreshImages(){delete choices.value[imageCatalog.value];updateKey('image_id','');void loadCatalog(imageCatalog.value)}
function options(f:PurchaseField){const c=catalog(f);return c?choices.value[c]?.map(o=>({...o,label:o.label===o.value?o.value:o.label+' · '+o.value})):undefined}
const tileKeys=new Set(['product_id','bandwidth_type_id','cpu','memory','system_disk_gb','data_disk_gb','additional_ip_count','billing_mode','traffic_limit','traffic_unit','bandwidth'])
const formFields=computed(()=>fields.value.filter(f=>{
  if(serverPurchase.value)return !tileKeys.has(f.key)&&!['key_pair_id','image_id','os_source','backup_id','tenancy_months'].includes(f.key)
  return true
}))
let configVersion=0
watch([values,password,loginMode],()=>{configVersion++;quote.value=undefined},{deep:true,flush:'sync'})
function updateKey(key:string,v:string){values.value[key]=v}
function update(f:PurchaseField,v:string){
  if(f.key==='resource_type'&&values.value[f.key]!==v)values.value.server_id=''
  updateKey(f.key,v)
}
const ready=computed(()=>(!serverPurchase.value||(vpsValid.value&&!passwordInvalid.value&&(loginMode.value==='password'||keyOptions.value.some(k=>k.value===values.value.key_pair_id))))&&fields.value.every(f=>f.key==='image_id'?choices.value[imageCatalog.value]?.some(o=>o.value===values.value.image_id):f.optional||!!values.value[f.key]?.trim()))
const recharges=ref<RechargeRecord[]>([]),page=ref(0),listBusy=ref(false),listError=ref('')
const summaries=ref<Record<string,PurchaseOrder>>({}),failed=ref<Record<string,string>>({})
let listEpoch=0
const entries=computed(()=>[
  ...history.value.map(id=>({id,topup:undefined as RechargeRecord|undefined})),
  ...recharges.value.map(topup=>({id:topup.id,topup}))
].sort((a,b)=>b.id.length-a.id.length||b.id.localeCompare(a.id)))
const pages=computed(()=>Math.max(1,Math.ceil(entries.value.length/8)))
const visibleOrders=computed(()=>entries.value.slice(page.value*8,page.value*8+8))
async function refreshList(){
  const n=++listEpoch
  listBusy.value=true;listError.value='';failed.value={}
  try{
    const [ids,records]=await Promise.all([props.api.orderHistory(props.revision,accountId),props.api.rechargeHistory(props.revision,accountId)])
    if(!alive||n!==listEpoch)return
    history.value=ids;recharges.value=records;page.value=Math.min(page.value,pages.value-1)
    const rows=visibleOrders.value.filter(r=>!r.topup)
    for(let i=0;i<rows.length;i+=2){
      if(!alive||n!==listEpoch)return
      await Promise.all(rows.slice(i,i+2).map(async({id})=>{
        try{const detail=await props.api.order(props.revision,accountId,id)
          if(alive&&n===listEpoch)summaries.value[id]=detail
        }catch(e){if(alive&&n===listEpoch){notify(message(e),'error');failed.value[id]='可重试'}}
      }))
    }
  }catch(e){if(alive&&n===listEpoch){notify(message(e),'error');listError.value='订单列表未加载，可刷新重试。'}}
  finally{if(alive&&n===listEpoch)listBusy.value=false}
}
function changePage(delta:number){page.value+=delta;void refreshList()}
function describe(f:PurchaseField,v:string|undefined){
  if(!v)return f.key==='key_pair_id'?'平台生成密码':f.key==='server_id'?'暂不挂载':f.key==='data_disk_gb'?'不添加':'—'
  return (f.options??options(f))?.find(o=>o.value===v)?.label??v
}
async function getQuote(){
  if(!ready.value||busy.value||quote.value||soldOut.value)return
  const version=configVersion
  quote.value=undefined;busy.value=true
  try{
    if(!props.api.quote)throw new Error(restart)
    const result=await props.api.quote(props.revision,accountId,kind.value,Object.fromEntries(fields.value.map(f=>[f.key,values.value[f.key]])))
    if(alive&&version===configVersion&&!soldOut.value)quote.value=result
  }catch(e){if(alive&&version===configVersion)notify(message(e),'error')}
  finally{if(alive)busy.value=false}
}
async function lookup(id=orderInput.value.trim()){
  if(!id)return
  const epoch=++lookupEpoch
  orderInput.value=id
  if(order.value?.id!==id)order.value=undefined
  looking.value=true;orderError.value=''
  try{
    if(!props.api.order)throw new Error(restart)
    const result=await props.api.order(props.revision,accountId,id)
    if(alive&&epoch===lookupEpoch){order.value=result;summaries.value[id]=result;delete failed.value[id]}
  }catch(e){if(alive&&epoch===lookupEpoch){notify(message(e),'error');orderError.value='未取得订单状态，可重新查询。'}}
  finally{if(alive&&epoch===lookupEpoch)looking.value=false}
}
async function submit(){
  const q=quote.value
  if(!q||busy.value||soldOut.value)return
  busy.value=true
  try{
    const custom=isServerPurchase(q.kind)&&loginMode.value==='password'&&!!password.value
    if(custom&&!props.api.purchaseWithPassword)throw new Error(restart)
    const result=custom?await props.api.purchaseWithPassword(props.revision,accountId,q.ticket,password.value):await props.api.purchase(props.revision,accountId,q.ticket)
    if(!alive)return
    quote.value=undefined
    if(!result){notify('已取消购买，未下单');return}
    clearPassword();open.value=false
    history.value=[result.id,...history.value.filter(x=>x!==result.id)]
    order.value=result;orderInput.value=result.id;emit('ordered')
    await lookup(result.id)
  }catch(e){if(alive){quote.value=undefined;notify(message(e),'error')}}
  finally{if(alive)busy.value=false}
}
watch(()=>props.showOrders,show=>{
  if(show)void refreshList()
  else{listEpoch++;listBusy.value=false}
},{immediate:true})
onBeforeUnmount(()=>{clearPassword();alive=false;lookupEpoch++})
</script>
<template>
<h1 v-if="showOrders">订单列表</h1>
<Dialog :open="open" wide :busy="busy" :eyebrow="serverPurchase?'VMRACK CLOUD':undefined" :title-icon="serverPurchase?Server:undefined" :title="kind==='vps'?'配置云服务器':kind==='metal'?'配置裸金属服务器':(quote?'核对报价 · ':'购买 · ')+purchaseNames[kind]" :description="serverPurchase?undefined:account.account+' · 洛杉矶'" @update:open="!$event&&close()">
  <div class="vm-purchase-dialog" :class="{'vps-sheet':serverPurchase}">
  <div ref="purchaseMain" class="purchase-main" :class="{'metal-hardware-pane':kind==='metal'&&activeTab==='compute'}">
  <nav v-if="serverPurchase" class="vps-tabs" aria-label="配置分组"><button v-for="(label,tab) in vpsTabs" :key="tab" type="button" :aria-pressed="activeTab===tab" @click="activeTab=tab">{{kind==='metal'&&tab==='compute'?'硬件规格':label}}</button></nav>
  <form v-show="serverPurchase||!quote" :inert="busy" id="vm-purchase-form" @submit.prevent="getQuote">
    <VmrackVpsConfig v-if="open&&serverPurchase" :key="kind" :metal="kind==='metal'" :values="values" :section="activeTab" :products="choices[productCatalog]" :lines="choices.lines" :disabled="busy" :catalog-error="catalogError" :line-error="imageErrors.lines" @refresh-network="refreshNetwork" @valid="validity" @compute="activeTab='compute'" @change="updateKey" @retry="loadCatalog(productCatalog)"/>
    <fieldset v-if="serverPurchase" v-show="activeTab==='system'" class="os-source"><legend class="sr-only">操作系统</legend>
      <div class="section-head"><b aria-hidden="true">操作系统</b>
      <div v-if="kind==='vps'" class="segments" role="group" aria-label="系统来源">
        <Button v-for="source in [{id:'1',name:'镜像'},{id:'2',name:'备份'}]" :key="source.id" size="sm" :variant="values.os_source===source.id?'primary':'ghost'" :aria-pressed="values.os_source===source.id" :disabled="busy" @click="updateKey('os_source',source.id)">{{source.name}}</Button>
      </div>
      </div>
      <template v-if="kind==='metal'||values.os_source==='1'">
        <VmrackImagePicker v-if="choices[imageCatalog]?.length" compact :images="choices[imageCatalog]??[]" :value="values.image_id" :disabled="busy" @select="updateKey('image_id',$event)"/>
        <small v-else-if="loadingCatalog.has(imageCatalog)" role="status">正在读取可用镜像…</small>
        <small v-else-if="imageErrors[imageCatalog]" class="error" role="alert">镜像读取失败。{{imageErrors[imageCatalog]}}</small>
        <small v-else>当前地域暂无适用的公有镜像。</small>
        <Button v-if="!loadingCatalog.has(imageCatalog)&&!choices[imageCatalog]?.length" type="button" size="sm" :disabled="busy" @click="refreshImages">重新读取镜像</Button>
      </template>
      <template v-else>
        <Select v-if="choices.systemBackups?.length" label="系统盘备份" placeholder="选择系统盘备份" :model-value="values.backup_id" :options="choices.systemBackups" :disabled="busy" @update:model-value="updateKey('backup_id',$event)"/>
        <Input v-else label="系统盘备份" placeholder="输入系统盘备份 ID" :model-value="values.backup_id??''" inputmode="numeric" maxlength="20" :disabled="busy" @update:model-value="updateKey('backup_id',$event.trim())"/>
      </template>
    </fieldset>
    <div v-if="formFields.length" class="fields">
    <label v-for="f in formFields" :key="kind+f.key">{{f.label}}
      <Select v-if="f.options" :model-value="values[f.key]" :label="f.label" :options="f.options" :disabled="busy" @update:model-value="update(f,$event)"/>
      <Select v-else-if="options(f)?.length" :model-value="values[f.key]" :label="f.label" :placeholder="'选择'+f.label" :options="f.optional?[{value:'',label:'不指定'},...options(f)!]:options(f)!" :disabled="busy" @update:model-value="update(f,$event)"/>
      <Input v-else :model-value="values[f.key]??''" :label="f.label" :placeholder="f.catalog?'输入平台资源 ID':'输入数值'" inputmode="numeric" maxlength="20" :required="!f.optional" :disabled="busy" @update:model-value="update(f,$event.trim())"/>
    </label></div>
    <fieldset v-if="serverPurchase" v-show="activeTab==='system'" class="login"><legend class="sr-only">登录凭证</legend>
      <div class="section-head"><b aria-hidden="true">登录凭证</b>
      <div class="segments" role="group" aria-label="登录方式"><Button v-for="mode in (['password','key'] as const)" :key="mode" size="sm" :variant="loginMode===mode?'primary':'outline'" :aria-pressed="loginMode===mode" :disabled="busy" @click="switchLogin(mode)">{{mode==='password'?'密码':'SSH 密钥'}}</Button></div>
      </div>
      <div class="login-row"><span>用户名</span><code>{{username}}</code></div>
      <template v-if="loginMode==='password'"><div class="login-row"><span>实例密码</span><div class="password-input"><Input v-model="password" label="实例登录密码" :type="revealed?'text':'password'" maxlength="64" autocomplete="new-password" placeholder="留空由平台生成密码" :disabled="busy"/>
        <PasswordVisibilityButton size="icon-sm" :title="revealed?'隐藏密码':'显示密码'" :aria-label="revealed?'隐藏密码':'显示密码'" :disabled="busy" @click="revealed=!revealed"><component :is="revealed?EyeOff:Eye" aria-hidden="true"/></PasswordVisibilityButton></div><Button size="sm" :disabled="busy" @click="generatePassword">生成随机密码</Button></div>
        <small :class="{error:passwordInvalid}">自定义密码为 8 至 64 位，大小写字母、数字和特殊字符至少包含三类，不含空格。请自行保存。</small>
      </template>
      <template v-else>
        <div class="login-row"><span>SSH 密钥</span>
          <Select :model-value="values.key_pair_id" label="实例 SSH 密钥" :options="keyOptions" :disabled="busy" wide-menu
            @opened="loadCatalog('keys',true)" @update:model-value="updateKey('key_pair_id',$event)">
            <template #value><span class="key-caption">{{selectedKey?.label||'选择当前账号的密钥'}}</span></template>
            <template #empty><small class="key-menu-message" role="status">{{keyMenuMessage}}</small></template>
          </Select>
        </div>
        <small v-if="imageErrors.keys" class="error" role="alert">读取 SSH 密钥失败。{{imageErrors.keys}}</small>
      </template>
    </fieldset>
    <p v-if="!serverPurchase&&fixedSettings(kind)" class="muted">{{fixedSettings(kind)}}</p>
  </form>
  <section v-if="quote&&!serverPurchase" class="review" aria-label="报价明细"><h2>{{purchaseNames[quote.kind]}}报价</h2><p class="muted">{{account.account}} · 洛杉矶</p>
    <dl><template v-for="f in fields" :key="f.key"><dt>{{f.label}}</dt><dd>{{describe(f,quote.values[f.key])}}</dd></template></dl>
    <div class="price"><span v-if="quote.subtotal">原价 {{formatVmrackBalance(quote.subtotal)}}</span><span v-if="quote.discount">优惠 {{formatVmrackBalance(quote.discount)}}</span><strong>预计支付 {{formatVmrackBalance(quote.total)}}</strong></div>
    <p class="muted">使用当前账号余额支付。平台在下单时重新计价，实际金额以订单为准。</p>

  </section></div>
  <VmrackVpsSummary v-if="serverPurchase" :account="account.account" :product="summaryProduct?.label??''" :rows="summaryRows" :period="values.tenancy_months" :quote="quote" :busy="busy" @period="updateKey('tenancy_months',$event)"/>
  </div>
  <template #footer>
    <div v-if="serverPurchase" class="vps-note" role="status" :class="{incomplete:!quote&&!!blocker}"><i aria-hidden="true"/><span>{{quote?'请核对配置和最终报价':blocker?.text||'配置已就绪，可获取报价。'}}</span><button v-if="!quote&&blocker&&blocker.tab!==activeTab" type="button" @click="activeTab=blocker.tab">查看{{blocker.tab==='network'?'网络':blocker.tab==='compute'?'规格':'系统与登录'}} →</button></div>
    <Button :disabled="busy" @click="close">取消</Button>
    <Button v-if="quote&&!serverPurchase" :disabled="busy" @click="quote=undefined">返回修改</Button>
    <Button v-if="soldOut" variant="primary" disabled>已售罄</Button>
    <Button v-else-if="quote" variant="primary" :disabled="busy" @click="submit">核对并下单</Button>
    <Button v-else type="submit" variant="primary" form="vm-purchase-form" :disabled="busy||!ready">获取报价</Button>
  </template>
</Dialog>
<section v-if="showOrders" class="box" aria-label="订单列表">
  <header class="list-head"><p class="muted">当前账号在本工作区取得的购买单和充值单，各保留最近 50 笔。</p><Button size="sm" :disabled="listBusy" @click="refreshList"><RotateCw/>刷新列表</Button></header>
  <p v-if="listError" role="alert" class="error">{{listError}}</p>
  <div v-if="entries.length" class="orders"><table><thead><tr><th>订单号</th><th>类型</th><th>金额</th><th>状态</th></tr></thead>
  <tbody><tr v-for="{id,topup} in visibleOrders" :key="id">
    <td><Button v-if="!topup" size="sm" variant="ghost" @click="lookup(id)">{{id}}</Button><code v-else>{{id}}</code></td>
    <td>{{topup?'USDT 充值':'资源购买'}}</td><td>{{topup?topup.amount+' USDT':summaries[id]?formatVmrackBalance(summaries[id].amount):'—'}}</td>
    <td>{{topup?networkNames[topup.network]+' · 到账未核验':failed[id]?'读取失败 · '+failed[id]:summaries[id]?orderState(orderStates,summaries[id].status):'读取中…'}}</td>
  </tr></tbody></table></div>
  <p v-else-if="listBusy" role="status">正在读取订单…</p><p v-else-if="!listError" class="muted">此账号暂无本地订单记录。</p>
  <div v-if="pages>1" class="list-head"><Button :disabled="!page" @click="changePage(-1)">上一页</Button><span>{{page+1}} / {{pages}}</span><Button :disabled="page+1>=pages" @click="changePage(1)">下一页</Button></div>
  <details><summary>按其他购买订单号查询</summary><form class="lookup" @submit.prevent="lookup()"><label>订单号<Input v-model="orderInput" label="订单号" maxlength="20"/></label><Button :disabled="looking||!orderInput.trim()" type="submit">查询订单</Button></form></details>
  <p v-if="orderError" role="alert" class="error">{{orderError}}</p>
  <div v-if="order" class="receipt"><h2>订单详情</h2><dl>
    <dt>订单号</dt><dd>{{order.id}}</dd><dt>订单金额</dt><dd>{{formatVmrackBalance(order.amount)}}</dd><dt>订单状态</dt><dd>{{orderState(orderStates,order.status)}}</dd>
    <dt>支付发起状态</dt><dd>{{orderState(paymentStates,order.payment)}}</dd><dt>资源交付</dt><dd>{{orderState(deliveryStates,order.delivery)}}</dd>
    <template v-if="order.payment==='1'&&order.reason"><dt>失败原因</dt><dd class="error">{{order.reason}}</dd></template>
    <template v-if="order.resourceIds.length"><dt>资源 ID</dt><dd>{{order.resourceIds.join('、')}}</dd></template>
  </dl><Button size="sm" :disabled="looking" @click="lookup(order.id)"><RotateCw/>刷新订单状态</Button></div>
</section>
</template>
<style scoped>
.os-source{display:grid;gap:10px;min-width:0;border:0;padding:0;margin:14px 0 18px}.os-source legend{font-size:15px;font-weight:600;margin-bottom:8px}.os-source>.button{justify-self:start}.source-tabs{display:inline-flex;justify-self:start;gap:2px;padding:3px;border-radius:7px;background:var(--control-background)}

.login{border:0;margin:16px 0;padding:0;display:grid;gap:8px}.login legend{font-weight:600}.login p{margin:6px 0}.login small{line-height:1.5}.login-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}.login-row :deep(input){width:min(280px,100%)}

.list-head{display:flex;align-items:center;justify-content:space-between;gap:12px}.list-head svg{width:14px;height:14px}.orders{overflow-x:auto}.orders table{width:100%;border-collapse:collapse}.orders td,.orders th{padding:9px 8px;text-align:left;border-bottom:1px solid var(--toolbar-divider)}.orders th{font-weight:500;color:var(--muted-foreground)}details{margin-top:16px}summary{cursor:pointer}

.price,.lookup{display:flex;align-items:center;gap:8px;flex-wrap:wrap}.receipt svg{width:15px;height:15px}
.box{border:1px solid var(--toolbar-divider);background:var(--card);border-radius:12px;padding:18px;margin:16px 0;max-width:920px}
.box h2{font-size:15px;margin:0 0 14px}.fields{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(190px,100%),1fr));gap:12px 16px;margin-bottom:16px}
.box label,.fields label{display:grid;gap:5px;min-width:0}.box label :deep(.input),.fields label :deep(.input){width:100%;min-width:0}
.muted,.price span,dt{color:var(--muted-foreground)}.muted,.error{line-height:1.55}.error{color:var(--destructive);overflow-wrap:anywhere}
dl{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:6px 18px}dd{margin:0;overflow-wrap:anywhere;font-variant-numeric:tabular-nums}
.price,.receipt{border-top:1px solid var(--toolbar-divider);padding-top:15px;margin-top:15px}.price{gap:15px}.price strong{font-size:17px}
.lookup{align-items:end;margin-bottom:14px}.lookup label{flex:1;min-width:150px}
:global(.dialog-content.wide:has(.vm-purchase-dialog)){width:min(820px,calc(100vw - 40px));max-height:calc(100dvh - 56px);display:flex;flex-direction:column}
:global(.dialog-content:has(.vm-purchase-dialog) .dialog-body){min-height:0;overflow:auto}
:global(.dialog-content:has(.vm-purchase-dialog) .dialog-header),:global(.dialog-content:has(.vm-purchase-dialog) .dialog-footer){flex-shrink:0}
.review h2{font-size:16px}.review dl{margin:14px 0}.vm-purchase-dialog>.error{margin-top:12px}

:global(.dialog-content.wide:has(.vps-sheet)){
  width:min(1020px,calc(100vw - 40px));border-radius:18px;
  --vps-side:light-dark(#edf0f4,#202226);--card:light-dark(#fff,#23252a);--dialog-background:var(--card);--dialog-header-background:var(--card);--control-background:light-dark(#f4f5f7,#2b2e34);--toolbar-divider:light-dark(#d5d9de,#40434a);background:var(--card)
}
:global(.dialog-content:has(.vps-sheet) .dialog-body){padding:0;overflow:auto}
:global(.dialog-content:has(.vps-sheet) .dialog-header){padding:21px 25px 19px 86px;min-height:84px;position:relative;border-bottom:1px solid var(--toolbar-divider)}
:global(.dialog-content:has(.vps-sheet) .dialog-title){margin:2px 0 0;font-size:23px;line-height:1.3;letter-spacing:-.5px}
:global(.dialog-content:has(.vps-sheet) .dialog-title>svg){position:absolute;top:21px;left:26px;width:46px;height:46px;padding:10px;border:1px solid #7187a3;border-radius:13px;background:linear-gradient(145deg,#526b90,#314058);color:#eaf2ff}
:global(.dialog-content:has(.vps-sheet) .dialog-eyebrow){font:10px ui-monospace,Menlo,monospace;letter-spacing:1.5px;color:var(--muted-foreground)}
.vps-sheet{display:grid;grid-template-columns:minmax(0,1fr) 284px;height:min(525px,calc(100dvh - 220px));min-height:160px}.vps-sheet .purchase-main{min-width:0;overflow:auto;padding:21px 28px}.vps-tabs{display:inline-flex;flex-flow:row nowrap;align-items:center;gap:3px;padding:3px;margin-bottom:20px;background:var(--vps-side);border:1px solid var(--toolbar-divider);border-radius:8px}.vps-tabs button{width:auto;min-height:29px;white-space:nowrap;padding:4px 14px;color:var(--muted-foreground);border-radius:5px}.vps-tabs button[aria-pressed=true]{background:light-dark(#fff,#494c54);color:var(--foreground);box-shadow:0 1px 3px #0002}
.vps-sheet legend.sr-only{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);padding:0;margin:0}
.vps-sheet .os-source,.vps-sheet .login{min-width:0;margin:0;padding:12px 14px;display:grid;gap:9px;border-radius:10px;border:1px solid var(--toolbar-divider);background:var(--control-background)}
.vps-sheet .login{margin-top:12px}.section-head,.segments,.login-row,.password-input{display:flex;align-items:center}.section-head{justify-content:space-between;gap:8px}.section-head b{font-size:15px}
.segments{gap:2px;padding:2px;border:1px solid var(--toolbar-divider);border-radius:7px;background:var(--vps-side)}.segments :deep(.button){min-height:24px;height:24px;padding:2px 9px;background:transparent;border:0;box-shadow:none;color:var(--muted-foreground)}.segments :deep([aria-pressed=true]){color:var(--foreground);background:light-dark(#fff,#494c54)}
.login-row{gap:8px;min-height:26px}.login-row>span:first-child{width:62px;flex:none;color:var(--muted-foreground)}.password-input{position:relative;flex:1;min-width:135px}.password-input :deep(input){width:100%;height:32px;padding-right:34px}.password-input :deep(button){position:absolute;right:1px;width:30px;height:30px}.password-input svg{width:15px;height:15px}.login-row>.button,.login-row :deep(.termdesk-select-trigger){height:32px}.login-row :deep(.termdesk-select-trigger){width:auto;min-width:150px}.vps-sheet .login small{color:var(--muted-foreground);font-size:12px}.vps-sheet .login small.error{color:var(--destructive)}
.key-menu-message{display:block;padding:8px 10px;color:var(--muted-foreground)}.key-caption{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.login-row :deep(.termdesk-select-trigger){max-width:100%}
.vps-sheet .review h2{margin-top:0}
.vps-note{margin-right:auto;min-width:0;display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:12px;color:var(--muted-foreground)}.vps-note i{width:7px;height:7px;border-radius:50%;background:var(--success)}.vps-note.incomplete i{background:#d4a057}.vps-note button{color:var(--primary)}.vps-note span{overflow-wrap:anywhere}
@media(min-width:741px){
  .metal-hardware-pane,.metal-hardware-pane form{display:flex;flex-direction:column;min-height:0}
  .metal-hardware-pane form,.metal-hardware-pane .vps-config{flex:1;min-height:0}
  .metal-hardware-pane .vps-tabs{flex:none;align-self:flex-start}
}
@media(max-width:900px){.vps-sheet{grid-template-columns:minmax(0,1fr) 236px}.vps-sheet .purchase-main{padding:18px}}
@media(max-width:740px){.vps-sheet{display:block;height:auto;min-height:0}.vps-sheet .purchase-main{overflow:visible;padding:16px}.vps-tabs button{padding:5px 9px}:global(.dialog-content:has(.vps-sheet) .dialog-footer){flex-wrap:wrap}.vps-note{flex-basis:100%}}
</style>
