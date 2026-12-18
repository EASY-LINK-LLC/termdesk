<script setup lang="ts">
import ActionTip from './ui/ActionTip.vue'
import {metalHardware,otherMetalFields} from '../../../shared/vmrackMetalHardware'
import {computed,ref,watch} from 'vue'
import {TooltipContent,TooltipPortal,TooltipProvider,TooltipRoot,TooltipTrigger} from 'reka-ui'
import {Plus,X} from '@lucide/vue'
import VmrackBandwidthControl from './VmrackBandwidthControl.vue'
import VmrackBandwidth from './VmrackBandwidth.vue'
import {trafficBandwidth,trafficRange} from '../../../shared/vmrackBandwidth'
import Button from './ui/Button.vue'
import {compatibleMemory,type CatalogOption} from '../../../shared/vmrackPurchase'
const props=defineProps<{values:Record<string,string>;metal?:boolean;backupSize?:number;products?:CatalogOption[];lines?:CatalogOption[];disabled:boolean;catalogError:string;lineError?:string;section:'compute'|'network'|'system'}>()
const emit=defineEmits<{change:[key:string,value:string];retry:[];refreshNetwork:[];compute:[];valid:[ok:boolean,reason:string,section:'compute'|'network']}>()
const v=computed(()=>props.values)
function set(key:string,x:string){if(v.value[key]!==x)emit('change',key,x)}
const product=computed(()=>props.products?.find(p=>p.value===v.value.product_id))
const vps=computed(()=>product.value?.vps)
const hardwareRows=computed(()=>(props.metal?props.products??[]:[]).map(p=>({product:p,fields:metalHardware(p.metal?.configuration)})))
const metalSpec=computed(()=>product.value?.metal)
const extraFields=computed(()=>otherMetalFields(metalSpec.value?.configuration??[]))
const spec=computed(()=>props.metal?metalSpec.value:vps.value)
const baseIps=computed(()=>props.metal?metalSpec.value?.baseIps:1)
const ipLimit=computed(()=>spec.value?.maxIps==null||baseIps.value==null?undefined:Math.max(0,spec.value.maxIps-baseIps.value))
const lines=computed(()=>(spec.value?.lines??[]).map(l=>({...l,name:props.lines?.find(o=>o.value===l.id)?.label??('线路 '+l.id),description:props.lines?.find(o=>o.value===l.id)?.description})))

