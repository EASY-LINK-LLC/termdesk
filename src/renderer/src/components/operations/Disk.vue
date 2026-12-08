<script setup lang="ts">
import { notify } from '../../tips'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { ArrowDown, Check, ChevronRight, CornerRightUp, ExternalLink, File, Folder, HardDrive, RefreshCw } from '@lucide/vue'
import type { OpsResponse } from '../../../../shared/operations'
import ToolHeader from './ToolHeader.vue'
import Button from '../ui/Button.vue'
import DropdownMenu from '../ui/DropdownMenu.vue'
import { read, errorText } from './client'

const props = defineProps<{ title:string; session: string; visible: boolean }>()
const emit = defineEmits<{ back:[]; directory: [path: string]; file: [path: string] }>()
type Mount = OpsResponse['mounts'][number]
const mounts = ref<Mount[]>([])
const activeMount = ref('')
const dirs = ref<OpsResponse['directories']>([])
const path = ref(''), selected = ref(''), trail = ref<string[]>([])
const loading = ref(true), busy = ref(false), error = ref(''), scanned = ref(false)
const single = computed(() => mounts.value.length === 1 ? mounts.value[0] : undefined)
const largest = computed(() => dirs.value.reduce((max, dir) => Math.max(max, dir.size), 0))
let disposed = false

function size(bytes: number) {
  const units = ['B','KiB','MiB','GiB','TiB']
  let i = 0
  while (bytes >= 1024 && i < units.length - 1) { bytes /= 1024; i++ }
  return bytes.toFixed(i ? 1 : 0) + ' ' + units[i]
}
function usage(m: Mount) { return m.total > 0 ? Math.min(100, 100 * m.used / m.total) : 0 }
async function load() {
  loading.value = true
  error.value = ''
  try {
    const result = await read(props.session, 'mounts')
    if (disposed) return
    mounts.value = result
    if (activeMount.value && result.some(m => m.path === activeMount.value)) {
      if (scanned.value) await scan(path.value)
      return
    }
    trail.value = []
    selected.value = ''
    dirs.value = []
    scanned.value = false
    activeMount.value = result.find(m => m.path === '/')?.path ?? result[0]?.path ?? ''
    path.value = activeMount.value
  } catch (e) { if (!disposed) error.value = errorText(e) }
  finally { loading.value = false }
}
async function scan(target: string) {
  if (busy.value || !target) return
  if (path.value !== target) {
    selected.value = ''
    dirs.value = []
    scanned.value = false
  }
  path.value = target
  busy.value = true
  error.value = ''
  try {
    const result = await read(props.session, 'directories', {path: target})
    if (disposed) return
    dirs.value = result
    if (!result.some(dir => dir.path === selected.value)) selected.value = ''
    scanned.value = true
  } catch (e) { if (!disposed) error.value = errorText(e) }
  finally { busy.value = false }
}
function chooseMount(m: Mount) {
  if (busy.value || loading.value) return
  activeMount.value = m.path
  trail.value = []
  void scan(m.path)
}
function openInSftp() {
  if (busy.value) return
  const entry = dirs.value.find(item => item.path === selected.value)
  if (entry?.kind === 'file') emit('file', entry.path)
  else emit('directory', entry?.path ?? path.value)
}
function down(target: string) {
  if (busy.value) return
  trail.value.push(path.value)
  void scan(target)
}
async function cancel() {
  try { await window.termdesk?.ssh.cancelScan(props.session) }
  catch (e) { if (!disposed) notify(errorText(e),'error') }
}
watch(() => props.visible, visible => { if (!visible && busy.value) void cancel() })
onMounted(load)
onBeforeUnmount(() => { disposed = true; if (busy.value) void cancel() })
</script>

