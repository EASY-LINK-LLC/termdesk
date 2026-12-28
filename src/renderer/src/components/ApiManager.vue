<script setup lang="ts">
import { computed, onActivated, onBeforeUnmount, ref, shallowRef, toRaw } from 'vue'
import {
  ChevronDown, ChevronRight, FolderPlus, Pencil, Plus,
  RefreshCw, Save, Search, Trash2,
} from '@lucide/vue'
import {
  newRequest, type GrpcMethod, type ApiRequest, type ApiResult, type LibraryChange, type RequestLibrary, type SavedRequest,
} from '../../../shared/apiClient'
import { importCurl } from '../apiRequest'
import { notify } from '../tips'
import ApiEditor from './ApiEditor.vue'
import Button from './ui/Button.vue'
import Dialog from './ui/Dialog.vue'
import Input from './ui/Input.vue'
import LibrarySidebarTitle from './ui/LibrarySidebarTitle.vue'
import Select from './ui/Select.vue'

const api = window.termdesk?.apiClient
const library = shallowRef<RequestLibrary>({ version:1, groups:[], saved:[] })
const sidebar = ref(true)
const search = ref('')
const collapsed = ref(new Set<string>())
const filter = computed(() => search.value.trim().toLowerCase())
function matches(request: ApiRequest, name = '') {
  return [name, request.method, request.url, request.grpc?.rpc ?? ''].some(value => value.toLowerCase().includes(filter.value))
}
const folders = computed(() => [...library.value.groups, ''].map(name => ({
  name, rows: library.value.saved.filter(row => row.group === name && matches(row.request, row.name + ' ' + name)),
})).filter(folder => !filter.value || folder.rows.length || folder.name.toLowerCase().includes(filter.value)))
const groupOptions = computed(() => ['', ...library.value.groups].map(value => ({ value, label:value || '未分组' })))
const draft = ref(newRequest())
const baseline = ref(JSON.stringify(draft.value))
const dirty = computed(() => JSON.stringify(draft.value) !== baseline.value)
const opened = shallowRef<SavedRequest>()
const editorKey = ref(0)
const sending = ref(false)
const discovering = ref(false)
async function discover(accept:(methods:GrpcMethod[])=>void) {
  if (!api || busy.value || modal.value) return
  discovering.value = true
  try {
    const methods = await api.grpcMethods(toRaw(draft.value))
    if (!disposed) {
      accept(methods)
      notify('已读取 '+methods.length+' 个 gRPC 方法')
    }
  } catch (error) { failure(error) }
  finally { discovering.value = false }
}
const result = shallowRef<ApiResult | null>(null)
const saving = ref(false)
const busy = computed(() => sending.value || discovering.value || saving.value)
const title = computed(() => opened.value?.name || '未命名请求')
const modal = ref<'save'|'group'|'confirm'|''>('')
const heading = ref('')
const description = ref('')
const name = ref('')
const group = ref('')
const previous = ref('')
const saveCopy = ref(false)
let confirmed: () => void = () => {}
let disposed = false
let loadIndex = 0
onBeforeUnmount(() => { disposed = true })
onActivated(refresh)