// Regional IDs are distinct even when the display names match.
const regional=computed(()=>!!spec.value&&spec.value.lineConfig!=='invalid'&&spec.value.lines.length===0)
const regionalOptions=computed(()=>{
  const options=props.lines??[]
  if(props.metal)return options
  const allowed=new Set(vps.value?.regionalLineIds)
  return options.filter(l=>allowed.has(l.value))
})
const routeCards=computed(()=>{
  const cards=regional.value?regionalOptions.value.map(r=>{
    const config=vps.value?.regionalBandwidth?.find(l=>l.id===r.value)
    return {id:r.value,name:r.label,description:r.description,disabled:!!config?.disabled,soldOut:config?.soldOut}
  }):lines.value
  if(!props.metal)return cards
  const order=new Map(props.lines?.map(l=>[l.value,l.routeOrder??Infinity]))
  return [...cards].sort((a,b)=>(order.get(a.id)??Infinity)-(order.get(b.id)??Infinity))
})
const routeGrid=ref<HTMLElement|null>(null)
// Keep the floating content in the modal layer, outside the scrolling form.
const routeDialog=computed(()=>routeGrid.value?.closest<HTMLElement>('[role="dialog"]')??undefined)
const tipRoute=ref<string|null>(null)
function toggleRouteTip(id:string,open:boolean){
  if(!open){if(tipRoute.value===id)tipRoute.value=null;return}
  const card=routeGrid.value?.querySelector<HTMLElement>(`[data-route-id="${CSS.escape(id)}"]`)
  const clipped=card&&Array.from(card.querySelectorAll<HTMLElement>('.route-name,.desc')).some(el=>el.scrollWidth>el.clientWidth)
  tipRoute.value=clipped?id:null
}
watch([()=>props.section,product],()=>{tipRoute.value=null})
function chooseRoute(id:string){
  if(id===v.value.bandwidth_type_id)return
  if(regional.value)selectRegional(id)
  else set('bandwidth_type_id',id)
}
const regionalLine=computed(()=>regional.value&&regionalOptions.value.some(l=>l.value===v.value.bandwidth_type_id))
const line=computed(()=>lines.value.find(l=>l.id===v.value.bandwidth_type_id)??(regionalLine.value?vps.value?.regionalBandwidth?.find(l=>l.id===v.value.bandwidth_type_id):undefined))
const defaultRoute=computed(()=>routeCards.value.find(l=>!l.disabled&&!l.soldOut)??routeCards.value.find(l=>!l.disabled||l.soldOut))
watch(regionalOptions,options=>{
  if(regional.value&&!props.metal&&options.length&&!options.some(o=>o.value===v.value.bandwidth_type_id))set('bandwidth_type_id',defaultRoute.value?.id??'')
},{flush:'post',immediate:true})
const networkIssue=computed(()=>{
  if(regional.value){
    if(props.lineError)return '地域线路目录读取失败。'
    if(!props.lines)return '正在读取地域线路…'
    if(!props.lines.length)return '地域目录未返回带宽线路。'
    if(!props.metal&&!vps.value?.regionalLineIds)return '暂时无法确认该机房支持的线路，请刷新线路。'
    if(!regionalOptions.value.length)return '当前规格没有匹配的公网线路。'
    if(!regionalLine.value)return '请选择一条公网线路以获取报价。'
    if(line.value?.disabled)return '该线路暂不可购。'
    if(!line.value&&(!/^[1-9]\d*$/.test(v.value.bandwidth)||!Number.isSafeInteger(Number(v.value.bandwidth))))return '请输入要询价的固定带宽。'
  }else if(!line.value||line.value.disabled){
    if(spec.value?.lineConfig==='invalid')return '产品目录中的线路配置格式异常。'
    return '该规格的线路均暂不可购。'
  }
  return ''
})
function selectRegional(id:string){set('bandwidth_type_id',id);if(!props.metal)set('billing_mode','1');set('bandwidth','')}
const diskMin=computed(()=>Math.max(20,props.backupSize||0,vps.value?.minimumDisk??20))
watch(()=>props.products,products=>{
  if(products&&!products.some(p=>p.value===v.value.product_id&&(!p.disabled||p.soldOut)))set('product_id',(products.find(p=>!p.disabled&&!p.soldOut)??products.find(p=>p.soldOut))?.value??'')
},{immediate:true})
watch(spec,s=>{
  if(!s)return
  if(vps.value&&!vps.value.cpu.includes(v.value.cpu))set('cpu',vps.value.cpu[0]??'')
  if(regional.value)selectRegional(props.metal?'':defaultRoute.value?.id??'')
  else if(!s.lines.some(l=>l.id===v.value.bandwidth_type_id&&(!l.disabled||l.soldOut)))set('bandwidth_type_id',defaultRoute.value?.id??'')
  if(vps.value&&(!v.value.system_disk_gb||Number(v.value.system_disk_gb)<diskMin.value))set('system_disk_gb',String(diskMin.value))
  if(ipLimit.value!==undefined&&Number(v.value.additional_ip_count)>ipLimit.value)set('additional_ip_count','0')
},{immediate:true})
watch(()=>[v.value.cpu,vps.value] as const,([cpu,s])=>{
  if(s&&(!s.memory.includes(v.value.memory)||!compatibleMemory(cpu,v.value.memory)))set('memory',s.memory.find(m=>compatibleMemory(cpu,m))??'')
},{immediate:true})
const disks=computed(()=>v.value.data_disk_gb?v.value.data_disk_gb.split(','):[])
function resizeDisk(i:number,s:string){const list=[...disks.value];list[i]=s;set('data_disk_gb',list.join(','))}
const issue=computed(()=>{
  if(product.value?.soldOut)return '当前机房规格已售罄。'
  if(line.value?.soldOut)return '当前公网线路已售罄。'
  if(!spec.value||product.value?.disabled)return '请选择可购买的规格。'
  if(networkIssue.value)return networkIssue.value
  if(vps.value&&(!vps.value.cpu.includes(v.value.cpu)||!vps.value.memory.includes(v.value.memory)||!compatibleMemory(v.value.cpu,v.value.memory)))return '请选择兼容的 CPU 和内存。'
  const sys=Number(v.value.system_disk_gb),ips=Number(v.value.additional_ip_count),bw=Number(v.value.bandwidth),l=line.value
  if(vps.value&&(!Number.isInteger(sys)||sys<diskMin.value||sys>1024))return '系统盘容量须在 '+diskMin.value+' 至 1024 GB 之间。'
  if(disks.value.some(x=>!/^\d+$/.test(x)||Number(x)<50||Number(x)>32768))return '每块数据盘容量须在 50 至 32768 GB 之间。'
  if(v.value.additional_ip_count===''||!Number.isInteger(ips)||ips<0||(ipLimit.value!==undefined&&ips>ipLimit.value))return '附加 IPv4 数量超出当前规格范围。'
  if(!l)return regionalLine.value&&(props.metal||v.value.billing_mode==='1')?'':'请选择有效的带宽线路。'
  if(v.value.billing_mode==='2'){
    const r=trafficRange(l),expected=trafficBandwidth(l,Number(v.value.traffic_limit)*r.factor)
    if(expected===undefined||bw!==expected)return '请选择当前线路支持的流量额度。'
  }else if(!Number.isSafeInteger(bw)||bw<(l.min||1)||(l.max>0&&bw>l.max))return '公网带宽超出当前线路的范围。'
  if(v.value.billing_mode!=='2'&&l.bandwidthStep&&(bw-(l.min||1))%l.bandwidthStep!==0)return '公网带宽须从 '+(l.min||1)+' Mbps 起，每次增加 '+l.bandwidthStep+' Mbps。'
  return ''
})
watch(issue,s=>emit('valid',!s,s,/线路|带宽|流量|IPv4/.test(s)&&!!spec.value?'network':'compute'),{immediate:true})
</script>
<template>
<div class="vps-config" :class="{'metal-hardware':metal&&section==='compute'}" v-show="section!=='system'">
  <section v-show="section==='compute'">
    <h3>机房规格 <small>洛杉矶</small></h3>
    <div v-if="metal&&hardwareRows.length" class="metal-scroll">
      <table class="metal-products" aria-label="裸金属硬件规格"><thead><tr><th scope="col">名称</th><th scope="col">CPU</th><th scope="col">内存</th><th scope="col">存储</th><th scope="col">基础 IPv4</th></tr></thead>
      <tbody><tr v-for="{product:p,fields} in hardwareRows" :key="p.value" :class="{chosen:v.product_id===p.value,unavailable:p.disabled}" @click="!disabled&&!p.disabled&&set('product_id',p.value)">
        <th scope="row"><button type="button" :disabled="disabled||p.disabled" :aria-pressed="v.product_id===p.value" @click.stop="set('product_id',p.value)">{{p.label}}</button><small v-if="p.disabled">暂不可购</small></th>
        <td v-for="f in fields" :key="f.name">{{f.value}}</td><td>{{p.metal?.baseIps??'未提供'}}</td>
      </tr></tbody></table>
    </div>
    <div v-else-if="!metal" class="tiles"><button v-for="p in products" :key="p.value" type="button" :disabled="disabled||(p.disabled&&!p.soldOut)" :aria-pressed="v.product_id===p.value" @click="set('product_id',p.value)">
      <strong>{{p.label}}</strong> <small v-if="p.soldOut" class="stock-badge">已售罄</small><span class="desc">{{p.disabled&&!p.soldOut?'暂不可购':(p.description||'洛杉矶 · LA')}}</span><i aria-hidden="true"/></button></div>
    <p v-if="catalogError" role="alert">{{catalogError}} <Button size="sm" @click="$emit('retry')">重试目录</Button></p>
    <p v-else-if="!products" role="status">正在读取可购买规格…</p><p v-else-if="!products.length">当前地域暂无可购买规格。</p>
    <template v-if="extraFields.length">
      <h3>其他规格信息</h3><div class="group"><div class="row" v-for="(item,i) in extraFields" :key="i"><b>{{item.name}}</b><span>{{item.value}}</span></div></div>
    </template>
    <template v-if="vps">
      <h3>计算资源</h3><div class="group">
        <div class="row"><b>处理器 · vCPU</b><div class="chips"><button v-for="cpu in vps.cpu" :key="cpu" type="button" :aria-label="cpu+' vCPU'" :disabled="disabled" :aria-pressed="cpu===v.cpu" @click="set('cpu',cpu)">{{cpu}}</button></div></div>
        <div class="row"><b>内存 · GB</b><div class="chips"><button v-for="m in vps.memory" :key="m" type="button" :aria-label="m+' GB'" :disabled="disabled||!compatibleMemory(v.cpu,m)" :aria-pressed="m===v.memory" @click="set('memory',m)">{{m}}</button></div></div>
      </div>
      <h3>磁盘</h3><div class="group"><div class="row"><b>系统盘</b><label class="quantity"><input aria-label="系统盘容量" type="number" :disabled="disabled" :min="diskMin" max="1024" :value="v.system_disk_gb" @input="set('system_disk_gb',($event.target as HTMLInputElement).value)" autocorrect="off" autocapitalize="off" spellcheck="false"/><span>GB</span></label></div>
        <div class="row" v-for="(d,i) in disks" :key="i"><b>数据盘 {{i+1}}</b><div class="inline"><label class="quantity"><input :aria-label="'数据盘 '+(i+1)+' 容量'" type="number" min="50" max="32768" :disabled="disabled" :value="d" @change="resizeDisk(i,($event.target as HTMLInputElement).value||'50')" autocorrect="off" autocapitalize="off" spellcheck="false"/><span>GB</span></label><ActionTip label="移除数据盘"><Button size="icon-sm" variant="ghost" :disabled="disabled" :aria-label="'移除数据盘 '+(i+1)" @click="set('data_disk_gb',disks.filter((_,n)=>n!==i).join(','))"><X/></Button></ActionTip></div></div>
        <div class="row"><b>附加数据盘</b><Button variant="ghost" size="sm" class="link" :disabled="disabled" @click="set('data_disk_gb',[...disks,'50'].join(','))"><Plus/>添加数据盘</Button></div>
      </div>
    </template>
  </section>
  <section v-show="section==='network'">
    <h3>公网线路 <small>{{product?.label}}</small></h3>
    <p v-if="metal&&regional&&regionalOptions.length">请选择公网线路并设置固定带宽。</p>
    <TooltipProvider v-if="routeCards.length && section==='network'" :delay-duration="220" disable-closing-trigger>
      <div ref="routeGrid" class="tiles route-cards">
        <TooltipRoot v-for="r in routeCards" :key="r.id" :open="tipRoute===r.id" @update:open="toggleRouteTip(r.id,$event)">
          <TooltipTrigger as-child>
            <button type="button" :data-route-id="r.id" :disabled="disabled||(r.disabled&&!r.soldOut)" :aria-pressed="r.id===v.bandwidth_type_id" @click="chooseRoute(r.id)">
              <span class="route-heading"><span class="route-name">{{r.name}}</span><small v-if="r.soldOut" class="stock-badge">已售罄</small><small v-else-if="r.disabled">暂不可购</small></span>
              <span class="desc">{{r.description}}</span>
            </button>
          </TooltipTrigger>
          <TooltipPortal :to="routeDialog">
            <TooltipContent class="route-tip" side="top" :side-offset="6" :collision-padding="8" :aria-label="[r.name,r.soldOut?'已售罄':r.disabled?'暂不可购':'',r.description].filter(Boolean).join('，')">
              <strong>{{r.name}}<template v-if="r.soldOut"> · 已售罄</template><template v-else-if="r.disabled"> · 暂不可购</template></strong>
              <span v-if="r.description">{{r.description}}</span>
            </TooltipContent>
          </TooltipPortal>
        </TooltipRoot>
      </div>
    </TooltipProvider>
    <template v-if="regional">
      <fieldset v-if="metal&&regionalLine" class="regional-bandwidth"><legend>固定带宽</legend>
        <VmrackBandwidthControl :key="v.product_id+'-'+v.bandwidth_type_id" :value="v.bandwidth" :min="1" :step="1" :disabled="disabled" @input="set('bandwidth',$event)"/>
      </fieldset>
    </template>
    <p v-if="lineError" role="alert">{{'读取地域线路失败。'+lineError}} <Button size="sm" :disabled="disabled" @click="$emit('refreshNetwork')">重试线路目录</Button></p>
    <p v-if="!spec" role="status">{{catalogError||(!products?'正在读取机房规格…':'请先选择机房规格。')}}</p>
    <p v-else-if="networkIssue&&!lineError" class="warning">{{networkIssue}} <template v-if="!regional||!regionalOptions.length"><Button size="sm" variant="ghost" :disabled="disabled" @click="$emit('refreshNetwork')">刷新线路</Button><Button size="sm" variant="ghost" @click="$emit('compute')">更换机房规格 →</Button></template></p>
    <VmrackBandwidth v-if="line" :key="product?.value+'-'+line.id" :line="line" :fixed-only="metal" :values="values" :disabled="disabled" @change="set"/>
    <p v-if="line?.storefrontTraffic&&line.maxTraffic&&!line.steps.length">未取得该线路的流量档位。可使用固定带宽，或<Button variant="ghost" size="sm" :disabled="disabled" @click="$emit('refreshNetwork')">刷新线路</Button></p>
    <h3>IP 地址</h3><div class="group"><div class="row"><b>基础 IPv4</b><span>{{baseIps==null?'以规格为准':baseIps+' 个'}}</span></div><div class="row"><b>附加公网 IPv4</b><label class="quantity"><input aria-label="附加 IPv4 数量" type="number" min="0" :max="ipLimit" :disabled="disabled||ipLimit===0||!spec" :value="v.additional_ip_count" @input="set('additional_ip_count',($event.target as HTMLInputElement).value)" autocorrect="off" autocapitalize="off" spellcheck="false"/><span>个</span></label></div></div>
    <p>当前购买接口未提供免费分配内网 IP 的选项。</p>
  </section>
