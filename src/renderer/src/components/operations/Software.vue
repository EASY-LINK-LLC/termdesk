<script setup lang="ts">
import { notify } from '../../tips'
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { dockerEngineVersion, softwareNames, type SoftwareCatalog, type SoftwareChoice, type SoftwareId } from '../../../../shared/software'
import type { OpsResponse } from '../../../../shared/operations'
import { ROOT_SESSION_REQUIRED } from '../../../../shared/linuxAccount'
import RootSessionNotice from '../RootSessionNotice.vue'
import { read, errorText } from './client'
import ToolHeader from './ToolHeader.vue'
import NginxConfigDialog from './NginxConfigDialog.vue'
import NginxManager from './NginxManager.vue'
import ServiceManager from './ServiceManager.vue'
import SoftwareConfig from './SoftwareConfig.vue'
import Dialog from '../ui/Dialog.vue'
import Select from '../ui/Select.vue'
import Button from '../ui/Button.vue'

const props=defineProps<{session:string;product:SoftwareId;visible:boolean;backLabel:string;inventory?:OpsResponse['softwareInventory'];inventoryError:string}>()
const emit=defineEmits<{back:[];refresh:[];configFile:[path:string]}>()
const removalCommand=ref('')
const configOpen=ref(false),removeOpen=ref(false),removal=ref<string[]>([])
const installed=computed(()=>props.inventory?.products[props.product]??{})
const versionsOpen=ref(false)
const version=computed(()=>props.product==='docker'?dockerEngineVersion(installed.value):Object.values(installed.value)[0])
const showManager=computed(()=>!!version.value&&!versionsOpen.value)
const needsCatalog=computed(()=>!!props.inventory&&!showManager.value)
const catalog=ref<SoftwareCatalog>(), selection=ref('')
const loading=ref(false), submitting=ref(false), error=ref('')
const installOutput=ref('')
const labels={install:'确认安装',same:'已安装',upgrade:'确认升级',downgrade:'确认降级',complete:'确认补全安装'}
let revision=0,disposed=false
onBeforeUnmount(()=>{disposed=true;revision++})
function choiceId(choice:SoftwareChoice){return choice.name+'='+choice.version}
const options=computed(()=>catalog.value?.choices.map(c=>({
  value:choiceId(c),label:c.version+(c.preferred?'（软件源默认）':'')
}))??[])
const selected=computed(()=>catalog.value?.choices.find(c=>choiceId(c)===selection.value))
async function refresh(){
  if(!needsCatalog.value)return
  const request=++revision
  catalog.value=undefined;selection.value='';error.value='';loading.value=true
  try{
    const result=await read(props.session,'softwareVersions',{product:props.product})
    if(request!==revision)return
    catalog.value=result
    const choice=result.choices.find(c=>c.preferred)??result.choices[0]
    if(choice)selection.value=choiceId(choice)
  }catch(e){if(request===revision)error.value=errorText(e)}
  finally{if(request===revision)loading.value=false}
}
async function install(){
  const choice=selected.value,manager=catalog.value?.manager
  if(!props.inventory?.terminalRoot||!choice||!manager||choice.action==='same'||submitting.value)return
  submitting.value=true;error.value=''
  installOutput.value=''
  const unsubscribe=window.termdesk?.ssh?.onEvent(event=>{
    if(!disposed && event.type==='software-install-output' && event.id===props.session)
      installOutput.value=(installOutput.value+event.text).slice(-8192)
  })
  try{
    await read(props.session,'softwareInstall',{product:props.product,manager,choice:{...choice,packages:{...choice.packages}}})
    if(disposed)return
    versionsOpen.value=false
    emit('refresh')
    notify(softwareNames[props.product]+' 安装完成')
  }catch(e){submissionError(e)}
  finally{unsubscribe?.();submitting.value=false}
}
function submissionError(e:unknown){
  const text=errorText(e)
  if(text===ROOT_SESSION_REQUIRED)emit('refresh')
  else notify(text,'error')
}
function reviewRemoval(){
  removalCommand.value=''
  removal.value=Object.keys(installed.value)
  removeOpen.value=true
}
async function copyRemovalCommand(){
  if(!removalCommand.value)return
  try{await navigator.clipboard.writeText(removalCommand.value);notify('已复制卸载命令')}
  catch{notify('复制失败，请手动选择命令复制','error')}
}
async function prepareRemoval(){
  if(!props.inventory?.terminalRoot||!removal.value.length||submitting.value)return
  const packages=Object.fromEntries(removal.value.map(name=>[name,installed.value[name]]))
  submitting.value=true;error.value=''
  try{
    const result=await read(props.session,'softwareRemove',{product:props.product,manager:props.inventory.manager,packages})
    if(!disposed && removeOpen.value)removalCommand.value=result.command
  }catch(e){submissionError(e)}
  finally{submitting.value=false}
}
watch(()=>props.visible,visible=>{if(!visible){removeOpen.value=false;configOpen.value=false}})
watch([()=>props.product,()=>props.session,needsCatalog],([,,needed])=>{
  if(needed)void refresh()
  else {revision++;loading.value=false;catalog.value=undefined;error.value=''}
},{immediate:true})
</script>

