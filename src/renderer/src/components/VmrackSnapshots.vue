<script setup lang="ts">
import ActionTip from './ui/ActionTip.vue'
import {computed,onBeforeUnmount,onMounted,ref,watch} from 'vue'
import {ArrowDownUp,Monitor,Plus,RotateCcw,RotateCw,Search,Trash2} from '@lucide/vue'
import type {VmrackApi,VmrackServer,VmrackDetail} from '../../../shared/vmrack'
import {displayResourceField,type ResourceRow,type SnapshotCommand} from '../../../shared/vmrackResources'
import Button from './ui/Button.vue'
import Dialog from './ui/Dialog.vue'
import Input from './ui/Input.vue'
import Select from './ui/Select.vue'
import HostSystemIcon from './HostSystemIcon.vue'
import {notify} from '../tips'
import {errorText} from './operations/client'

const props=defineProps<{api:VmrackApi;revision:string;account:string;servers:VmrackServer[];server?:VmrackDetail;os?:string;disabled?:boolean}>()
defineEmits<{create:[]}>()
const scope=[props.revision,props.account] as const
const systemDisks=props.server?.disks.filter(d=>d.type==='1')
const snapshots=ref<ResourceRow[]>([]),disks=ref<ResourceRow[]>([])
const images=ref(new Map<string,string>())
const loading=ref(false),saving=ref(false),error=ref(''),warning=ref('')
const busy=computed(()=>loading.value||saving.value||props.disabled)
const details=ref<ResourceRow>(),name=ref('')
const query=ref(''),status=ref('all')
const page=ref(1),size=ref('20'),sort=ref<'created_at'|'expire_at'>('created_at'),asc=ref(false)
const date=(s:string)=>displayResourceField('snapshot','created_at',s)
const states=[{value:'all',label:'全部状态'},...['1','2','3','0'].map(value=>({value,label:displayResourceField('snapshot','status',value)}))]
const sizeOptions=['10','20','50'].map(value=>({value,label:value+' 条 / 页'}))
let alive=true
async function load(){
  if(loading.value)return
  loading.value=true;error.value='';warning.value=''
  try{
    const {api}=props
    if(systemDisks){
      const lists=await Promise.all(systemDisks.map(d=>api.resources(...scope,'snapshot',d.id)))
      snapshots.value=lists.flatMap((rows,i)=>rows.filter(r=>r.values.disk_id===systemDisks[i].id))
    }else{
      const [rows,drives]=await Promise.all([api.resources(...scope,'snapshot'),api.resources(...scope,'disk').catch(()=>null)])
      if(!alive)return
      snapshots.value=rows
      disks.value=drives??[]
      if(!drives)warning.value='来源硬盘未加载，无法核对实例或回滚。请刷新重试。'
      if(rows.length&&props.servers.some(s=>!s.osName&&s.imageId)){
        const list=await api.catalog(...scope,'vpsImages').catch(()=>[])
        images.value=new Map(list.map(i=>[i.value,i.label]))
      }
    }
  }catch(e){if(alive)error.value=errorText(e)}
  finally{loading.value=false}
}
const entries=computed(()=>{
  const byDisk=new Map(disks.value.map(r=>[r.id,r.values]))
  const byServer=new Map(props.servers.map(s=>[s.serverId,s]))
  return snapshots.value.map(row=>{
    const v=row.values,disk=byDisk.get(v.disk_id)
    const serverId=props.server?.serverId||disk?.server_id||''
    const server=props.server||byServer.get(serverId)
    const instance=server?.name||(serverId&&serverId!=='0'?serverId:'—')
    const os=props.os||server?.osName||images.value.get(server?.imageId||'')||''
    const regionName=props.server?.region||server?.regionName
    const region=!regionName||regionName==='Los Angeles'?'洛杉矶':regionName
    const expired=Number(v.expire_at)>0&&Number(v.expire_at)*1000<=Date.now()
    const available=v.status==='1'&&!!v.disk_id&&!expired
    const canRollback=available&&!!serverId&&serverId!=='0'&&(!!props.server||disk?.disk_type==='1'&&disk.status==='4')
    const state=expired?'已过期':displayResourceField('snapshot','status',v.status)
    return {row,serverId,instance,region,os,available,canRollback,state,expired}
  })
})
const filtered=computed(()=>{
  const q=query.value.trim().toLowerCase()
  const result=entries.value.filter(({row,instance,serverId,expired})=>{
    const v=row.values
    return (!q||[row.id,v.name,v.disk_id,serverId,instance].some(s=>s?.toLowerCase().includes(q)))&&
      (status.value==='all'||(expired?'expired':v.status)===status.value)
  })
  return result.sort((a,b)=>(Number(a.row.values[sort.value]||0)-Number(b.row.values[sort.value]||0))*(asc.value?1:-1))
})
const pages=computed(()=>Math.max(1,Math.ceil(filtered.value.length/Number(size.value))))
const visible=computed(()=>filtered.value.slice((page.value-1)*Number(size.value),page.value*Number(size.value)))
watch([query,status,size,sort,asc],()=>{page.value=1})
watch(pages,n=>{page.value=Math.min(n,page.value)})
function order(key:typeof sort.value){
  asc.value=sort.value===key?!asc.value:false
  sort.value=key
}
function show(row:ResourceRow){details.value=row;name.value=row.values.name||''}
async function rename(){
  const row=details.value,value=name.value.trim()
  if(!row||!value||value===row.values.name||busy.value)return
  saving.value=true
  try{
    await props.api.editResource(...scope,'snapshot',row.id,{value})
    if(!alive)return
    details.value=undefined
    notify('重命名指令已提交')
    await load()
  }catch(e){if(alive)notify(errorText(e),'error')}
  finally{saving.value=false}
}
async function run(id:string,command:SnapshotCommand){
  if(busy.value)return
  saving.value=true
  try{
    const submitted=await props.api.snapshotCommand(...scope,id,command)
    if(!submitted||!alive)return
    notify(command.type==='rollback'?'快照回滚指令已提交':'快照删除指令已提交','info')
    await load()
  }catch(e){if(alive)notify(errorText(e),'error')}
  finally{saving.value=false}
}
onMounted(load)
onBeforeUnmount(()=>{alive=false})
</script>
<template>
<section class="snapshots" aria-label="快照管理">
  <header>
    <h1 v-if="!server">快照</h1>
    <span v-else-if="!systemDisks?.length">未找到可用的系统盘。</span>
    <Button size="sm" variant="primary" :disabled="busy||systemDisks?.length===0" @click="$emit('create')"><Plus/>创建快照</Button>
    <Button size="sm" :disabled="busy" @click="load"><RotateCw/>刷新列表</Button>
  </header>
  <div class="box">
    <div class="filters">
      <Select v-model="status" label="快照状态" :options="[...states,{value:'expired',label:'已过期'}]"/>
      <label><Search/><input v-model="query" type="search" placeholder="搜索实例、快照或 ID" aria-label="搜索实例、快照或 ID" autocorrect="off" autocapitalize="off" spellcheck="false"/></label>
      <button v-if="query||status!=='all'" class="link" @click="query='';status='all'">重置</button>
    </div>
    <p v-if="warning" class="warning" role="alert">{{warning}}</p>
    <p v-if="loading" class="empty" role="status">正在读取快照…</p>
    <p v-else-if="error" class="empty" role="alert">{{error}} <Button size="sm" @click="load">重试</Button></p>
    <p v-else-if="!visible.length" class="empty">{{entries.length?'没有匹配的快照':'暂无快照'}}</p>
    <div v-else class="scroll">
      <table aria-label="快照列表">
        <thead><tr>
          <th :aria-sort="sort==='created_at'?(asc?'ascending':'descending'):undefined"><button @click="order('created_at')">快照时间<ArrowDownUp/></button></th>
          <th title="当前实例的操作系统">操作系统</th><th>区域</th><th>实例</th><th>状态</th>
          <th :aria-sort="sort==='expire_at'?(asc?'ascending':'descending'):undefined"><button @click="order('expire_at')">到期时间<ArrowDownUp/></button></th>
          <th class="action-column">操作</th>
        </tr></thead>
        <tbody><tr v-for="item in visible" :key="item.row.id">
          <td><time>{{date(item.row.values.created_at)}}</time><button class="link" @click="show(item.row)">{{item.row.values.name||item.row.id}}</button></td>
          <td><div v-if="item.os" class="os" :title="'当前实例系统 · '+item.os"><Monitor v-if="/windows/i.test(item.os)" :size="18"/><HostSystemIcon v-else :tags="item.os.split(' ')"/>{{item.os}}</div><template v-else>—</template></td>
          <td>{{item.region}}</td><td>{{item.instance}}</td>
          <td><span class="status" :class="{available:item.available}">{{item.state}}</span></td>
          <td><time>{{date(item.row.values.expire_at)}}</time></td>
          <td><div class="actions">
            <ActionTip :label="item.canRollback?'回滚快照':'回滚快照需快照可用且仍关联原系统盘'"><Button size="icon-sm" variant="ghost" :aria-label="'回滚快照 '+(item.row.values.name||item.row.id)" :disabled="busy||!item.canRollback"
              @click="run(item.row.id,{type:'rollback',diskId:item.row.values.disk_id,serverId:item.serverId})"><RotateCcw/></Button></ActionTip>
            <ActionTip label="删除快照"><Button size="icon-sm" variant="ghost" :aria-label="'删除快照 '+(item.row.values.name||item.row.id)" :disabled="busy||!item.available"
              @click="run(item.row.id,{type:'delete',diskId:item.row.values.disk_id})"><Trash2/></Button></ActionTip>
          </div></td>
        </tr></tbody>
      </table>
    </div>
  </div>
  <footer v-if="!loading&&!error&&filtered.length">
    共 {{filtered.length}} 条
    <Select v-model="size" label="每页条数" :options="sizeOptions"/>
    <Button size="sm" :disabled="page<=1" @click="page--">上一页</Button>{{page}} / {{pages}}
    <Button size="sm" :disabled="page>=pages" @click="page++">下一页</Button>
  </footer>
