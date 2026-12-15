<script setup lang="ts">
import ActionTip from './ui/ActionTip.vue'
import {computed,onBeforeUnmount,onMounted,ref,watch} from 'vue'
import {ArrowDownUp,Copy,ExternalLink,Plus,Trash2} from '@lucide/vue'
import type {MetalDetail,MetalIp,VmrackApi} from '../../../shared/vmrack'
import {displayResourceField} from '../../../shared/vmrackResources'
import Button from './ui/Button.vue'
import Input from './ui/Input.vue'
import Dialog from './ui/Dialog.vue'
import VmrackIpDialog from './VmrackIpDialog.vue'
import {notify} from '../tips'
import {errorText} from './operations/client'

const props=defineProps<{api:VmrackApi;revision:string;account:string;server:MetalDetail;disabled:boolean}>()
const emit=defineEmits<{submitted:[]}>()
const {api,server,revision,account}=props
const scope=[revision,account,server.serverId] as const
const ips=ref<MetalIp[]>([]),busy=ref(false),failed=ref(false),query=ref(''),page=ref(1)
const action=ref<{action:'ip'|'ipChange';address:string}>(),removing=ref<MetalIp>()
const groups={base:'基础 IPv4 地址',extra:'附加 IPv4 地址',unknown:'未分类 IPv4 地址'}
const asc=ref(true),limit=20
const filtered=computed(()=>ips.value.filter(ip=>ip.address.includes(query.value.trim()))
  .sort((a,b)=>a.address.localeCompare(b.address,'en',{numeric:true})*(asc.value?1:-1)))