<template>
  <template v-if="showManager && inventory && (product==='supervisor' || product==='docker')">
    <ServiceManager v-if="visible" :config-open="configOpen||removeOpen" :key="session+product" :session="session" :product="product" :version="version!" :back-label="backLabel" :root="inventory.terminalRoot" :busy="submitting"
      @back="emit('back')" @refresh="emit('refresh')" @generate="configOpen=true" @versions="versionsOpen=true" @remove="reviewRemoval" @config-file="emit('configFile',$event)"/>
  </template>
  <template v-else-if="showManager && inventory">
    <NginxManager :key="session" :session="session" :version="Object.values(installed)[0]" :root="inventory.terminalRoot" :visible="visible" @back="emit('back')" @refresh="emit('refresh')" @remove="reviewRemoval"/>
    <p v-if="error" class="op-error" role="alert">{{error}}</p>
  </template>
  <template v-else-if="!inventory">
    <ToolHeader :title="softwareNames[product]" :back-label="backLabel" refresh-label="刷新安装状态" :refreshing="!inventoryError" @back="emit('back')" @refresh="emit('refresh')"/>
    <p :class="inventoryError?'op-error':'op-note'" role="status">{{inventoryError||'正在读取安装状态…'}}</p>
  </template>
  <template v-else>
  <ToolHeader :title="softwareNames[product]" :back-label="versionsOpen?'返回管理页':backLabel" refresh-label="刷新软件版本" :refreshing="loading" :busy="submitting" @back="versionsOpen?versionsOpen=false:emit('back')" @refresh="emit('refresh');refresh()"/>
  <div class="software-form">
    <RootSessionNotice v-if="inventory?.terminalRoot===false"/>

    <div v-if="product!=='docker'||Object.keys(installed).length" class="software-actions"><Button v-if="product!=='docker'" size="sm" @click="configOpen=true">生成配置</Button><Button v-if="Object.keys(installed).length" size="sm" :disabled="submitting||!inventory?.terminalRoot" @click="reviewRemoval">卸载…</Button></div>
    <p v-if="product==='docker'" class="op-note">包含 Docker Compose 插件</p>
    <p v-if="loading" class="op-note" role="status">正在同步官方软件源并查询版本…</p>
    <p v-if="inventoryError" class="op-error" role="status">{{inventoryError}}</p>
    <section v-if="inventory"><h3>安装状态</h3>
        <p v-if="product==='docker' && !version && Object.keys(installed).length" class="op-note">仅安装组件，尚未安装 Docker 引擎</p>
        <div v-if="Object.keys(installed).length" class="op-box"><div v-for="(version,name) in installed" :key="name" class="package-line"><span>{{name}}</span><code>{{version}}</code></div></div>
        <p v-else class="op-note">{{inventory.manager==='none'?'当前系统没有 APT 或 DNF':'未安装'}}</p>
      </section>
    <template v-if="catalog">
      <label v-if="options.length">目标版本<Select v-model="selection" label="目标版本" :options="options" :disabled="submitting"/></label>
      <p v-else class="op-note">{{catalog.reason}}</p>
      <template v-if="selected">
        <section><h3>本次软件包</h3><div class="op-box"><div v-for="(version,name) in selected.packages" :key="name" class="package-line"><span>{{name}}</span><code>{{version}}</code></div></div></section>
        <div class="op-actions"><Button variant="primary" size="sm" :disabled="submitting||!inventory?.terminalRoot||selected.action==='same'" @click="install">{{submitting?'处理中…':labels[selected.action]}}</Button></div>
      </template>
    </template>
    <pre v-if="installOutput" class="op-log install-output" aria-label="最近安装输出">{{installOutput.trimEnd()}}</pre>
    <p v-if="error" class="op-error" role="alert">{{error}}</p>
  </div>
  </template>
  <NginxConfigDialog v-if="visible&&configOpen&&product==='nginx'" :session="session" @close="configOpen=false"/>
  <SoftwareConfig v-else-if="visible&&configOpen" :key="session" :session="session" :root="inventory?.terminalRoot" :product="product" @close="configOpen=false"/>
  <Dialog :open="visible&&removeOpen" :title="'卸载 '+softwareNames[product]" description="仅生成命令。执行卸载前请核对软件包和依赖，相关服务可能停止。" @update:open="removeOpen=false">
    <p v-if="removalCommand">请核对目标主机和软件包，自行执行以下命令。完成后刷新列表。</p>
    <code v-if="removalCommand" class="removal-command">{{removalCommand}}</code>
    <div v-else class="software-remove"><label v-for="(version,name) in installed" :key="name"><input v-model="removal" :disabled="submitting" type="checkbox" :value="name"/><span>{{name}}</span><code>{{version}}</code></label></div>
    <template #footer><Button @click="removeOpen=false">{{removalCommand?'关闭':'取消'}}</Button><Button v-if="!removalCommand" :disabled="!inventory?.terminalRoot||!removal.length||submitting" @click="prepareRemoval">生成卸载命令</Button><Button v-else @click="copyRemovalCommand">复制命令</Button></template>
  </Dialog>
</template>

<style scoped>
.removal-command{display:block;overflow-wrap:anywhere;user-select:all}.software-actions,.software-remove label{display:flex;align-items:center;gap:8px}.software-remove label{padding:6px 0;overflow-wrap:anywhere}.software-remove code{margin-left:auto}.software-form{display:grid;gap:12px}
.software-form label{display:grid;gap:6px}
.software-form h3{margin:0 0 6px}
.software-form .op-note,.software-form .op-actions{margin:0}
.install-output{max-height:14rem;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere}
.package-line{display:flex;align-items:baseline;justify-content:space-between;gap:8px;padding:8px 10px;overflow-wrap:anywhere}
.package-line+.package-line{border-top:1px solid var(--toolbar-divider)}
.package-line code{min-width:0;text-align:right;font-size:12px;color:var(--muted-foreground)}
</style>
