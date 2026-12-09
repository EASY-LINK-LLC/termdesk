<script setup lang="ts">
import { notify } from '../../tips'
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { Server, Play, RotateCw, RefreshCw, Square, Globe, Network, ChevronRight, FileText, FilePlus, Trash2 } from '@lucide/vue'
import type { NginxAction, NginxSite, OpsResponse } from '../../../../shared/operations'
import Button from '../ui/Button.vue'
import Dialog from '../ui/Dialog.vue'
import RootSessionNotice from '../RootSessionNotice.vue'
import ToolHeader from './ToolHeader.vue'
import { read, errorText } from './client'

const props = defineProps<{session:string; version:string; root:boolean|null; visible:boolean}>()
const emit = defineEmits<{back:[];refresh:[];generate:[];remove:[]}>()
const info = ref<OpsResponse['nginxOverview']>()
const loading = ref(false), active = ref<NginxAction>(), confirm = ref<NginxAction>()
const showConfig = ref(false), expanded = ref<number>(), failure = ref('')
const actions = [
  {id:'start', label:'启动', icon:Play}, {id:'reload', label:'重载配置', icon:RotateCw},
  {id:'restart', label:'重启', icon:RefreshCw}, {id:'stop', label:'停止', icon:Square}
] as const
const labels = {start:'启动',reload:'重载配置',restart:'重启',stop:'停止'}
const config = computed(()=>info.value?.config)
const ports = computed(()=>[...new Set(config.value?.sites.flatMap(s=>s.listen))].join(' · '))
const state = computed(()=>({running:'运行中',stopped:'已停止',unknown:'状态未知'}[info.value?.state ?? 'unknown']))
function siteName(s:NginxSite){return s.names.filter(n=>n && n!=='_').join('、') || (s.default?'默认站点':s.names.join('、') || '未命名站点')}
function siteType(s:NginxSite){return s.proxies.length?'反向代理':s.roots.length?'静态网站':'虚拟主机'}
let revision = 0
async function refresh(){
  const request = ++revision
  loading.value=true
  try {
    const result=await read(props.session,'nginxOverview')
    if(request===revision){info.value=result;failure.value=''}
  } catch(e) {
    if(request===revision){info.value=undefined;failure.value=errorText(e)}
  } finally {if(request===revision)loading.value=false}
}
function reload(){
  failure.value='';expanded.value=undefined
  emit('refresh')
  void refresh()
}
function allowed(op:NginxAction){
  return props.root && !loading.value && !active.value && info.value?.state===(op==='start'?'stopped':'running')
}
async function apply(op:NginxAction){
  if(!allowed(op))return
  const session=props.session
  confirm.value=undefined;active.value=op;failure.value=''
  try {
    await read(session,'nginxAction',{action:op})
    if(session===props.session)notify('Nginx '+labels[op]+'指令已执行')
  } catch(e){if(session===props.session)notify('Nginx '+labels[op]+'失败：'+errorText(e),'error')}
  finally {
    if(session===props.session){active.value=undefined;if(props.visible)await refresh()}
  }
}
function choose(op:NginxAction){
  if(op==='stop'||op==='restart') confirm.value=op
  else void apply(op)
}
watch(()=>[props.session,props.visible] as const,()=>{
  ++revision;info.value=undefined;expanded.value=undefined;confirm.value=undefined;showConfig.value=false
  failure.value=''
  if(props.visible && !active.value)void refresh()
},{immediate:true})
onBeforeUnmount(()=>{++revision})
</script>
<template>
  <div class="nginx-manager">
    <ToolHeader title="软件管理 › Nginx" back-label="返回软件列表" refresh-label="刷新 Nginx 状态和配置" :refreshing="loading" :busy="!!active" @back="emit('back')" @refresh="reload"/>
    <div class="identity"><span class="server-icon"><Server/></span><div><h2>Nginx</h2><small>{{version}} · nginx.service（systemctl）</small></div><span class="op-state" :class="{running:info?.state==='running'}">{{loading&&!info?'读取中…':state}}</span></div>
    <RootSessionNotice v-if="root===false"/><p v-else-if="root===null" class="op-note">请回到空闲终端后刷新权限。</p>
    <div class="nginx-actions">
      <Button v-for="op in actions" :key="op.id" size="sm" :class="op.id" :disabled="!allowed(op.id)" @click="choose(op.id)"><component :is="op.icon"/>{{active===op.id?'执行中…':op.label}}</Button>
      <Button size="sm" :disabled="!!active" @click="emit('generate')"><FilePlus/>生成配置</Button>
      <Button size="sm" class="remove" :disabled="!!active || !root" @click="emit('remove')"><Trash2/>卸载…</Button>
    </div>
    <p v-if="failure" class="op-error" role="alert">{{failure}}</p>
    <p v-if="info?.statusError" class="op-error" role="alert">读取服务状态失败：{{info.statusError}}</p>
    <p v-if="info?.error" class="op-error" role="alert">读取配置失败：{{info.error}}</p>
    <template v-if="config">
      <div class="section-title"><h3>配置概览</h3><Button size="sm" variant="ghost" @click="showConfig=true"><FileText/>查看配置</Button></div>
      <dl class="op-box facts"><div><dt>主配置文件</dt><dd>{{config.path}}</dd></div><div><dt>监听端口</dt><dd>{{ports||'无 HTTP 站点监听'}}</dd></div><div><dt>工作进程数</dt><dd>{{config.workers||'1（默认）'}}</dd></div></dl>
      <div class="section-title"><h3>已配置站点 <span class="count">{{config.sites.length}}</span></h3><small>按 HTTP server 块统计</small></div>
      <div v-if="config.sites.length" class="op-box">
        <div v-for="(site,i) in config.sites" :key="i" class="site">
          <button class="op-row" :aria-expanded="expanded===i" @click="expanded=expanded===i?undefined:i"><component :is="site.proxies.length?Network:Globe"/><span><b>{{siteName(site)}}</b><small>{{siteType(site)}}</small></span><code>{{site.listen.join(' · ')}}</code><ChevronRight :class="{down:expanded===i}"/></button>
          <dl v-if="expanded===i" class="facts site-details"><div v-if="site.roots.length"><dt>网站目录</dt><dd>{{site.roots.join(' · ')}}</dd></div><div v-if="site.proxies.length"><dt>代理目标</dt><dd>{{site.proxies.join(' · ')}}</dd></div><div><dt>配置来源</dt><dd>{{site.file}}</dd></div></dl>
        </div>
      </div><p v-else class="op-note">配置中没有 HTTP 站点。</p>
    </template>
    <Dialog :open="showConfig" title="主配置文件" :description="config?.path" wide @update:open="showConfig=$event"><pre class="op-log">{{config?.text}}</pre></Dialog>
    <Dialog :open="!!confirm" :title="(confirm?labels[confirm]:'')+' Nginx？'" :description="confirm==='stop'?'停止后，此实例上的所有站点将停止服务。':'重启会短暂中断此实例上的站点服务。'" @update:open="confirm=undefined">
      <template #footer><Button @click="confirm=undefined">取消</Button><Button variant="destructive" @click="confirm && apply(confirm)">确认{{confirm?labels[confirm]:''}}</Button></template>
    </Dialog>
  </div>