const pages=computed(()=>Math.max(1,Math.ceil(filtered.value.length/limit)))
const visible=computed(()=>filtered.value.slice((page.value-1)*limit,page.value*limit))
const unknown=computed(()=>ips.value.some(ip=>ip.group==='unknown'))
const active=computed(()=>ips.value.filter(ip=>ip.status==='2').length)
watch([query,asc],()=>{page.value=1})
let alive=true
async function load(login=false){
  if(busy.value)return
  busy.value=true;failed.value=false
  try{
    if(login){
      const result=await api.metalWeb(...scope,{type:'groups'})
      if(result?.type!=='groups')return
      ips.value=result.ips
      if(unknown.value)notify('部分地址未能核实分组，已保留在未分类列表。','info')
    }else ips.value=await api.metalIps(...scope)
    page.value=1
  }catch(e){if(alive){failed.value=!ips.value.length;notify(errorText(e),'error')}}
  finally{busy.value=false}
}
async function remove(){
  const ip=removing.value
  if(!ip||busy.value)return
  busy.value=true
  try{
    const result=await api.metalWeb(...scope,{type:'delete',ipId:ip.id,address:ip.address})
    if(alive&&result?.type==='deleted'){
      notify('删除 IP 指令已提交','info')
      removing.value=undefined;emit('submitted')
    }
  }catch(e){if(alive)notify(errorText(e),'error')}
  finally{busy.value=false}
}
async function copy(value:string){
  try{await navigator.clipboard.writeText(value);notify('IP 地址已复制','success')}
  catch{notify('复制失败，请检查剪贴板权限','error')}
}
async function open(page:'guide'|'ip'){
  try{await api.metalOpen(...scope,page)}catch(e){notify(errorText(e),'error')}
}
onMounted(()=>load())
onBeforeUnmount(()=>{alive=false})
</script>
<template>
  <div class="actions">
    <Input v-model="query" label="搜索 IP 地址" placeholder="搜索 IP 地址"/>
    <Button size="sm" :disabled="busy||!ips.length" @click="copy(ips.map(i=>'&quot;'+i.address+'&quot;').join(' '))"><Copy/>复制当前 IP</Button>
    <Button size="sm" variant="primary" :disabled="disabled||busy||server.status!==1" @click="action={action:'ip',address:''}"><Plus/>添加 IPv4</Button>
  </div>
  <p>添加、更换或删除地址后，请手动更新操作系统的网络配置。<button @click="open('guide')">查看配置指南 <ExternalLink/></button></p>
  <p v-if="server.status!==1">仅运行中的裸金属可添加 IPv4。</p>
  <p v-if="unknown">公开接口未区分部分地址的用途。<button :disabled="busy" @click="load(true)">登录官网核实 IP 分组</button></p>
  <p v-if="failed" role="alert">IP 列表读取失败。<Button size="sm" @click="load()">重试</Button> <button @click="open('ip')">在官网查看 <ExternalLink/></button></p>
  <p v-else-if="busy&&!ips.length" role="status">正在读取 IP 地址…</p>
  <p v-else-if="!filtered.length">{{query?'没有匹配的 IP 地址':'暂无公网 IPv4 地址'}}</p>
  <template v-for="(title,key) in groups" :key="key">
    <article v-if="visible.some(ip=>ip.group===key)">
      <h2>{{title}}</h2>
      <div class="scroll"><table :aria-label="title">
        <thead><tr><th :aria-sort="asc?'ascending':'descending'"><button @click="asc=!asc">IP 地址 <ArrowDownUp/></button></th><th>状态</th><th>到期时间</th><th>操作</th></tr></thead>
        <tbody><tr v-for="ip in visible.filter(i=>i.group===key)" :key="ip.id">
          <td>{{ip.address}} <ActionTip label="复制公网 IP"><button :aria-label="'复制 '+ip.address" @click="copy(ip.address)"><Copy/></button></ActionTip></td>
          <td>{{['未指定','创建中','使用中','更换中'][Number(ip.status)]||'—'}}</td>
          <td>{{displayResourceField('metal','expire_at',ip.expires)}}</td>
          <td>
            <button :aria-label="'更换公网 IP '+ip.address" :disabled="busy||disabled||ip.status!=='2'" @click="action={action:'ipChange',address:ip.address}">更换</button>
            <ActionTip v-if="key==='extra'" :label="active<=1?'需保留一个使用中的公网 IP':'删除附加 IP'"><button :aria-label="'删除 '+ip.address" :disabled="busy||disabled||ip.status!=='2'||active<=1" @click="removing=ip"><Trash2/></button></ActionTip>
          </td>
        </tr></tbody>
      </table></div>
    </article>
  </template>
  <footer v-if="pages>1">共 {{filtered.length}} 项 <Button size="sm" :disabled="page===1" @click="page--">上一页</Button>{{page}} / {{pages}}<Button size="sm" :disabled="page===pages" @click="page++">下一页</Button></footer>
  <VmrackIpDialog v-if="action" metal v-bind="action" :api="api" :server="server" :account="account" :revision="revision" @close="action=undefined" @submitted="action=undefined;emit('submitted')"/>
  <Dialog :open="!!removing" :busy="busy" title="删除附加 IPv4 地址" @update:open="!$event&&(removing=undefined)">
    <strong>{{server.name}} · {{removing?.address}}</strong>
    <p>删除后该地址将失效，使用它的连接会中断。请先更新系统网络配置和 DNS。登录官网核对当前绑定后还需确认删除。</p>
    <template #footer><Button :disabled="busy" @click="removing=undefined">取消</Button><Button variant="destructive" :disabled="busy" @click="remove">登录并核对地址</Button></template>
  </Dialog>
</template>
<style scoped>
.actions,footer{display:flex;align-items:center;flex-wrap:wrap;gap:10px}
.actions .input{width:220px;margin-right:auto}
svg{width:14px;height:14px;vertical-align:middle}
article{background:var(--card);border:1px solid var(--toolbar-divider);border-radius:12px;margin-top:15px;overflow:hidden}
h2{font-size:14px;padding:15px 16px}p,th,footer{font-size:12px;color:var(--muted-foreground)}p{line-height:1.7;margin:10px 0}
.scroll{overflow:auto}table{width:100%;border-collapse:collapse;white-space:nowrap;text-align:left}
th,td{padding:11px 16px;border-top:1px solid var(--toolbar-divider);user-select:text}th{background:var(--control-background);font-weight:500}
td button,p button{color:var(--primary);font-size:12px}td button:hover,p button:hover{text-decoration:underline}
td button+button{color:var(--destructive)}th button{padding:0}footer{margin-top:14px;justify-content:flex-end}
</style>
