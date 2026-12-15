<script setup lang="ts">
import ActionTip from './ui/ActionTip.vue'
import {computed,onBeforeUnmount,onMounted,ref,watch} from 'vue'
import {ArrowLeft,CalendarDays,ChartArea,ChevronRight,Copy,Cpu,ExternalLink,Globe,HardDrive,Layers,MapPin,MemoryStick,Network,Pencil,Plus,Power,RefreshCw,RotateCcw,Server,SquareTerminal} from '@lucide/vue'
import {serverStates,type VmrackApi,type VmrackDetail,type VmrackServer,type ServerWebPage,type ServerCommand} from '../../../shared/vmrack'
import {displayResourceField,type ResourceRow} from '../../../shared/vmrackResources'
import Button from './ui/Button.vue'
import VmrackVpsAddresses from './VmrackVpsAddresses.vue'
import VmrackIpDialog from './VmrackIpDialog.vue'
import VmrackRenewalDialog from './VmrackRenewalDialog.vue'
import VmrackReinstallDialog from './VmrackReinstallDialog.vue'
import VmrackServerCommand from './VmrackServerCommand.vue'
import VmrackBackups from './VmrackBackups.vue'
import VmrackSnapshots from './VmrackSnapshots.vue'
import VmrackServerTable from './VmrackServerTable.vue'
import {errorText} from './operations/client'
import {notify} from '../tips'

const props=defineProps<{api:VmrackApi;revision:string;account:string;server:VmrackServer}>()
const emit=defineEmits<{back:[];fromBackup:[kind:'disk'|'vps',row:ResourceRow];updated:[server:VmrackServer];buy:[kind:'traffic'|'snapshot'|'backup',server:VmrackDetail]}>()
const tabs={overview:'概览',ip:'IP 地址',disk:'云硬盘',snapshot:'快照',backup:'备份',ssh:'SSH 密钥',logs:'最近操作'}
const tab=ref<keyof typeof tabs>('overview')
const detail=ref<VmrackDetail>(),busy=ref(false),failed=ref(false),os=ref('')
const groups=ref<ResourceRow[]>(),groupFailed=ref(false)
const operation=ref<ServerCommand['type']|'renewal'|'reinstall'>()
const scope=[props.revision,props.account,props.server.serverId] as const
let epoch=0
const loadedVersion=ref(0)
const date=(v:string)=>displayResourceField('disk','created_at',v)
const unit=(v:string,suffix:string)=>v?v+' '+suffix:'—'
const windows=computed(()=>/windows/i.test(os.value))
const quota=computed(()=>{
  const t=detail.value?.traffic
  return !t?.quota?'—':t.quota==='0'?'不限流量':unit(t.quota,t.unit==='2'?'TB':t.unit==='1'?'GB':'（单位未知）')
})
const percent=computed(()=>{
  const t=detail.value?.traffic
  if(!t?.usedGB||!Number(t.quota)||!['1','2'].includes(t.unit))return
  const value=100*Number(t.usedGB)/(Number(t.quota)*(t.unit==='2'?1024:1))
  if(Number.isFinite(value))return Math.max(0,Math.min(100,value))
})
const networkAction=ref<{action:'ip'|'ipChange'|'private';address:string}>()
function changeable(ip:VmrackDetail['ips'][number]){
  return !ip.private&&!ip.address.includes(':')&&(!ip.status||ip.status==='2')
}
const ips=computed(()=>[
  {title:'主公网 IP',items:detail.value?.ips.filter(i=>i.main),type:'main'},
  {title:'附加公网 IP',items:detail.value?.ips.filter(i=>!i.main&&!i.private),type:'extra'},
  {title:'内网 IP',items:detail.value?.ips.filter(i=>i.private),type:'private'}
])
async function loadGroups(n:number){
  groupFailed.value=false
  groups.value=undefined
  try{
    const rows=await props.api.serverRows(...scope,'firewall')
    if(n===epoch)groups.value=rows
  }catch(e){if(n===epoch){groupFailed.value=true;notify(errorText(e),'error')}}
}
async function load(){
  if(busy.value)return
  const n=++epoch
  busy.value=true;failed.value=false
  try{
    if(!props.api.detail)throw new Error('请完全退出并重新启动 TermDesk，以启用服务器详情。')
    const result=await props.api.detail(...scope)
    if(n!==epoch)return
    const {id,serverId,name,address,additionalAddresses,status,imageId}=result
    if(id!==props.server.id||serverId!==scope[2])throw new Error('实例信息不匹配，请刷新列表')
    detail.value=result;loadedVersion.value=n
    emit('updated',{id,serverId,name,address,additionalAddresses,status,imageId,osName:result.os,regionName:result.region})
    void loadGroups(n)
    os.value=result.os
    if(!result.os&&imageId){
      props.api.catalog(scope[0],scope[1],'vpsImages').then(images=>{
        if(n===epoch)os.value=images.find(i=>i.value===imageId)?.label??''
      }).catch(()=>{ /* The image ID remains available for retired or inaccessible images. */ })
    }
  }catch(e){
    if(n===epoch){failed.value=true;detail.value=undefined;notify(errorText(e),'error')}
  }finally{if(n===epoch)busy.value=false}
}
async function web(page:ServerWebPage){
  try{await props.api.serverWeb(...scope,page)}catch(e){notify(errorText(e),'error')}
}
async function copy(address:string){
  try{await navigator.clipboard.writeText(address);notify('IP 地址已复制','success')}
  catch{notify('复制失败，请检查剪贴板权限','error')}
}
watch(windows,v=>{if(v&&tab.value==='ssh')tab.value='overview'})
onMounted(load)
onBeforeUnmount(()=>{epoch++})
</script>