</template>
<style scoped>
.identity,.section-title,.nginx-actions{display:flex;align-items:center;gap:8px}.identity{margin:16px 0 10px;gap:10px}.identity h2{font-size:20px;line-height:1.3}.identity small,.section-title small,.site small,.facts dt{color:var(--muted-foreground);font-size:12px}.server-icon{padding:9px;display:flex;border-radius:8px;background:var(--toolbar-active-background);color:var(--success)}.server-icon svg{width:22px;height:22px}.identity .op-state{margin-left:auto;background:var(--toolbar-control-background);border:1px solid var(--toolbar-divider);border-radius:12px;font-size:12px;padding:2px 8px}.nginx-actions{flex-wrap:wrap;gap:6px}.nginx-actions .start:enabled{color:var(--success)}.nginx-actions .stop:enabled,.nginx-actions .remove:enabled{color:var(--destructive)}.section-title{margin:20px 0 7px;justify-content:space-between}.section-title h3{margin:0}.count{margin-left:3px;border-radius:5px;padding:1px 5px;background:var(--toolbar-control-background);font-size:11px}
.facts {
  display: block;
  margin: 0;
}
.facts > div {
  display: grid;
  grid-template-columns: 76px minmax(0, 1fr);
  align-items: baseline;
  gap: 8px;
  padding: 7px 10px;
}
.facts dd {
  display: block;
  min-width: 0;
}
.facts>div+div,.site+.site{border-top:1px solid var(--toolbar-divider)}.facts dd,.site code{margin:0;overflow-wrap:anywhere;font:12px/1.5 monospace}.site b,.site small{display:block;text-align:left;max-width:none}.site .down{transform:rotate(90deg)}.site code{max-width:35%;color:var(--muted-foreground)}.site .site-details{padding:0 8px 6px}.site-details>div{padding:4px 8px}.site-details>div+div{border:0}.op-error{white-space:pre-wrap}
</style>
