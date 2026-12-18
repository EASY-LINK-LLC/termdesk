<script setup lang="ts">
import { notify } from '../../tips'
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { Server, Play, RotateCw, RefreshCw, Square, Globe, Network, ChevronRight, FileText, FilePlus, Trash2 } from '@lucide/vue'
import type { NginxAction, NginxSite, OpsResponse } from '../../../../shared/operations'
import Button from '../ui/Button.vue'
import Dialog from '../ui/Dialog.vue'
import RootSessionNotice from '../RootSessionNotice.vue'
import NginxConfigDialog from './NginxConfigDialog.vue'
import ToolHeader from './ToolHeader.vue'
import { read, errorText } from './client'

const props = defineProps<{session:string; version:string; root:boolean|null; visible:boolean}>()
const emit = defineEmits<{back:[];refresh:[];remove:[]}>()
const info = ref<OpsResponse['nginxOverview']>()
const loading = ref(false), active = ref<NginxAction>(), confirm = ref<NginxAction>()
const showConfig = ref(false), expanded = ref<number>(), failure = ref('')
const query=ref(''), dialog=ref(false), opening=ref(false), pending=ref(false)
const file=ref<OpsResponse['nginxSiteRead'] & {path:string}>()
const config = computed(()=>info.value?.config)
const sites=computed(()=>config.value?.sites.filter(s=>[...s.names,...s.listen,...s.proxies,...s.roots,s.file].join(' ').toLowerCase().includes(query.value.trim().toLowerCase()))??[])
async function edit(path?:string){
  file.value=undefined
  const current=revision
  opening.value=true
  try{
    if(path){
      const result=await read(props.session,'nginxSiteRead',{path})
      if(current!==revision)return
      file.value={path,...result}
    }
    if(current===revision)dialog.value=true
  }catch(e){if(current===revision)notify('打开站点失败：'+errorText(e),'error')}
  finally{opening.value=false}
}
function closeEditor(){dialog.value=false;file.value=undefined}
function written(){
  closeEditor();pending.value=true;query.value='';expanded.value=undefined
  void refresh()
}
const actions = [
  {id:'start', label:'启动', icon:Play}, {id:'reload', label:'重载配置', icon:RotateCw},
  {id:'restart', label:'重启', icon:RefreshCw}, {id:'stop', label:'停止', icon:Square}
] as const
const labels = {start:'启动',reload:'重载配置',restart:'重启',stop:'停止'}
const state = computed(()=>({running:'运行中',stopped:'已停止',unknown:'状态未知'}[info.value?.state ?? 'unknown']))
function siteName(s:NginxSite){return s.names.filter(n=>n && n!=='_').join('、') || (s.default?'默认站点':s.names.join('、') || '未命名站点')}
function siteType(s:NginxSite){return s.redirect?'重定向':s.proxies.length?'反向代理':s.roots.length?'静态网站':'虚拟主机'}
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
  void refresh().then(()=>{if(props.visible)emit('refresh')})
}
function allowed(op:NginxAction){
  return props.root && !loading.value && !opening.value && !active.value && info.value?.state===(op==='start'?'stopped':'running')
}
async function apply(op:NginxAction){
  if(!allowed(op))return
  const session=props.session
  confirm.value=undefined;active.value=op;failure.value=''
  try {
    await read(session,'nginxAction',{action:op})
    if(op!=='stop')pending.value=false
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
  ++revision;closeEditor();info.value=undefined;expanded.value=undefined;confirm.value=undefined;showConfig.value=false
  failure.value=''
  if(props.visible && !active.value)void refresh()
},{immediate:true})
onBeforeUnmount(()=>{++revision})
</script>
<template>
  <div class="nginx-manager">
    <ToolHeader title="常用软件 › Nginx" refresh-label="刷新 Nginx 状态和配置" :refreshing="loading" :busy="!!active||opening" @back="emit('back')" @refresh="reload"/>
    <div class="identity"><span class="server-icon"><Server/></span><div><h2>Nginx</h2><small>已安装 {{version}} · nginx.service（systemctl）</small></div><span class="op-state" :class="{running:info?.state==='running'}">{{loading&&!info?'读取中…':state}}</span></div>
    <RootSessionNotice v-if="root===false"/><p v-else-if="root===null" class="op-note">请回到空闲终端后刷新权限。</p>
    <div class="nginx-actions">
      <Button v-for="op in actions" :key="op.id" size="sm" :class="op.id" :disabled="!allowed(op.id)" @click="choose(op.id)"><component :is="op.icon"/>{{active===op.id?'执行中…':op.label}}</Button>
      <Button size="sm" :disabled="!!active||opening||loading" @click="edit()"><FilePlus/>生成配置</Button>
      <Button size="sm" class="remove" :disabled="!!active || !root" @click="emit('remove')"><Trash2/>卸载…</Button>
    </div>
    <p v-if="pending" class="op-note pending">配置已写入，{{info?.state==='stopped'?'启动':'重载配置'}}后生效。</p>
    <p v-if="failure" class="op-error" role="alert">{{failure}}</p>
    <p v-if="info?.statusError" class="op-error" role="alert">读取服务状态失败：{{info.statusError}}</p>
    <p v-if="info?.error" class="op-error" role="alert">读取配置失败：{{info.error}}</p>
    <template v-if="config">
      <div class="overview">
        <div><strong>{{config.sites.length}}</strong><small>站点配置块</small></div>
        <div><strong>{{config.sites.filter(s=>s.ssl).length}}</strong><small>启用 TLS</small></div>
        <div><strong>{{config.workers||'1'}}</strong><small>工作进程</small></div>
      </div>
      <button class="main-file" @click="showConfig=true"><FileText/><span>{{config.path}}</span><strong>查看主配置</strong></button>
      <div class="section-title"><h3>站点</h3><input v-model="query" class="input" placeholder="搜索域名、端口或路径" aria-label="搜索站点" @input="expanded=undefined" autocorrect="off" autocapitalize="off" spellcheck="false"/></div>
      <div v-if="sites.length" class="op-box">
        <div v-for="(site,i) in sites" :key="i" class="site">
          <button class="op-row" :aria-expanded="expanded===i" @click="expanded=expanded===i?undefined:i">
            <component :is="site.proxies.length?Network:Globe"/>
            <span><b>{{siteName(site)}}</b><small>{{siteType(site)}} · {{site.file.split('/').pop()}}</small></span>
            <code>{{site.ssl?'TLS · ':''}}{{site.listen.join(' · ')}}</code><ChevronRight :class="{down:expanded===i}"/>
          </button>
          <dl v-if="expanded===i" class="facts site-details">
            <div v-if="site.roots.length&&!site.redirect"><dt>网站目录</dt><dd>{{site.roots.join(' · ')}}</dd></div>
            <div v-if="site.proxies.length"><dt>代理目标</dt><dd>{{site.proxies.join(' · ')}}</dd></div>
            <div><dt>配置来源</dt><dd>{{site.file}}</dd></div>
            <Button v-if="site.file!==config.path" size="sm" :disabled="!root||opening||!!active" @click="edit(site.file)">编辑站点文件</Button>
            <Button v-else size="sm" @click="showConfig=true">查看主配置</Button>
          </dl>
        </div>
      </div>
      <p v-else class="op-note">{{query?'没有匹配的站点':'暂无 HTTP 站点，可点击「生成配置」添加。'}}</p>
    </template>
    <NginxConfigDialog v-if="visible&&dialog" :session="session" :directory="info?.statusError?'':config?.directory" :file="file" :root="root" @close="closeEditor" @written="written"/>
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
.overview{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));margin-top:16px;background:var(--toolbar-control-background);border-radius:10px;padding:12px 0}
.overview div{padding:0 12px;display:grid;gap:2px}
.overview div+div{border-left:1px solid var(--toolbar-divider)}
.overview strong{font-size:17px;overflow-wrap:anywhere}
.overview small,.main-file{font-size:12px;color:var(--muted-foreground)}
.main-file{display:flex;align-items:center;gap:7px;text-align:left;width:100%;padding:10px 3px 0}
.main-file svg{width:15px;flex:none}
.main-file span{overflow-wrap:anywhere;flex:1}
.main-file strong,.pending{color:var(--primary)}
.section-title input{height:30px;font-size:12px;width:min(70%,220px)}
.site .op-row{padding-block:9px}
.site b,.site small{white-space:normal;overflow-wrap:anywhere}
.site-details .button{margin:4px 8px}
</style>
