<script setup lang="ts">
import { computed, onActivated, onBeforeUnmount, ref, shallowRef } from 'vue'
import {
  ChevronDown, ChevronLeft, ChevronRight, Database, KeyRound, Layers, Pencil, Play, Plus, RefreshCw,
  Search, Table2, Trash2, Unplug
} from '@lucide/vue'
import { engines, pageSize, type Engine, type ConnectionProfile, type BrowseRequest, type CatalogItem, type GridResult } from '../../../shared/dataSources'
import { notify } from '../tips'
import Button from './ui/Button.vue'
import Dialog from './ui/Dialog.vue'
import Input from './ui/Input.vue'
import LibrarySidebarTitle from './ui/LibrarySidebarTitle.vue'
import Textarea from './ui/Textarea.vue'
import DatabaseConnectionDialog from './DatabaseConnectionDialog.vue'

const api = window.termdesk?.dataSources
const sidebar = ref(true)
const profiles = shallowRef<ConnectionProfile[]>([])
const filter = ref('')
const visible = computed(()=>profiles.value.filter(item=>
  [item.name, item.host, item.database, engines[item.engine].name].some(value=>value.toLowerCase().includes(filter.value.trim().toLowerCase()))))
const editing = ref<{engine:Engine; profile?:ConnectionProfile}>()
const removing = ref<ConnectionProfile>()
const connected = shallowRef<ConnectionProfile>()
const redis = computed(()=>connected.value?.engine==='redis')
const busy = ref('')
const session = ref('')
const search = ref('')
const catalog = shallowRef<CatalogItem[]>([])
const groups = computed(()=>{
  const bySchema = new Map<string,CatalogItem[]>()
  for (const item of catalog.value) {
    const items = bySchema.get(item.schema)
    if (items) items.push(item)
    else bySchema.set(item.schema,[item])
  }
  return bySchema
})
const expanded = ref(new Set<string>())
// Search results start open without changing the normal tree's expansion state.
const collapsedMatches = ref<Set<string>>()
function isOpen(schema:string) {
  return !schema || (collapsedMatches.value ? !collapsedMatches.value.has(schema) : expanded.value.has(schema))
}
function toggleSchema(schema:string) {
  const toggled = collapsedMatches.value ?? expanded.value
  if (toggled.has(schema)) toggled.delete(schema)
  else toggled.add(schema)
}
const next = ref<string>()
const query = ref('')
const selected = shallowRef<CatalogItem>()
const result = shallowRef<GridResult>()
const offset = ref(0)
const grid = ref<HTMLDivElement>()
let disposed = false
function reset() {
  session.value = ''
  connected.value = undefined
  search.value = query.value = ''
  catalog.value = []
  expanded.value.clear()
  collapsedMatches.value = undefined
  next.value = selected.value = result.value = undefined
  offset.value = 0
}
const off = api?.onClose(id=>{
  if (id !== session.value) return
  reset()
  if (!busy.value && !editing.value) notify('数据库连接已断开','error')
})
onBeforeUnmount(()=>{ disposed = true; off?.(); reset() })
onActivated(()=>void refresh())
function errorTip(error:unknown) {
  if (!disposed) notify((error as Error).message.replace(/^Error invoking remote method '[^']+': Error: /,''),'error')
}
async function perform(label:string,run:()=>Promise<void>) {
  if (busy.value || disposed) return
  busy.value = label
  try { await run() } catch(error) { errorTip(error) }
  finally { busy.value = '' }
}
async function refresh() {
  if (!api) return
  try { profiles.value = await api.list() } catch(error) { errorTip(error) }
}
function saved(profile:ConnectionProfile,open:boolean) {
  editing.value = undefined
  profiles.value = [profile,...profiles.value.filter(row=>row.id!==profile.id)]
  filter.value = ''
  if (connected.value?.id===profile.id) reset()
  if (open) void connect(profile)
  else notify('连接已保存')
}
function remove() {
  const profile = removing.value
  if (!profile || !api) return
  void perform('移除中',async()=>{
    await api.remove(profile.id,profile.revision)
    removing.value = undefined
    await refresh()
    notify('已移除本地连接')
  })
}
async function loadCatalog(cursor='0') {
  const id = session.value
  if (!api || !id) return
  const data = await api.catalog(id,search.value,cursor)
  if (session.value !== id) return
  if (cursor==='0') collapsedMatches.value = search.value && !redis.value ? new Set<string>() : undefined
  catalog.value = cursor==='0' ? data.items : [...catalog.value,...data.items]
  next.value = data.next
}
function reload(cursor='0') {
  void perform('读取中',()=>loadCatalog(cursor))
}
function connect(profile:ConnectionProfile) {
  if (!api || connected.value?.id===profile.id) return
  return perform('连接中',async()=>{
    reset()
    const id = await api.connect(profile.id,profile.revision)
    if (disposed) return
    session.value = id
    connected.value = profile
    notify('已连接到 '+profile.name)
    await loadCatalog()
  })
}
async function disconnect() {
  if (!api) return
  try {
    reset()
    await api.disconnect()
    notify('已断开连接')
  } catch(error) { errorTip(error) }
}
function browse(item?:CatalogItem,start=0) {
  const id = session.value
  if (!api || !id || (!item && !query.value.trim())) return
  const request:BrowseRequest = !item ? {kind:'query',text:query.value} :
    redis.value ? {kind:'key',name:item.name} : {kind:'table',item:{...item},offset:start}
  void perform('查询中',async()=>{
    if (!item) {
      selected.value = undefined
      result.value = undefined
    }
    const data = await api.browse(id,request)
    if (session.value !== id) return
    selected.value = item
    offset.value = start
    result.value = data
    grid.value?.scrollTo(0,0)
  })
}
</script>

<template>
  <section class="sources" aria-label="数据库">
    <header class="library-toolbar library-actions">
      <LibrarySidebarTitle v-model="sidebar" title="数据库" panel="数据库连接列表"/>
      <Button :disabled="!api||!!busy" @click="editing={engine:'mysql'}"><Plus/>新建连接</Button>
      <span v-if="busy" role="status">{{busy}}…</span>
      <Button v-if="connected" variant="ghost" @click="disconnect"><Unplug/>断开连接</Button>
    </header>
    <div class="layout">
      <aside v-if="sidebar" aria-label="数据库连接列表">
        <div class="line"><h2>数据库连接</h2><small>{{profiles.length}}</small>
          <Button variant="ghost" size="icon-sm" aria-label="刷新连接列表" :disabled="!api||!!busy" @click="refresh"><RefreshCw/></Button>
        </div>
        <Input v-model="filter" label="搜索连接" placeholder="搜索连接" type="search"/>
        <div class="profiles">
          <div v-for="item in visible" :key="item.id" class="profile" :class="{active:connected?.id===item.id}">
            <button class="open" :aria-label="'连接 '+item.name" :title="item.host+':'+item.port" :disabled="!!busy" @click="connect(item)">
              <component :is="item.engine==='redis'?Layers:Database"/>
              <span><strong>{{item.name}}</strong><small>{{engines[item.engine].name}}<span class="endpoint"> · {{item.host}}:{{item.port}}</span></small></span>
            </button>
            <Button size="icon-sm" variant="ghost" :aria-label="'编辑 '+item.name" :disabled="!!busy" @click="editing={engine:item.engine,profile:item}"><Pencil/></Button>
            <Button size="icon-sm" variant="ghost" :aria-label="'移除 '+item.name" :disabled="!!busy" @click="removing=item"><Trash2/></Button>
          </div>
          <p v-if="!visible.length">{{profiles.length?'未找到匹配的连接':'尚未保存连接'}}</p>
        </div>
        <template v-if="connected">
          <div class="line objects"><h2>{{redis?'键':'数据表'}}</h2>
            <Button variant="ghost" size="icon-sm" aria-label="刷新对象" :disabled="!!busy" @click="reload()"><RefreshCw/></Button>
          </div>
          <form class="catalog-search" @submit.prevent="reload()">
            <Input v-model="search" label="搜索对象" :placeholder="redis?'搜索键':'搜索库、模式或表名'" maxlength="256" :disabled="!!busy" @update:model-value="next=undefined"/>
            <Button variant="ghost" type="submit" size="icon-sm" aria-label="搜索" :disabled="!!busy"><Search/></Button>
          </form>
          <div class="catalog">
            <template v-for="[schema,items] in groups" :key="schema">
              <button v-if="schema" class="schema" :title="schema" :aria-expanded="isOpen(schema)" @click="toggleSchema(schema)">
                <ChevronDown v-if="isOpen(schema)"/><ChevronRight v-else/>
                <Database/><span>{{schema}}</span>
              </button>
              <template v-if="isOpen(schema)">
                <button v-for="(item,index) in items" :key="index" :disabled="!!busy" :title="item.name"
                  :class="{nested:schema,active:selected?.schema===schema && selected?.name===item.name}" @click="browse(item)">
                  <component :is="redis?KeyRound:Table2"/><span>{{item.name}}</span>
                </button>
              </template>
            </template>
            <p v-if="!busy && !catalog.length">{{next?'本批次没有匹配的键':'没有匹配的对象'}}</p>
            <Button v-if="next" variant="ghost" size="sm" :disabled="!!busy" @click="reload(next)">加载更多</Button>
          </div>
        </template>
      </aside>

      <div v-if="connected" class="workbench">
        <div class="line heading">
          <strong>{{connected.name}}</strong>
          <small>{{engines[connected.engine].name}} · {{redis?'DB '+connected.database:connected.database||'所有库'}}</small>
          <span class="badge">{{connected.tls?'TLS · ':''}}只读</span>
        </div>
        <div class="editor">
          <Textarea v-model="query" label="查询语句" maxlength="65536" :placeholder="redis?'输入只读命令，如 GET key、TTL key 或 DBSIZE':'输入单条只读 SQL，如 SELECT 1;'" @keydown.ctrl.enter.prevent="browse()" @keydown.meta.enter.prevent="browse()"/>
          <div class="line">
            <small>{{redis?'只读命令':'SQL 查询'}} · ⌘ / Ctrl + Enter</small>
            <Button size="sm" variant="primary" :disabled="!!busy||!query.trim()" @click="browse()"><Play/>运行</Button>
          </div>
        </div>
        <div class="results">
          <div class="line caption">
            <strong>{{selected ? (selected.schema?selected.schema+'.':'')+selected.name : '查询结果'}}</strong>
            <small v-if="result">{{result.rows.length}} 行 · {{result.duration}} ms</small>
            <Button v-if="selected" size="icon-sm" variant="ghost" aria-label="刷新数据" :disabled="!!busy" @click="browse(selected,offset)"><RefreshCw/></Button>
          </div>
          <div v-if="result" ref="grid" class="grid">
            <table aria-label="查询结果">
              <thead><tr><th>#</th><th v-for="(column,i) in result.columns" :key="i">{{column}}</th></tr></thead>
              <tbody><tr v-for="(row,index) in result.rows" :key="index">
                <td>{{offset+index+1}}</td><td v-for="(cell,i) in row" :key="i" :class="{null:cell===null}" :title="cell??'NULL'">{{cell??'NULL'}}</td>
              </tr></tbody>
            </table>
            <p v-if="!result.rows.length">没有返回记录</p>
          </div>
          <div v-else class="empty"><Table2/><p>{{redis?'选择左侧的键，或运行只读命令':'选择左侧的数据表，或运行 SQL 查询'}}</p></div>
          <footer v-if="result && (result.truncated || result.more || offset)" class="line">
            <small v-if="result.truncated">部分内容已截断</small>
            <template v-if="selected && !redis">
              <Button variant="ghost" size="icon-sm" aria-label="上一页" :disabled="!!busy||!offset" @click="browse(selected,offset-pageSize)"><ChevronLeft/></Button>
              <small>第 {{offset/pageSize+1}} 页</small>
              <Button variant="ghost" size="icon-sm" aria-label="下一页" :disabled="!!busy||!result.more" @click="browse(selected,offset+pageSize)"><ChevronRight/></Button>
            </template>
            <small v-else-if="result.more">仅显示前 {{result.rows.length}} 行</small>
          </footer>
        </div>
      </div>
      <div v-else class="welcome">
        <div>
          <p>{{!api?'请在新版 TermDesk 桌面端使用数据库连接。':profiles.length?'选择左侧连接，或添加新的数据库。':'选择数据库类型，创建第一个连接。'}}</p>
          <div class="choices">
            <button v-for="(item,key) in engines" :key="key" :disabled="!api||!!busy" @click="editing={engine:key}">
              <component :is="key==='redis'?Layers:Database"/><strong>{{item.name}}</strong><small>默认端口 {{item.port}}</small>
            </button>
          </div>
        </div>
      </div>
    </div>
    <DatabaseConnectionDialog v-if="editing" v-bind="editing" @close="editing=undefined" @saved="saved"/>
    <Dialog :open="!!removing" title="移除连接？" :busy="!!busy" @update:open="removing=undefined">
      仅从工作区移除「{{removing?.name}}」和已存密码，并断开相关连接。服务器上的数据会保留。
      <template #footer><Button :disabled="!!busy" @click="removing=undefined">取消</Button><Button :disabled="!!busy" variant="destructive" @click="remove">移除连接</Button></template>
    </Dialog>
  </section>
</template>
<style scoped>
.sources{display:flex;flex-direction:column;container-type:inline-size;flex:1;min-height:0;font-size:13px}
.library-toolbar{flex-wrap:wrap;justify-content:flex-start;gap:8px}
.sidebar-title{margin-right:auto}
.layout{display:grid;grid-template-columns:clamp(224px,24%,302px) minmax(0,1fr);flex:1;min-height:0}
.layout>:only-child{grid-column:1/-1}
aside,.workbench,.results,.editor{display:flex;flex-direction:column;min-height:0;min-width:0}
aside{padding:14px 14px 20px 18px;border-right:1px solid var(--border);overflow:auto;gap:10px}
.line,.open,.profile,.catalog button,.catalog-search{display:flex;align-items:center;min-width:0;gap:8px}
.line{min-height:30px;flex:none}
.line .button:last-child{margin-left:auto}
.sources :deep(svg){width:16px;height:16px;flex:none}
.sources :deep(.button){flex:none}
.sources :deep(.button.icon-sm){width:28px;min-height:28px;height:28px;padding:0}
h2,p{margin:0}
h2{font-size:14px;font-weight:600}
p,small,header span,.empty{color:var(--muted-foreground);font-size:12px}
p{line-height:1.6;margin:8px 0}
small{font-variant-numeric:tabular-nums}
aside :deep(.input){height:34px;min-width:0;flex:none}
.profiles{overflow:auto;max-height:38%;min-height:56px;flex:none}
.profiles:last-child{max-height:none;flex:1 0 60px}
.profile{gap:0;padding-right:4px;border-radius:9px;margin-bottom:5px;background:var(--card)}
.open{padding:10px 4px 10px 10px;text-align:left;flex:1}
.open>span,.open strong,.open small,.line strong,.heading small,.catalog span{min-width:0;display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.open small{font-size:11px;margin-top:4px}
.open svg,.catalog svg,.choices svg{color:var(--primary)}
.active,.profile:hover,.catalog button:hover{background:var(--primary-soft)}
.active strong,.catalog .active{color:var(--primary)}
.objects{border-top:1px solid var(--border);padding-top:12px}
.catalog-search{position:relative;flex:none}
.catalog-search :deep(.input){padding-right:34px;width:100%}
.catalog-search .button{position:absolute;right:3px}
.catalog{overflow:auto;flex:1 0 90px}
.catalog button{width:100%;text-align:left;border-radius:6px;padding:7px}
.catalog .schema{font-size:13px;font-weight:600;padding-block:9px}
.catalog .schema svg:first-child{color:var(--muted-foreground);width:14px;height:14px}
.catalog .nested{padding-left:29px}
.workbench{overflow:auto;padding:14px 20px 20px;gap:12px}
.heading strong{font-size:15px}
.heading small{flex:1}
.badge{margin-left:auto;flex:none;border-radius:6px;font-size:11px;padding:3px 8px;background:var(--primary-soft);color:var(--primary)}
.editor,.results{background:var(--card);border-radius:12px;overflow:hidden;border:1px solid var(--border)}
.editor{flex:none}
.editor:has(textarea:focus){border-color:var(--ring)}
.editor :deep(textarea){background:transparent;border:0;border-radius:0;outline:none;box-shadow:none;height:clamp(84px,15vh,210px);padding:14px;resize:vertical;font:13px/1.6 ui-monospace,monospace}
.editor .line,footer{padding:6px 12px;border-top:1px solid var(--border)}
.results{flex:1 0 170px}
.caption{padding:8px 12px;border-bottom:1px solid var(--border);min-height:44px}
.caption small{flex:none}
.grid{flex:1;overflow:auto;user-select:text}
.grid p{text-align:center;margin:24px}
table{border-spacing:0;width:100%;font-size:12px;white-space:nowrap;font-variant-numeric:tabular-nums}
th,td{text-align:left;padding:9px 12px;border-bottom:1px solid var(--border);border-right:1px solid var(--border);max-width:420px;overflow:hidden;text-overflow:ellipsis}
th{position:sticky;top:0;background:var(--card);font-weight:600}
td:first-child,th:first-child{width:42px;text-align:right;color:var(--muted-foreground)}
td.null{color:var(--muted-foreground);font-style:italic}
tbody tr:hover{background:var(--control-background)}
footer.line{justify-content:flex-end}
footer.line .button:last-child{margin-left:0}

.empty,.welcome{display:flex;align-items:center;justify-content:center;text-align:center;flex:1;flex-direction:column;padding:20px}
.empty svg{width:30px;height:30px}
.welcome{overflow:auto;justify-content:safe center}
.choices{display:grid;grid-template-columns:repeat(3,minmax(120px,152px));gap:12px;margin-top:24px}
.choices button{display:flex;flex-direction:column;align-items:center;gap:8px;padding:24px 10px;border-radius:14px;background:var(--card)}
.choices button:hover{box-shadow:inset 0 0 0 1px var(--primary)}
.choices svg{width:28px;height:28px;margin-bottom:5px}
@container(max-width:720px){
 .layout{grid-template-columns:190px minmax(0,1fr)}
 aside,.workbench{padding:10px}
 .choices{grid-template-columns:1fr}
 .choices button{padding:12px;display:grid;grid-template-columns:30px 1fr;gap:4px;text-align:left}
 .choices svg{grid-row:span 2;width:20px;height:20px}
 .endpoint,.editor small{display:none}
 .caption{flex-wrap:wrap}
}
@container(max-width:460px){
 .layout{display:flex;flex-direction:column;overflow:auto}
 aside{flex:none;max-height:270px;border-right:0;border-bottom:1px solid var(--border)}
 .workbench{flex:1 0 430px}
 .welcome{flex:none}
}
</style>