<template>
  <div class="disk-panel">
    <ToolHeader :title="title" refresh-label="刷新磁盘占用" :refreshing="loading || busy" @back="emit('back')" @refresh="load"/>
    <button v-if="single" type="button" class="mount-card surface" :disabled="busy" :title="'扫描挂载点 '+single.path" @click="chooseMount(single)">
      <span class="card-top">
        <span class="drive-icon"><HardDrive /></span>
        <span class="mount-label"><small>挂载点</small><strong class="mono" :title="single.path">{{ single.path }}</strong></span>
        <b class="percent">{{ Math.round(usage(single)) }}<small>%</small></b>
      </span>
      <span class="rail" aria-hidden="true"><i :class="{ high: usage(single) >= 85 }" :style="{width: usage(single)+'%'}" /></span>
      <span class="card-meta"><span>已用 <b>{{ size(single.used) }}</b> / {{ size(single.total) }}</span><span>inode 使用率 <b>{{ single.inodes }}%</b></span></span>
    </button>
    <template v-else-if="mounts.length">
      <div class="mount-grid column-head"><span>挂载点</span><span>已用 / 总容量</span><span class="right">inode 使用率</span></div>
      <div class="mount-list surface" role="group" aria-label="挂载点">
        <button v-for="m in mounts" :key="m.path" class="mount-grid mount-row" :aria-pressed="activeMount === m.path" :disabled="busy" @click="chooseMount(m)">
          <span class="mount-name"><HardDrive /><strong class="mono" :title="m.path">{{ m.path }}</strong></span>
          <span class="volume">
            <span class="amount"><span>{{ size(m.used) }} / {{ size(m.total) }}</span><b>{{ Math.round(usage(m)) }}%</b></span>
            <span class="rail" aria-hidden="true"><i :class="{high: usage(m) >= 85}" :style="{width: usage(m)+'%'}" /></span>
          </span>
          <span class="inode right">{{ m.inodes }}%</span>
          <Check v-if="activeMount === m.path" class="check" />
        </button>
      </div>
    </template>
    <p v-else-if="loading || !error" class="op-note">{{ loading ? '正在读取挂载点…' : '没有可扫描的挂载点' }}</p>

    <template v-if="path">
      <div class="disk-toolbar">
        <strong class="directory-path mono" :title="path"><Folder /><span>{{ path }}</span></strong>
        <Button v-if="trail.length" size="sm" :disabled="busy" @click="scan(trail.pop()!)"><CornerRightUp />上一级</Button>
        <Button v-if="busy" size="sm" @click="cancel">取消扫描</Button>
        <Button v-else size="sm" class="scan-button" @click="scan(path)"><RefreshCw />扫描目录</Button>
      </div>
    </template>
    <p v-if="error" class="op-error" role="alert">{{ error }}</p>
    <p v-if="busy" class="op-note" role="status">正在计算文件和目录占用…</p>
    <div v-if="dirs.length" class="directory-list surface">
      <div class="dir-grid dir-head column-head"><span>名称</span><span class="relative">相对大小</span><span class="size-label">占用空间 <ArrowDown /></span></div>
      <DropdownMenu context appearance="files" :items="[{id:'sftp',label:'在 SFTP 中打开',icon:ExternalLink,disabled:busy}]" @select="openInSftp">
        <div>
          <div v-for="d in dirs" @contextmenu="selected = d.path" @focusin="selected = d.path" :key="d.path" class="dir-grid dir-row" :class="{chosen: selected === d.path}">
            <button class="dir-select" :title="d.path" :aria-pressed="selected === d.path" :disabled="busy" @click="selected = d.path" @dblclick="d.kind === 'file' ? openInSftp() : down(d.path)">
              <span class="dir-name"><File v-if="d.kind === 'file'" /><Folder v-else /><span>{{ d.path.split('/').pop() }}</span></span>
              <span class="rail relative" aria-hidden="true"><i :style="{width: (largest ? 100*d.size/largest : 0)+'%'}" /></span>
              <span class="right">{{ size(d.size) }}</span>
            </button>
            <Button v-if="d.kind !== 'file'" variant="ghost" size="icon-sm" class="enter-dir" :disabled="busy" :aria-label="'查看 '+d.path" @click="down(d.path)"><ChevronRight /></Button>
          </div>
        </div>
      </DropdownMenu>
    </div>
    <p v-else-if="scanned && !busy && !error" class="op-note">没有文件或子目录</p>
    <div v-if="path" class="disk-footer"><Button variant="ghost" size="sm" :disabled="busy" @click="openInSftp">在 SFTP 中打开 <ExternalLink /></Button></div>
  </div>
</template>