</div>
</template>
<style scoped>
.stock-badge{display:inline-block;border-radius:4px;padding:0 5px;background:var(--muted);color:var(--muted-foreground);font-size:11px;line-height:17px;white-space:nowrap}
.regional-bandwidth{min-width:0;margin:16px 0 0;border:0;padding:0}.regional-bandwidth legend{padding:0;margin-bottom:8px;font-weight:600}
.vps-config{font-size:13px}.vps-config h3{margin:22px 0 9px;font-size:15px;font-weight:600}.vps-config h3:first-child{margin-top:0}small,.desc,.vps-config p,.quantity span{font-size:12px;color:var(--muted-foreground)}h3 small{margin-left:7px;font-weight:400}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(160px,100%),1fr));gap:10px}.tiles button,.chips button,.quantity,.group{border:1px solid var(--toolbar-divider);background:var(--control-background);border-radius:8px}.tiles button{position:relative;min-width:0;padding:13px 33px 13px 15px;text-align:left;overflow-wrap:anywhere}.tiles strong{font:600 16px ui-monospace,Menlo,monospace}.desc{display:block;margin-top:4px}.tiles i{position:absolute;top:15px;right:13px;width:13px;height:13px;border:1px solid var(--muted-foreground);border-radius:50%}.tiles [aria-pressed=true] i{border:4px solid var(--primary)}
button[aria-pressed=true]{border-color:var(--primary);background:color-mix(in srgb,var(--primary) 13%,var(--card));color:var(--primary)}.group{padding:0 14px}.row{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;min-height:51px;padding:8px 0}.row+.row{border-top:1px solid var(--toolbar-divider)}.row b{font-weight:500}.chips,.inline,.quantity{display:flex;align-items:center;gap:5px;flex-wrap:wrap}.chips button{min-width:34px;min-height:28px;padding:3px 7px;border-radius:6px;background-color:var(--card)}.chips button[aria-pressed=true]{background:var(--primary-soft)}.quantity{padding:4px 8px;background:var(--card)}.quantity input{width:44px;background:none;color:inherit;border:0;appearance:textfield;font:inherit}.quantity input::-webkit-inner-spin-button,.quantity input::-webkit-outer-spin-button{appearance:none}.link{color:var(--primary)}.link svg,.inline svg{width:14px;height:14px}.warning{border:1px solid var(--toolbar-divider);padding:10px;border-radius:7px}.vps-config .network{margin-top:16px}
.route-cards button{display:grid;grid-template-rows:18px 16px;row-gap:2px;padding:6px 8px}
:global(.route-tip){z-index:2;display:grid;gap:2px;max-width:min(320px,calc(100vw - 16px));padding:7px 10px;border:1px solid var(--popover-border,var(--border));border-radius:7px;background:var(--popover,var(--card));color:var(--popover-foreground,var(--foreground));box-shadow:var(--popover-shadow);font-size:12px;line-height:1.45;overflow-wrap:anywhere}:global(.route-tip strong){font-weight:600}
.route-heading{display:flex;align-items:center;gap:4px;min-width:0}.route-heading small{flex:none}
.route-name,.route-cards .desc{min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.route-name{line-height:18px}.route-cards .desc{margin:0;line-height:16px}
.metal-scroll{min-height:0;overflow:auto;overscroll-behavior:contain;border:1px solid var(--toolbar-divider);border-radius:8px;scroll-padding-top:42px}
@media(min-width:741px){.metal-hardware,.metal-hardware>section{display:flex;flex-direction:column;min-height:0}.metal-hardware>section{flex:1}.metal-hardware>section>:not(.metal-scroll){flex:none}}
@media(max-width:740px){.metal-scroll{max-height:min(45dvh,400px)}}
.metal-products{border-spacing:0;width:100%;table-layout:fixed;text-align:left;font-size:12px}.metal-products th,.metal-products td{text-align:left;padding:9px 7px;overflow-wrap:anywhere}.metal-products thead th{position:sticky;top:0;z-index:1;background:var(--control-background);font-weight:600}.metal-products thead th:nth-child(2){width:29%}.metal-products thead th:last-child{width:12%}.metal-products tbody :is(th,td){border-top:1px solid var(--toolbar-divider)}.metal-products tbody tr{cursor:pointer}.metal-products .chosen{background:var(--primary-soft)}.metal-products .chosen th{box-shadow:inset 3px 0 var(--primary);color:var(--primary)}.metal-products .unavailable{color:var(--muted-foreground);cursor:default}.metal-products th button{font:inherit;text-align:left;overflow-wrap:anywhere;max-width:100%;padding:3px}.metal-products small{display:block}
</style>
