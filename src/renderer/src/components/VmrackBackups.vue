<script setup lang="ts">
import ActionTip from './ui/ActionTip.vue'
import {computed,onBeforeUnmount,onMounted,ref,watch} from 'vue'
import {Archive,ArrowDownUp,CalendarClock,ChevronLeft,ChevronRight,Ellipsis,HardDrive,History,Pencil,Plus,RefreshCw,Server,Trash2} from '@lucide/vue'
import type {VmrackApi,VmrackDetail} from '../../../shared/vmrack'
import {backupActions,validDays,type BackupCommand} from '../../../shared/vmrackBackup'
import {displayResourceField as field,type ResourceRow} from '../../../shared/vmrackResources'
import {notify} from '../tips'
import {errorText} from './operations/client'
import Button from './ui/Button.vue'
import Dialog from './ui/Dialog.vue'
import DropdownMenu from './ui/DropdownMenu.vue'
import Input from './ui/Input.vue'
import Select from './ui/Select.vue'

const props=defineProps<{api:VmrackApi;revision:string;account:string;server?:VmrackDetail;disabled?:boolean}>()
const emit=defineEmits<{create:[];fromBackup:[kind:'vps'|'disk',row:ResourceRow]}>()
const {api,revision,account,server}=props
const rows=ref<ResourceRow[]>([]),loading=ref(false),failed=ref(false),saving=ref(false)
const busy=computed(()=>props.disabled||loading.value||saving.value)
const query=ref(''),key=ref('disk_name'),status=ref('')
const page=ref(1),limit=ref('20'),sort=ref('created_at'),ascending=ref(false)
const statuses=[{value:'',label:'全部状态'},...['可用','创建中','恢复中','已过期'].map((label,i)=>({label,value:String(i+1)}))]
const searches=[{value:'disk_name',label:'磁盘名称'},{value:'instance_name',label:'实例名称'},{value:'remark',label:'备注'},{value:'id',label:'备份 ID'}]
const date=(v:string)=>field('backup','created_at',v)
const disk=(row:ResourceRow)=>row.values.disk_name||row.values.disk_id||'未知磁盘'
const filtered=computed(()=>{
  const term=query.value.trim().toLowerCase()
  return rows.value.filter(({id,values:v})=>{
    return (!status.value||v.status===status.value)&&
      (!term||(key.value==='id'?id:v[key.value]||'').toLowerCase().includes(term))
  }).sort((a,b)=>(Number(a.values[sort.value])-Number(b.values[sort.value]))*(ascending.value?1:-1))
})
const pages=computed(()=>Math.max(1,Math.ceil(filtered.value.length/Number(limit.value))))
const visible=computed(()=>filtered.value.slice((page.value-1)*Number(limit.value),page.value*Number(limit.value)))
watch([query,key,status,limit,sort,ascending],()=>{page.value=1})
watch(pages,n=>{page.value=Math.min(n,page.value)})
function orderBy(name:string){ascending.value=sort.value===name?!ascending.value:false;sort.value=name}
function reset(){query.value='';status.value=''}
const modal=ref<{row:ResourceRow;type:'remark'|'renew'|'detail'}>()
const days=ref('30'),remark=ref(''),receipt=ref<{id:string;payment?:string}>()
const remarkLength=computed(()=>[...remark.value.trim()].length)
let alive=true
async function load(){
  if(loading.value)return
  loading.value=true;failed.value=false
  try{
    const data=server?await api.serverRows(revision,account,server.serverId,'backup'):await api.resources(revision,account,'backup')
    if(alive)rows.value=data
  }catch(e){if(alive){failed.value=true;notify(errorText(e),'error')}}
  finally{loading.value=false}
}
function recovery(row:ResourceRow){
  const can=backupActions(row)
  return [
    {id:'restore',label:'恢复到源磁盘',icon:History,disabled:!can.restore,reason:'需要可用备份和使用中或待挂载的源盘'},
    {id:'disk',label:'创建新云硬盘',icon:HardDrive,disabled:!can.disk},
    {id:'vps',label:'创建新云服务器',icon:Server,disabled:!can.vps,reason:'仅可用的系统盘备份支持创建实例'}
  ]
}
function choose(row:ResourceRow,action:string){
  if(busy.value)return
  if(action==='disk'||action==='vps'){
    if(backupActions(row)[action])emit('fromBackup',action,row)
  }else if(action==='restore'||action==='delete'){
    if(backupActions(row)[action])void command(row,action)
  }else if(action==='renew'||action==='remark'||action==='detail'){
    days.value='30';remark.value=row.values.remark;receipt.value=undefined
    modal.value={row,type:action}
  }
}
async function command(row:ResourceRow,type:BackupCommand['type']|'remark'){
  if(busy.value)return
  saving.value=true
  try{
    if(type==='remark'){
      if(remarkLength.value>20)return
      await api.editResource(revision,account,'backup',row.id,{value:remark.value.trim()})
      if(!alive)return
      modal.value=undefined
      notify('备份备注已更新')
    }else{
      if(type==='renew'&&!validDays(days.value))return
      const v=row.values
      const target={diskId:v.disk_id,serverId:v.server_id,createdAt:v.created_at,expires:v.expired_at}
      const result=await api.backupCommand(revision,account,row.id,type==='renew'?{...target,type,days:days.value}:{...target,type})
      if(!alive||!result.submitted)return
      if(result.orderId){
        receipt.value={id:result.orderId,payment:result.payment}
        if(result.payment==='1')notify('续费支付发起失败，请在官网核对余额和订单状态','error')
      }else notify(type==='restore'?'备份恢复指令已提交':'备份删除指令已提交','info')
    }
    await load()
  }catch(e){if(alive)notify(errorText(e),'error')}
  finally{saving.value=false}
}
onMounted(load)
onBeforeUnmount(()=>{alive=false})
</script>
<template>
<section class="backups">
  <header>
    <div><h2 v-if="server">备份</h2><h1 v-else>备份</h1>
      <p>{{server&&!server.disks.length?'未找到可用的云硬盘。':'可恢复到源磁盘或创建新云硬盘。系统盘备份还可用于创建云服务器。'}}</p>
    </div>
    <div class="actions">
      <Button size="sm" variant="primary" :disabled="busy||!!server&&!server.disks.length" @click="emit('create')"><Plus/>创建备份</Button>
      <Button size="sm" :disabled="busy" @click="load"><RefreshCw/>刷新列表</Button>
    </div>
  </header>
  <div class="box">
    <div class="filters">
      <Select v-model="status" label="备份状态" :options="statuses"/>
      <div class="backup-search"><Select v-model="key" label="搜索字段" :options="searches"/><Input v-model="query" label="搜索备份" placeholder="输入关键词"/></div>
      <Button size="sm" variant="ghost" :disabled="!status&&!query" @click="reset">重置</Button>
    </div>
    <p v-if="loading" role="status" class="empty">正在读取备份…</p>
    <p v-else-if="failed" class="empty">备份列表读取失败<Button size="sm" @click="load">重试</Button></p>
    <p v-else-if="!visible.length" class="empty"><Archive/>{{rows.length?'没有匹配的备份':'暂无备份'}}</p>
    <template v-else>
      <div class="scroll">
        <table aria-label="备份">
          <thead><tr>
            <th :aria-sort="sort==='created_at'?(ascending?'ascending':'descending'):undefined"><button @click="orderBy('created_at')">备份时间<ArrowDownUp/></button></th>
            <th>磁盘名称</th><th v-if="!server">区域</th><th v-if="!server">实例</th>
            <th :aria-sort="sort==='expired_at'?(ascending?'ascending':'descending'):undefined"><button @click="orderBy('expired_at')">到期时间<ArrowDownUp/></button></th>
            <th>磁盘状态</th><th>备份状态</th><th class="action-column">操作</th>
          </tr></thead>
          <tbody><tr v-for="row in visible" :key="row.id">
            <td><button class="link" :title="'备份 ID '+row.id" @click="choose(row,'detail')">{{date(row.values.created_at)}}</button>
              <small v-if="row.values.remark" :title="row.values.remark">{{row.values.remark}}</small></td>
            <td><strong :title="disk(row)">{{disk(row)}}</strong><small>{{field('disk','disk_type',row.values.disk_type)}} · {{row.values.size_gb||'—'}} GB</small></td>
            <td v-if="!server"><span class="name" :title="row.values.region_name">{{row.values.region_name||'—'}}</span></td>
            <td v-if="!server"><span class="name" :title="row.values.instance_name">{{row.values.instance_name||'—'}}</span></td>
            <td>{{date(row.values.expired_at)}}</td>
            <td>{{field('disk','status',row.values.disk_status)}}</td>
            <td><span class="state" :data-status="row.values.status">{{field('backup','status',row.values.status)}}</span></td>
            <td><div class="actions">
              <ActionTip label="恢复备份"><span class="menu-trigger"><DropdownMenu :items="recovery(row)" @select="choose(row,$event)"><Button size="icon-sm" variant="ghost" :disabled="busy" :aria-label="'恢复备份 '+disk(row)"><History/></Button></DropdownMenu></span></ActionTip>
              <ActionTip label="续费备份"><Button size="icon-sm" variant="ghost" :disabled="busy" :aria-label="'续费备份 '+disk(row)" @click="choose(row,'renew')"><CalendarClock/></Button></ActionTip>
              <ActionTip label="更多操作"><span class="menu-trigger"><DropdownMenu :items="[{id:'remark',label:row.values.remark?'修改备注':'添加备注',icon:Pencil},{id:'delete',label:'删除备份',icon:Trash2,danger:true,disabled:!backupActions(row).delete}]" @select="choose(row,$event)">
                <Button size="icon-sm" variant="ghost" :disabled="busy" :aria-label="'更多操作 '+disk(row)"><Ellipsis/></Button>
              </DropdownMenu></span></ActionTip>
            </div></td>
          </tr></tbody>
        </table>
      </div>
      <footer>共 {{filtered.length}} 项<Select v-model="limit" label="每页行数" :options="['10','20','50','100'].map(value=>({value,label:value+' 条 / 页'}))"/>
        <ActionTip label="上一页"><Button size="icon-sm" aria-label="上一页" :disabled="page===1" @click="page--"><ChevronLeft/></Button></ActionTip>{{page}} / {{pages}}
        <ActionTip label="下一页"><Button size="icon-sm" aria-label="下一页" :disabled="page===pages" @click="page++"><ChevronRight/></Button></ActionTip>
      </footer>
    </template>
  </div>
  <Dialog v-if="modal" open :busy="saving" :title="modal.type==='detail'?'备份详情':modal.type==='renew'?'备份续费':modal.row.values.remark?'修改备注':'添加备注'" @update:open="!$event&&(modal=undefined)">
    <dl>
      <dt>备份 ID</dt><dd>{{modal.row.id}}</dd><dt>来源磁盘</dt><dd>{{disk(modal.row)}} · {{modal.row.values.disk_id}}</dd>
      <dt>备份时间</dt><dd>{{date(modal.row.values.created_at)}}</dd><dt>到期时间</dt><dd>{{date(modal.row.values.expired_at)}}</dd>
      <template v-if="modal.type==='detail'"><dt>实例</dt><dd>{{modal.row.values.instance_name||'—'}}</dd><dt>操作系统</dt><dd>{{modal.row.values.os_name||'—'}}</dd><dt>备注</dt><dd>{{modal.row.values.remark||'—'}}</dd></template>
      <template v-if="receipt"><dt>续费订单</dt><dd>{{receipt.id}}</dd><dt>续费时长</dt><dd>{{days}} 天</dd></template>
    </dl>
    <template v-if="modal.type==='remark'">
      <Input v-model="remark" label="备份备注" :disabled="saving" placeholder="输入备注，留空可清除"/><p :class="{error:remarkLength>20}">{{remarkLength}} / 20 个字符</p>
    </template>
    <template v-if="modal.type==='renew'">
      <p v-if="receipt">{{receipt.payment==='2'?'已发起余额支付。':receipt.payment==='1'?'支付发起失败。':'支付状态待确认。'}}请在官网查询订单，刷新列表查看到期时间。</p>
      <template v-else><label>续费天数<Input v-model="days" label="续费天数" inputmode="numeric" maxlength="3" :disabled="saving"/></label>
        <p v-if="!validDays(days)" class="error">请输入 7 至 999 天。</p>
        <p>请在临时窗口登录备份所属的 VMRack 账号。核对报价并确认后，才会从账号余额扣款。</p></template>
    </template>
    <template #footer>
      <Button :disabled="saving" @click="modal=undefined">{{receipt||modal.type==='detail'?'关闭':'取消'}}</Button>
      <Button v-if="modal.type==='remark'" variant="primary" :disabled="busy||remarkLength>20||remark.trim()===modal.row.values.remark" @click="command(modal.row,'remark')">保存备注</Button>
      <Button v-if="modal.type==='renew'&&!receipt" variant="primary" :disabled="busy||!validDays(days)" @click="command(modal.row,'renew')">登录并询价</Button>
    </template>
  </Dialog>
