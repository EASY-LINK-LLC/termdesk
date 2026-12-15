<script setup lang="ts">
import ActionTip from './ui/ActionTip.vue'
import {onBeforeUnmount,onMounted,ref} from 'vue'
import {ArrowLeft,CalendarDays,ChevronRight,Copy,Cpu,ExternalLink,Globe,HardDrive,MapPin,MemoryStick,Network,Pencil,Power,RefreshCw,RotateCcw,Server,SquareTerminal} from '@lucide/vue'
import {serverStates,type VmrackApi,type MetalDetail,type MetalCommand} from '../../../shared/vmrack'
import {displayResourceField,type ResourceRow} from '../../../shared/vmrackResources'
import {notify} from '../tips'
import {errorText} from './operations/client'
import Button from './ui/Button.vue'
import VmrackMetalIps from './VmrackMetalIps.vue'
import VmrackMetalBandwidth from './VmrackMetalBandwidth.vue'
import VmrackReinstallDialog from './VmrackReinstallDialog.vue'
import VmrackRenewalDialog from './VmrackRenewalDialog.vue'
import VmrackServerCommand from './VmrackServerCommand.vue'
import VmrackServerTable from './VmrackServerTable.vue'

const props=defineProps<{api:VmrackApi;revision:string;account:string;row:ResourceRow}>()
const emit=defineEmits<{back:[];updated:[row:ResourceRow]}>()
const {api,revision,account,row}=props
const scope=[revision,account,row.id] as const
const common={api,revision,account}
const tabs={overview:'概览',ip:'IP 地址',logs:'操作日志'}
const tab=ref<keyof typeof tabs>('overview')
const operation=ref<MetalCommand['type']|'renewal'|'reinstall'|'bandwidth'>()
const detail=ref<MetalDetail>(),busy=ref(false),failed=ref(false),line=ref(''),version=ref(0)
const date=(v:string)=>displayResourceField('metal','created_at',v)
const icons=[Cpu,MemoryStick,HardDrive]
let epoch=0
async function load(){
  if(busy.value)return
  const n=++epoch
  failed.value=false;busy.value=true
  try{
    if(!api.metalDetail)throw new Error('请完全退出并重新启动 TermDesk，以启用裸金属管理。')
    const item=await api.metalDetail(...scope)
    if(n!==epoch)return
    if(item.serverId!==row.id)throw new Error('裸金属实例不匹配，请刷新列表')
    detail.value=item;version.value=n
    emit('updated',{id:row.id,values:{...row.values,name:item.name,os:item.os,status:String(item.status),region_name:item.region,
      public_ips:item.addresses.join(', '),expire_at:item.expires,created_at:item.created,bandwidth:item.bandwidth}})
    line.value=''
    if(item.lineId)void api.catalog(revision,account,'lines').then(lines=>{
      if(epoch===n)line.value=lines.find(l=>l.value===item.lineId)?.label||''
    }).catch(()=>{})
  }catch(e){
    if(n===epoch){failed.value=true;detail.value=undefined;notify(errorText(e),'error')}
  }finally{if(n===epoch)busy.value=false}
}
async function open(page:'overview'|'logs'){
  try{await api.metalOpen(...scope,page)}catch(e){notify(errorText(e),'error')}
}
async function copy(address:string){
  try{await navigator.clipboard.writeText(address);notify('公网 IP 已复制','success')}
  catch{notify('复制失败，请检查剪贴板权限','error')}
}
function submitted(){operation.value=undefined;void load()}
onMounted(load)
onBeforeUnmount(()=>{epoch++})
</script>
<template>
  <section class="detail" aria-label="裸金属详情">
    <div class="crumb">
      <button aria-label="返回裸金属列表" @click="emit('back')"><ArrowLeft/>裸金属</button><ChevronRight/>实例详情
      <Button class="refresh" size="sm" variant="ghost" :disabled="busy" @click="load"><RefreshCw/>刷新详情</Button>
    </div>
    <p v-if="failed" class="panel" role="alert">裸金属详情未加载。<Button size="sm" @click="load">重试</Button></p>
    <p v-else-if="!detail" role="status">正在读取裸金属详情…</p>
    <template v-else>
      <header>
        <span class="symbol"><Server/></span>
        <div class="identity">
          <div class="line">
            <h1 :title="detail.name">{{detail.name}}</h1>
            <ActionTip label="修改名称"><Button size="icon-sm" variant="ghost" aria-label="修改名称" :disabled="busy" @click="operation='rename'"><Pencil/></Button></ActionTip>
            <span class="state" :class="{running:detail.status===1}">{{serverStates[detail.status]||'未知状态'}}</span>
          </div>
          <div class="subtitle"><span v-if="detail.spec">{{detail.spec}}</span><span><MapPin/>{{detail.region||'洛杉矶'}}</span><span><CalendarDays/>{{date(detail.created)}}</span></div>
        </div>
        <div class="tools">
          <Button size="sm" :disabled="busy||![1,5].includes(detail.status)" @click="operation=detail.status===5?'start':'stop'"><Power/>{{detail.status===5?'开机':'关机'}}</Button>
          <Button size="sm" :disabled="busy||detail.status!==1" @click="operation='reboot'"><RotateCcw/>重启</Button>
          <ActionTip label="打开 Web 控制台"><Button size="icon-sm" aria-label="打开 Web 控制台" @click="open(tab==='logs'?'logs':'overview')"><SquareTerminal/></Button></ActionTip>
        </div>
      </header>
      <nav aria-label="裸金属详情页签">
        <button v-for="(label,key) in tabs" :key="key" :aria-current="tab===key?'page':undefined" @click="tab=key">{{label}}</button>
      </nav>
      <div v-if="tab==='overview'" class="overview">
        <article class="panel instance">
          <div class="section"><h2>实例信息</h2>
            <dl>
              <div><dt>自动续费</dt><dd>{{detail.autoRenew==null?'—':detail.autoRenew?'已开启':'已关闭'}}
                <button v-if="detail.autoRenew!=null" class="link" :aria-label="detail.autoRenew?'关闭自动续费':'开启自动续费'" :disabled="busy" @click="operation='renew'">{{detail.autoRenew?'关闭':'开启'}}</button>
              </dd></div>
              <div><dt>到期时间</dt><dd>{{date(detail.expires)}}<button class="link" :disabled="busy" @click="operation='renewal'">续费</button></dd></div>
              <div><dt>实例 ID</dt><dd>{{detail.serverId}}</dd></div>
            </dl>
          </div>
          <div class="section"><h2>登录凭证</h2>
            <dl>
              <div><dt>默认用户名</dt><dd>{{!detail.os?'—':/windows/i.test(detail.os)?'Administrator':'root'}}</dd></div>
              <div><dt>密码</dt><dd><button class="link" @click="open('overview')">在 Web 控制台管理<ExternalLink/></button></dd></div>
            </dl>
          </div>
        </article>
        <article class="panel config"><h2>配置信息</h2>
          <dl class="metrics">
            <div v-for="(item,i) in detail.hardware" :key="item.name"><component :is="icons[i]"/><dt>{{item.name}}</dt><dd>{{item.value}}</dd></div>
            <div><Server/><dt>操作系统</dt><dd>{{detail.os||'—'}}</dd></div>
          </dl>
          <button class="link" :disabled="busy||![1,5].includes(detail.status)" @click="operation='reinstall'">更换系统</button>
        </article>
        <article class="panel config"><h2>网络信息</h2>
          <dl class="metrics">
            <div><Globe/><dt>公网 IP</dt><dd>{{detail.address||'未分配'}}
              <ActionTip v-if="detail.address" label="复制公网 IP"><button class="link" aria-label="复制公网 IP" @click="copy(detail.address)"><Copy/></button></ActionTip>
              <button v-if="detail.addresses.length>1" class="link" @click="tab='ip'">全部 {{detail.addresses.length}} 个</button>
            </dd></div>
            <div><Network/><dt>带宽类型</dt><dd>{{line||detail.lineId||'—'}}</dd></div>
            <div><Globe/><dt>流量</dt><dd>不限流量</dd></div>
            <div><RefreshCw/><dt>带宽</dt><dd>{{detail.bandwidth?detail.bandwidth+' Mbps':'—'}}</dd></div>
          </dl>
          <button class="link" :disabled="busy" @click="operation='bandwidth'">升级带宽</button>
        </article>
      </div>
      <VmrackMetalIps v-else-if="tab==='ip'" :key="'ips'+version" v-bind="common" :server="detail" :disabled="busy" @submitted="load"/>
      <VmrackServerTable v-else :key="'logs'+version" v-bind="common" kind="logs" metal :server="detail" :disabled="busy"/>
      <VmrackMetalBandwidth v-if="operation==='bandwidth'" v-bind="common" :server="detail" @close="operation=undefined" @submitted="submitted"/>
      <VmrackRenewalDialog v-else-if="operation==='renewal'" v-bind="common" :target="{resource:'metal',id:detail.serverId,name:detail.name,expires:detail.expires}" @close="operation=undefined" @submitted="submitted"/>
      <VmrackReinstallDialog v-else-if="operation==='reinstall'" v-bind="common" metal :server="detail" @close="operation=undefined" @submitted="submitted"/>
      <VmrackServerCommand v-else-if="operation" v-bind="common" :operation="operation" metal :server="detail" @close="operation=undefined" @submitted="submitted"/>
    </template>
  </section>
</template>
<style scoped src="./vmrackDetail.css"></style>
<style scoped>
.overview{grid-template-columns:repeat(2,minmax(0,1fr))}
@container(max-width:710px){.overview{grid-template-columns:1fr}}
</style>