</section>
<Dialog :open="!!details" :busy="saving" title="快照详情" @update:open="!$event&&(details=undefined)">
  <form v-if="details" id="vm-snapshot" @submit.prevent="rename">
    <label>快照名称<Input v-model="name" label="快照名称" :disabled="saving" required/></label>
    <dl>
      <dt>快照 ID</dt><dd>{{details.id}}</dd><dt>来源硬盘 ID</dt><dd>{{details.values.disk_id||'—'}}</dd>
      <dt>容量</dt><dd>{{details.values.size_gb?details.values.size_gb+' GB':'—'}}</dd>
      <dt>快照时间</dt><dd>{{date(details.values.created_at)}}</dd><dt>到期时间</dt><dd>{{date(details.values.expire_at)}}</dd>
    </dl>
  </form>
  <template #footer><Button :disabled="saving" @click="details=undefined">取消</Button>
    <Button type="submit" form="vm-snapshot" variant="primary" :disabled="busy||!name.trim()||name.trim()===details?.values.name">保存修改</Button>
  </template>
</Dialog>
</template>
<style scoped src="./vmrackResourceList.css"></style>
<style scoped>
header,.filters,.filters label,th button,.os,footer{display:flex;align-items:center;gap:8px}
header,footer{justify-content:flex-end;flex-wrap:wrap}header{margin-bottom:16px}.snapshots header h1,.snapshots header span{margin-right:auto}
header svg,th svg,.filters svg{width:15px;height:15px;flex:none}
.box{background:var(--card);border:1px solid var(--toolbar-divider);border-radius:12px;overflow:hidden}
.filters{padding:12px 14px;flex-wrap:wrap}.filters,footer,.empty,header span,dt{font-size:12px;color:var(--muted-foreground)}
.filters :deep(.input),footer :deep(.input){height:32px;font-size:12px;width:112px}
.filters label{background:var(--control-background);border-radius:6px;padding:0 10px;height:32px;flex:1 1 160px;max-width:250px}
.filters input[type=search]{background:none;border:none;font:inherit;color:var(--foreground);min-width:0;width:100%;outline:none}
.filters label:focus-within{outline:2px solid var(--primary)}
.scroll{overflow:auto}table{border-collapse:collapse;width:100%;text-align:left;font-size:13px}
th,td{padding:11px 10px;border-top:1px solid var(--toolbar-divider)}th{font-size:12px;font-weight:500;background:var(--control-background);color:var(--muted-foreground);white-space:nowrap}
th button{padding:0;gap:5px}th[aria-sort]{color:var(--primary)}
td{overflow-wrap:anywhere;min-width:86px;user-select:text}time,.status{white-space:nowrap;font-variant-numeric:tabular-nums}
td:first-child,td:nth-last-child(-n+3){width:1%;min-width:0}
.filters .link{color:var(--primary)}.filters .link:hover{text-decoration:underline}td .link{display:block;font-size:12px;margin-top:4px}
.os :deep(.system-icon),.os :deep(img),.os :deep(svg){width:19px;height:19px;flex:none;padding:0;background:none}
.status::before{content:'';display:inline-block;background:var(--muted-foreground);height:7px;width:7px;border-radius:50%;margin-right:6px}.available::before{background:var(--success)}
.actions .button:last-child:hover{color:var(--destructive)}
.empty{text-align:center;padding:28px 12px}.warning{color:var(--destructive);font-size:12px;padding:0 14px}footer{margin-top:14px}
form label{display:grid;gap:7px}dl{display:grid;grid-template-columns:auto 1fr;gap:10px 22px;margin-top:20px}dd{margin:0;overflow-wrap:anywhere;user-select:text}
</style>