</section>
</template>
<style scoped src="./vmrackResourceList.css"></style>
<style scoped>
.menu-trigger{display:inline-flex}
header,footer,header .actions,.filters,.backup-search,th button,.empty,.state{display:flex;align-items:center;gap:8px}
header,.filters{flex-wrap:wrap;gap:12px}header{justify-content:space-between;margin-bottom:18px}h2{font-weight:600;font-size:15px;margin:0}
p,small,dt,footer{color:var(--muted-foreground);font-size:12px}p{margin:6px 0 0;line-height:1.6}
.box{background:var(--card);border:1px solid var(--toolbar-divider);border-radius:12px;overflow:hidden}
.filters,footer{padding:14px 16px}.backup-search{flex:1;min-width:245px}.backup-search :deep(input){flex:1;min-width:100px}.filters :deep([role=combobox]),footer :deep([role=combobox]){width:112px;flex-shrink:0}
.empty{min-height:200px;justify-content:center;flex-direction:column;gap:14px}.empty svg{width:34px;height:34px}
.scroll{overflow:auto}table{width:100%;border-collapse:collapse;font-size:12px;text-align:left;white-space:nowrap}
td,th{padding:12px 10px;border-top:1px solid var(--toolbar-divider)}td:first-child,th:first-child{padding-left:16px}
th{background:var(--control-background);font-weight:500;color:var(--muted-foreground)}th button{gap:4px}th button:hover,.state{color:var(--primary)}
td:last-child,th:last-child{position:sticky;right:0;background:var(--card);box-shadow:-1px 0 var(--toolbar-divider)}
th:last-child{background:linear-gradient(var(--control-background),var(--control-background)),var(--card)}
header .actions :deep(svg),footer :deep(svg){width:15px;height:15px}th svg{width:13px;height:13px}
small,strong,.name{display:block;max-width:132px;overflow:hidden;text-overflow:ellipsis}small{margin-top:4px}strong{font-weight:550}
.state:before{content:'';width:6px;height:6px;border-radius:50%;background:currentColor}.state[data-status="1"]{color:var(--success,#22b879)}.state[data-status="4"]{color:var(--muted-foreground)}
footer{justify-content:flex-end;border-top:1px solid var(--toolbar-divider)}dl{display:grid;grid-template-columns:auto 1fr;gap:10px 18px;margin:0 0 18px}dd{margin:0;overflow-wrap:anywhere;user-select:text}
label{display:grid;gap:6px}.error{color:var(--destructive)}
</style>