function failure(error: unknown) {
  if (!disposed) notify(error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': Error: /,'') : '操作失败','error')
}
async function refresh() {
  if (!api || saving.value) return
  const index = ++loadIndex
  try {
    const data = await api.list()
    if (!disposed && index === loadIndex) library.value = data
  } catch (error) { failure(error) }
}
function confirmAction(title: string, message: string, action: () => void) {
  heading.value = title
  description.value = message
  confirmed = action
  modal.value = 'confirm'
}
function load(request: ApiRequest, saved?: SavedRequest) {
  if (busy.value) return
  function apply() {
    modal.value = ''
    draft.value = structuredClone(toRaw(request))
    baseline.value = JSON.stringify(draft.value)
    opened.value = saved
    result.value = null
    editorKey.value++
  }
  if (dirty.value) confirmAction('放弃当前修改？','当前编辑的内容尚未保存，继续将替换编辑区。',apply)
  else apply()
}
function pasteCurl(text: string) {
  if (text.length > 1024 * 1024) return notify('cURL 内容过长','error')
  try { load(importCurl(text)) } catch (error) { failure(error) }
}
function editGroup(current = '') {
  previous.value = current
  name.value = current
  heading.value = current ? '重命名分组' : '新建分组'
  modal.value = 'group'
}
function save(copy = false) {
  saveCopy.value = copy
  name.value = opened.value ? opened.value.name + (copy ? ' 副本' : '') : ''
  group.value = opened.value?.group || ''
  if (!library.value.groups.includes(group.value)) group.value = ''
  heading.value = copy ? '另存为新请求' : '保存请求'
  modal.value = 'save'
}
function submit() {
  if (saving.value) return
  if (modal.value === 'confirm') return confirmed()
  if (modal.value === 'group') {
    void change({ kind:'group', previous:previous.value, name:name.value.trim() },'分组已保存')
  } else if (modal.value === 'save') {
    const original = saveCopy.value ? undefined : opened.value
    void change({ kind:'save', item:{
      id:original?.id ?? '', revision:original?.revision ?? '', name:name.value.trim(),
      group:group.value, request:toRaw(draft.value),
    } },'请求已保存')
  }
}
async function change(action: LibraryChange, message: string) {
  if (!api || busy.value) return
  saving.value = true
  ++loadIndex
  try {
    const data = await api.change(action)
    if (disposed) return
    library.value = data
    modal.value = ''
    if (action.kind === 'save') {
      opened.value = data.saved[0]
      draft.value = structuredClone(data.saved[0].request)
      editorKey.value++
      baseline.value = JSON.stringify(draft.value)
      collapsed.value.delete(group.value)
      search.value = ''
      sidebar.value = true
    } else if (action.kind === 'delete' && opened.value?.id === action.id) {
      opened.value = undefined
    } else if (action.kind === 'group' || action.kind === 'removeGroup') {
      const old = action.kind === 'group' ? action.previous : action.name
      const next = action.kind === 'group' ? action.name : ''
      if (old && opened.value?.group === old) {
        // Keep the draft's revision stale if another window modified the request.
        const current = data.saved.find(row => row.id === opened.value?.id)
        if (current && current.name === opened.value.name && JSON.stringify(current.request) === JSON.stringify(opened.value.request))
          opened.value = current
      }
      collapsed.value.delete(next)
      search.value = ''
      sidebar.value = true
    }
    notify(message)
  } catch (error) { failure(error) }
  finally { saving.value = false }
}
async function send() {
  if (!api || busy.value || modal.value || !draft.value.url.trim()) return
  sending.value = true
  result.value = null
  try {
    const response = await api.send(toRaw(draft.value))
    if (disposed) return
    result.value = response
  } catch (error) { failure(error) }
  finally { sending.value = false }
}
function toggle(name: string) {
  if (collapsed.value.has(name)) collapsed.value.delete(name)
  else collapsed.value.add(name)
}
</script>

<template>
  <section class="api-manager" aria-label="API 调试">
    <header class="library-toolbar">
      <LibrarySidebarTitle v-model="sidebar" title="API 调试" panel="请求列表"/>
      <Button :disabled="busy || !api" @click="editGroup()"><FolderPlus/>新建分组</Button>
      <Button :disabled="busy" @click="load(newRequest())"><Plus/>新建请求</Button>
    </header>
    <div class="workspace-body">
      <aside v-if="sidebar" aria-label="请求列表">
        <div class="api-filter">
          <Search/><Input v-model="search" label="搜索请求" placeholder="搜索名称、方法或地址"/>
          <Button variant="ghost" size="icon-sm" title="刷新列表" aria-label="刷新列表" :disabled="busy" @click="refresh"><RefreshCw/></Button>
        </div>
        <div class="entries">
          <section v-for="folder in folders" :key="folder.name">
            <div class="entry group">
              <button class="open line" :aria-expanded="!!filter || !collapsed.has(folder.name)" @click="toggle(folder.name)">
                <ChevronRight v-if="collapsed.has(folder.name) && !filter"/><ChevronDown v-else/>
                <span class="ellipsis">{{ folder.name || '未分组' }}</span><small>{{ folder.rows.length }}</small>
              </button>
              <template v-if="folder.name">
                <Button size="icon-sm" variant="ghost" :disabled="busy" :aria-label="'重命名分组 '+folder.name" @click="editGroup(folder.name)"><Pencil/></Button>
                <Button size="icon-sm" variant="ghost" :disabled="busy" :aria-label="'删除分组 '+folder.name"
                  @click="confirmAction('删除分组？','「'+folder.name+'」中的请求会移至「未分组」。',()=>change({kind:'removeGroup',name:folder.name},'分组已删除'))"><Trash2/></Button>
              </template>
            </div>
            <template v-if="filter || !collapsed.has(folder.name)">
              <div v-for="row in folder.rows" :key="row.id" class="entry" :class="{selected:opened?.id===row.id}">
                <button class="open line" :disabled="busy" :title="row.name" @click="load(row.request,row)">
                  <b :data-method="row.request.method">{{ row.request.method }}</b><span class="ellipsis">{{ row.name }}</span>
                </button>
                <Button size="icon-sm" variant="ghost" :disabled="busy" :aria-label="'删除请求 '+row.name"
                  @click="confirmAction('删除请求？','将从分组中移除「'+row.name+'」。',()=>change({kind:'delete',id:row.id,revision:row.revision},'请求已删除'))"><Trash2/></Button>
              </div>
            </template>
          </section>
          <p v-if="!folders.length">没有匹配的请求</p>
          <p v-else-if="!library.saved.length">保存请求后可在这里复用</p>
        </div>
      </aside>
      <div class="content">
        <div class="card">
          <div class="caption line">
            <strong class="ellipsis" :title="title">{{ dirty?'• ':'' }}{{ title }}</strong>
            <Button v-if="opened" size="sm" variant="ghost" :disabled="busy" @click="save(true)">另存为</Button>
            <Button size="sm" :disabled="!api || busy || !draft.url.trim()" @click="save()"><Save/>保存</Button>
          </div>
          <ApiEditor v-if="api" :key="editorKey" :request="draft" :sending="sending || discovering" :discovering="discovering" :result="result"
            @discover="discover" @protocol="result=null" @send="send" @cancel="api.cancel().catch(failure)" @curl="pasteCurl"/>
          <p v-else>请在 TermDesk 桌面端发送和保存请求。</p>
        </div>
      </div>
    </div>

    <Dialog :open="!!modal" :busy="saving" :title="heading" :description="modal==='confirm'?description:undefined" @update:open="!$event && (modal='')">
      <form v-if="modal==='group' || modal==='save'" id="api-save" class="api-form" @submit.prevent="submit">
        <label>{{ modal==='group'?'分组名称':'请求名称' }}
          <Input v-model="name" :label="modal==='group'?'分组名称':'请求名称'" :disabled="saving" maxlength="100" placeholder="输入名称"/>
        </label>
        <template v-if="modal==='save'">
          <label>所属分组<Select v-model="group" label="所属分组" :options="groupOptions" :disabled="saving"/></label>
          <small>完整请求和授权信息将加密保存在本机工作区。</small>
        </template>
      </form>
      <template #footer>
        <Button :disabled="saving" @click="modal=''">取消</Button>
        <Button v-if="modal==='confirm'" variant="destructive" :disabled="saving" @click="submit">确认</Button>
        <Button v-else variant="primary" type="submit" form="api-save" :disabled="saving || !name.trim()">保存</Button>
      </template>
    </Dialog>
  </section>
</template>

<style scoped>
.api-manager {
  --console-secondary: color-mix(in srgb, var(--foreground) 40%, var(--muted-foreground));
  flex:1; min-height:0; min-width:0; display:flex; flex-direction:column; container-type:inline-size; font-size:13px;
}
.library-toolbar { flex-wrap:wrap; gap:8px }
.sidebar-title { margin-right:auto }
.api-manager :deep(.button) { flex:none; height:34px; min-height:34px; gap:7px; font-size:13px }
.api-manager :deep(.button.icon-sm) { width:28px; min-height:28px; height:28px; padding:0 }
.api-manager :deep(svg) { width:15px; height:15px; flex:none }
.workspace-body, .content, .card, aside { display:flex; min-height:0; min-width:0 }
.workspace-body, .content, .card { flex:1 }
aside { width:248px; flex:none; flex-direction:column; gap:12px; padding:16px 10px; border-right:1px solid var(--toolbar-divider) }
.line, .api-filter, .entry { display:flex; align-items:center; gap:7px }
.api-filter { flex:none; position:relative; gap:4px }
.api-filter > svg { position:absolute; left:10px; color:var(--muted-foreground) }
.api-filter :deep(input) { min-width:0; padding-left:30px; font-size:12px; height:34px }
.entries { flex:1; min-height:0; overflow:auto; overscroll-behavior:contain }
.entry { gap:0; border-radius:7px; padding-right:3px }
.entry:hover, .entry:focus-within { background:var(--control-background) }
.entry.selected { background:color-mix(in srgb,var(--primary) 12%,transparent); color:var(--primary) }
.entry .button { color:var(--muted-foreground) }
.entry:not(:hover,:focus-within) .button { opacity:0 }
.open { flex:1; text-align:left; min-width:0; padding:9px 6px 9px 10px; border-radius:7px }
.open b { flex:none; color:var(--primary); font-size:10px; font-weight:650; min-width:38px }
.open b[data-method=GET] { color:var(--success) }
.open b[data-method=DELETE] { color:var(--destructive) }
.group .open { font-weight:600; padding-left:4px }
.group small { margin-left:auto; font-weight:400; color:var(--console-secondary) }
.ellipsis { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; min-width:0 }
p { text-align:center; color:var(--muted-foreground); font-size:12px; margin:22px 0 }
.content { padding:18px 22px 22px }
.card { flex-direction:column; background:var(--card); border:1px solid var(--toolbar-divider); border-radius:12px; overflow:hidden }
.caption { flex:none; flex-wrap:wrap; padding:10px 16px; border-bottom:1px solid var(--toolbar-divider) }
.caption strong { margin-right:auto; font-size:14px; font-weight:600 }
.api-form, .api-form label { display:grid; gap:8px; font-size:13px }
.api-form { gap:16px }
.api-form small { font-size:12px; color:var(--muted-foreground) }
@container (max-width:820px) {
  aside { width:212px }
  .content { padding:12px }
  .caption { padding:8px 10px }
}
@container (max-width:610px) {
  .workspace-body { flex-direction:column; overflow:auto }
  aside { width:100%; height:188px; padding:8px 12px; border-right:0; border-bottom:1px solid var(--toolbar-divider); gap:5px }
  .content { min-height:640px }
  .entry .button { opacity:1 !important }
}
</style>