<template>
<section class="detail" aria-label="服务器详情">
  <div class="crumb">
    <button type="button" aria-label="返回云服务器列表" @click="emit('back')"><ArrowLeft/>云服务器</button>
    <ChevronRight/>服务器详情
    <Button class="refresh" size="sm" variant="ghost" :disabled="busy" @click="load"><RefreshCw/>刷新详情</Button>
  </div>
  <header>
    <span class="symbol"><Layers/></span>
    <div class="identity">
      <div class="line">
        <h1 :title="server.name">{{server.name}}</h1>
        <ActionTip label="修改名称"><Button size="icon-sm" variant="ghost" aria-label="修改名称" :disabled="!detail||busy" @click="operation='rename'"><Pencil/></Button></ActionTip>
        <span class="state" :class="{running:server.status===1}">{{serverStates[server.status]||'未知状态'}}</span>
      </div>
      <div class="subtitle"><span><MapPin/>{{detail?.region||'洛杉矶'}}</span><span v-if="detail?.created"><CalendarDays/>{{date(detail.created)}}</span></div>
    </div>
    <div class="tools">
      <ActionTip :label="server.status===5?'开机':'关机'"><Button size="icon-sm" :aria-label="server.status===5?'开机':'关机'" :disabled="!detail||busy||![1,5].includes(server.status)" @click="operation=server.status===5?'start':'stop'"><Power/></Button></ActionTip>
      <ActionTip label="重启"><Button size="icon-sm" aria-label="重启" :disabled="!detail||busy||server.status!==1" @click="operation='reboot'"><RotateCcw/></Button></ActionTip>
      <ActionTip label="在浏览器中打开 VMRack 控制台"><Button size="icon-sm" aria-label="打开 Web 控制台" @click="web('overview')"><SquareTerminal/></Button></ActionTip>
    </div>
  </header>
  <p v-if="failed" class="panel" role="alert">服务器详情未加载。<Button size="sm" @click="load">重试</Button></p>
  <p v-else-if="!detail" role="status">正在读取服务器详情…</p>
  <template v-else>
    <nav aria-label="服务器详情页签">
      <template v-for="(label,key) in tabs" :key="key"><button v-if="key!=='ssh'||!windows" type="button" :aria-current="tab===key?'page':undefined" @click="tab=key">{{label}}</button></template>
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
        <div class="section credentials">
          <div><h2>登录凭证</h2>
          <dl>
            <div><dt>默认用户名</dt><dd>{{!os?'—':windows?'Administrator':'root'}}</dd></div>
            <div><dt>密码</dt><dd><button class="link" @click="web('overview')">在 Web 控制台管理<ExternalLink/></button></dd></div>
          </dl></div>
          <div><h2>防火墙</h2><dl><div><dt>安全组</dt><dd>
              <template v-if="groups">{{groups.map(g=>g.values.name||g.id).join('、')||'未关联'}}<button class="link" :disabled="busy" @click="operation='firewall'">更换</button></template>
              <template v-else-if="groupFailed">读取失败<button class="link" :disabled="busy" @click="loadGroups(epoch)">重试</button></template>
              <template v-else>读取中…</template>
          </dd></div></dl></div>
        </div>
      </article>
      <article class="panel config"><h2>配置信息</h2>
        <dl class="metrics">
          <div><Cpu/><dt>CPU</dt><dd>{{unit(detail.cpu,'vCPU')}}</dd></div>
          <div><MemoryStick/><dt>内存</dt><dd>{{unit(detail.memory,'GB')}}</dd></div>
          <div><HardDrive/><dt>系统盘</dt><dd>{{unit(detail.systemDisk,'GB')}}</dd></div>
          <div><Server/><dt>{{os?'操作系统':'镜像 ID'}}</dt><dd :title="detail.imageId">{{os||detail.imageId||'—'}}</dd></div>
        </dl>
        <button class="link" :disabled="busy" @click="operation='reinstall'">更换系统</button>
      </article>
      <article class="panel network"><h2>网络信息</h2>
        <dl class="metrics">
          <div><Globe/><dt>公网 IP</dt><dd><VmrackVpsAddresses :server="detail" empty="未分配"/></dd></div>
          <div><Network/><dt>带宽类型</dt><dd>{{detail.line||'—'}}</dd></div>
          <div><ChartArea/><dt>流量额度</dt><dd>{{quota}}</dd></div>
          <div><RefreshCw/><dt>带宽</dt><dd :title="'带宽到期时间 '+date(detail.bandwidthExpires)">{{unit(detail.bandwidth,'Mbps')}}</dd></div>
        </dl>
        <div v-if="percent!=null" class="meter"><span :style="{width:percent+'%'}"/></div>
        <div class="line usage">
          <div><span>本周期已用 {{unit(detail.traffic.usedGB,'GB')}}</span><small v-if="detail.traffic.reset">重置时间 {{date(detail.traffic.reset)}}</small></div>
          <Button size="sm" :disabled="busy||detail.traffic.quota==='0'" :title="detail.traffic.quota==='0'?'不限流量的实例无需购买流量包':undefined" @click="emit('buy','traffic',detail)">购买流量包</Button>
        </div>
      </article>
    </div>
    <template v-else-if="tab==='ip'">
      <article v-for="group in ips" :key="group.type" class="panel addresses">
        <div class="line"><h2>{{group.title}}</h2>
          <Button v-if="group.type==='extra'" variant="primary" size="sm" :disabled="busy||detail.status!==1" @click="networkAction={action:'ip',address:''}"><Plus/>添加 IPv4</Button>
          <button v-else-if="group.type==='main'&&group.items?.length" class="link" :disabled="busy||!changeable(group.items[0])" @click="networkAction={action:'ipChange',address:group.items[0].address}">更换公网 IP</button>
          <button v-else-if="group.type==='private'&&!group.items?.length" class="link" :disabled="busy||detail.status!==1" @click="networkAction={action:'private',address:''}">启用内网 IP</button>
          <button v-else-if="group.type==='private'" class="link" @click="web('ip')">管理内网 IP<ExternalLink/></button>
        </div>
        <p v-if="group.type==='extra'&&detail.status!==1">仅运行中的服务器可添加 IPv4。</p>
        <p v-if="group.type==='private'&&!group.items?.length&&detail.status!==1">请先启动服务器，再启用内网 IP。</p>
        <div v-if="group.items?.length" class="scroll">
          <table><thead><tr><th>IP 地址</th><th>网卡</th><th v-if="group.type!=='private'">状态</th><th>到期时间</th><th v-if="group.type==='extra'">操作</th></tr></thead>
            <tbody><tr v-for="ip in group.items" :key="ip.address">
              <td>{{ip.address}} <ActionTip label="复制公网 IP"><button class="link" :aria-label="'复制 '+ip.address" @click="copy(ip.address)"><Copy/></button></ActionTip></td>
              <td>{{ip.nic||'—'}}</td><td v-if="!ip.private">{{ip.status&&['未指定','创建中','使用中','更换中'][Number(ip.status)]||'—'}}</td><td>{{date(ip.expires)}}</td>
              <td v-if="group.type==='extra'"><button class="link" :aria-label="'更换公网 IP '+ip.address" :disabled="busy||!changeable(ip)" @click="networkAction={action:'ipChange',address:ip.address}">更换</button></td>
            </tr></tbody>
          </table>
        </div>
        <p v-else>暂无{{group.title}}</p>
      </article>
    </template>
    <VmrackSnapshots v-else-if="tab==='snapshot'" :key="loadedVersion" :server="detail" :os="os" :servers="[detail]"
      :api="api" :account="account" :revision="revision" :disabled="busy" @create="emit('buy','snapshot',detail)"/>
    <VmrackBackups v-else-if="tab==='backup'" :key="'backups'+loadedVersion" :server="detail" :api="api" :account="account" :revision="revision" :disabled="busy"
      @create="emit('buy','backup',detail)" @from-backup="(kind,row)=>emit('fromBackup',kind,row)"/>
    <VmrackServerTable v-else :key="tab+loadedVersion" :kind="tab" :server="detail" :api="api" :account="account" :revision="revision" :disabled="busy"
      @bind="operation='bind'" @renew-server="operation='renewal'" @disk-submitted="load"/>
    <VmrackIpDialog v-if="networkAction" v-bind="networkAction" :server="detail" :api="api" :account="account" :revision="revision"
      @close="networkAction=undefined" @submitted="networkAction=undefined;load()"/>
    <VmrackRenewalDialog v-if="operation==='renewal'" :target="{resource:'server',id:detail.serverId,name:detail.name,expires:detail.expires}" :api="api" :account="account" :revision="revision"
      @close="operation=undefined" @submitted="operation=undefined;load()"/>
    <VmrackReinstallDialog v-else-if="operation==='reinstall'" :server="detail" :api="api" :account="account" :revision="revision"
      @close="operation=undefined" @submitted="operation=undefined;load()"/>
    <VmrackServerCommand v-else-if="operation" :operation="operation" :server="detail" :api="api" :account="account" :revision="revision"
      @close="operation=undefined" @submitted="operation=undefined;load()"/>
  </template>
</section>
</template>
<style scoped src="./vmrackDetail.css"></style>