<style scoped>
.disk-panel { --disk-track:color-mix(in srgb,var(--muted-foreground) 23%,transparent); font-variant-numeric:tabular-nums; }
.surface { border:1px solid var(--toolbar-divider); border-radius:12px; background:var(--toolbar-control-background); }
.disk-panel svg { width:16px; height:16px; flex:none; }
.mono { font-family:'Source Code Pro',monospace; }
.right { text-align:right; white-space:nowrap; }
.mount-card { display:grid; width:100%; gap:10px; padding:15px 16px; color:var(--foreground); text-align:left; }
.card-top,.mount-name,.dir-name,.directory-path { display:flex; align-items:center; min-width:0; gap:9px; }
.drive-icon { display:grid; place-items:center; width:34px; height:34px; border-radius:9px; color:var(--success); background:color-mix(in srgb,var(--success) 13%,transparent); }
.drive-icon svg { width:21px; height:21px; }
.mount-label { display:grid; min-width:0; gap:1px; }
.mount-label small,.card-meta,.column-head,.inode,.volume { color:var(--muted-foreground); }
.mount-label strong,.mount-name strong,.dir-name span,.directory-path span { overflow:hidden; white-space:nowrap; text-overflow:ellipsis; }
.percent { margin-left:auto; font-size:24px; line-height:1; }
.percent small { font-size:14px; }
.card-meta,.amount { display:flex; align-items:baseline; justify-content:space-between; gap:6px; }
.card-meta { flex-wrap:wrap; font-size:12px; }
.card-meta b,.amount b { color:var(--foreground); font-weight:550; }
.rail { display:block; height:4px; overflow:hidden; border-radius:4px; background:var(--disk-track); }
.mount-card>.rail { height:6px; }
.rail i { display:block; height:100%; background:var(--success); border-radius:inherit; }
.rail i.high { background:var(--warning); }
.mount-grid { display:grid; grid-template-columns:minmax(0,1fr) minmax(140px,1.2fr) 82px 15px; gap:12px; align-items:center; padding:0 13px; }
.column-head { font-size:11px; }
.mount-grid.column-head { margin-bottom:8px; }
.mount-list,.directory-list { overflow:auto; }
.mount-list { max-height:220px; }
.mount-row { width:100%; min-height:52px; text-align:left; color:var(--foreground); }
.mount-row+.mount-row,.dir-row { border-top:1px solid var(--toolbar-divider); }
.mount-row:hover,.mount-card:hover,.dir-row:hover { background-color:var(--menu-hover); }
.mount-row[aria-pressed=true] { background:var(--toolbar-active-background); box-shadow:inset 3px 0 var(--success); }
.mount-row[aria-pressed=true] .mount-name svg,.check { color:var(--success); }
.mount-name svg,.dir-name svg,.directory-path svg { color:var(--muted-foreground); }
.volume { display:grid; gap:5px; font-size:11px; }
.inode { font-size:12px; }
.disk-toolbar { display:flex; align-items:center; gap:6px; margin:22px 0 10px; }
.directory-path { flex:1; font-size:14px; }
.disk-toolbar .button { flex:none; }
.disk-toolbar .button svg,.disk-footer .button svg,.size-label svg { width:13px; height:13px; }
.disk-toolbar .scan-button { background:color-mix(in srgb,var(--success) 17%,var(--toolbar-control-background)); border-color:color-mix(in srgb,var(--success) 35%,var(--toolbar-divider)); color:var(--foreground); }
.directory-list { max-height:clamp(220px,45vh,480px); }
.dir-grid { display:grid; grid-template-columns:minmax(0,1fr) minmax(40px,14%) 78px 24px; align-items:center; column-gap:10px; padding:0 10px; }
.dir-head { position:sticky; top:0; min-height:29px; background:var(--toolbar-background); z-index:1; }
.size-label { display:inline-flex; align-items:center; justify-content:flex-end; white-space:nowrap; }
.dir-select { display:grid; grid-template-columns:subgrid; grid-column:span 3; align-items:center; min-width:0; min-height:39px; text-align:left; color:var(--foreground); }
.dir-select .right { font-size:12px; color:var(--muted-foreground); }
.dir-select .rail i { background:var(--muted-foreground); }
.enter-dir.button { width:24px; height:28px; color:var(--muted-foreground); }
.disk-footer { display:flex; justify-content:flex-end; margin-top:10px; }
@container(max-width:460px) {
  .mount-grid { grid-template-columns:minmax(0,1fr) minmax(105px,1.35fr) 56px 13px; gap:6px; padding-inline:8px; }
  .amount { flex-wrap:wrap; gap:0 4px; }
  .mount-name { gap:4px; }
  .dir-grid { grid-template-columns:minmax(0,1fr) 73px 24px; column-gap:6px; }
  .dir-select { grid-column:span 2; }
  .relative { display:none; }
}
</style>
