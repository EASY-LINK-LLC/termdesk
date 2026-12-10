<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { Container, Globe, Database, Table2, Layers, Workflow, RotateCw, ChevronRight } from '@lucide/vue'
import { dockerEngineVersion, softwareNames, type SoftwareId } from '../../../../shared/software'
import type { ManagedService, OpsResponse } from '../../../../shared/operations'
import RootSessionNotice from '../RootSessionNotice.vue'
import { read, errorText } from './client'
import Button from '../ui/Button.vue'
import DockerDatabase from './DockerDatabase.vue'
import {isDockerDatabase} from '../../../../shared/dockerDatabase'
import Software from './Software.vue'

const props=defineProps<{session:string;visible:boolean;initialProduct?:ManagedService}>()
const emit=defineEmits<{back:[];terminal:[];configFile:[path:string]}>()
const icons={docker:Container,nginx:Globe,mysql:Database,postgresql:Table2,redis:Layers,supervisor:Workflow}
const product=ref<SoftwareId | undefined>(props.initialProduct),inventory=ref<OpsResponse['softwareInventory']>(),error=ref(''),busy=ref(false)
let refreshPending=false
async function refresh(){
  if(busy.value){refreshPending=true;return}
  busy.value=true;error.value=''
  try{inventory.value=await read(props.session,'softwareInventory')}
  catch(e){inventory.value=undefined;error.value=errorText(e)}
  finally{busy.value=false;if(refreshPending){refreshPending=false;void refresh()}}
}
function back(){
  if(props.initialProduct){emit('back');return}
  product.value=undefined
  void refresh()
}
function status(id:SoftwareId) {
  if(!inventory.value)return busy.value?'读取中…':'状态未知'
  if(isDockerDatabase(id)){
    const db=inventory.value.databases
    if(!db || db.error)return 'Docker 状态未知'
    return db.containers[id].length?'已部署':'未部署'
  }
  if(inventory.value.manager==='none')return '无包管理器'
  if(id==='docker' && !dockerEngineVersion(inventory.value.products.docker))
    return Object.keys(inventory.value.products.docker).length?'仅安装组件':'未安装'
  return Object.keys(inventory.value.products[id]).length?'已安装':'未安装'
}
onMounted(refresh)
</script>

<template>
  <section class="ops-panel software-manager" :class="{'ops-subpage':product}" aria-label="软件管理">
    <DockerDatabase v-if="product && isDockerDatabase(product)" :key="session+product" :visible="visible" :session="session" :product="product" :inventory="inventory" :inventory-error="error" @back="back" @refresh="refresh" @terminal="$emit('terminal')"/>
    <Software @config-file="$emit('configFile',$event)" v-else-if="product" :back-label="initialProduct?'返回运维工具':'返回软件列表'" :key="product" :product="product" :session="session" :inventory="inventory" :inventory-error="error" :visible="visible" @back="back" @refresh="refresh" @terminal="$emit('terminal')"/>
    <template v-else>
      <header><h2>常用软件</h2><Button variant="ghost" size="icon-sm" aria-label="刷新安装状态" title="刷新安装状态" :disabled="busy" @click="refresh"><RotateCw/></Button></header>
      <RootSessionNotice v-if="inventory?.terminalRoot===false" class="root-notice"/>
      <div class="op-box">
        <button v-for="(label,id) in softwareNames" :key="id" type="button" class="op-row" @click="product=id;refresh()">
          <component :is="icons[id]" aria-hidden="true"/>
          <span>{{label}}</span>
          <small>{{status(id)}}</small>
          <ChevronRight aria-hidden="true"/>
        </button>
      </div>
      <p v-if="error" class="op-error" role="alert">{{error}}</p>
    </template>
  </section>
</template>
<style scoped>
.root-notice{margin-bottom:10px}
.software-manager>header{display:flex;align-items:center;justify-content:space-between;margin-bottom:10px}
.software-manager h2{margin:0;font-size:14px}
</style>
