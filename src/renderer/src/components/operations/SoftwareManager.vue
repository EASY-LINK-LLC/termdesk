<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { Container, Globe, Database, Table2, Layers, Workflow, RotateCw, ChevronRight } from '@lucide/vue'
import { softwareNames, type SoftwareId } from '../../../../shared/software'
import type { OpsResponse } from '../../../../shared/operations'
import RootSessionNotice from '../RootSessionNotice.vue'
import { read, errorText } from './client'
import Button from '../ui/Button.vue'
import Software from './Software.vue'

const props=defineProps<{session:string;visible:boolean}>()
defineEmits<{terminal:[]}>()
const icons={docker:Container,nginx:Globe,mysql:Database,postgresql:Table2,redis:Layers,supervisor:Workflow}
const product=ref<SoftwareId>(),inventory=ref<OpsResponse['softwareInventory']>(),error=ref(''),busy=ref(false)
async function refresh(){
  if(busy.value)return
  busy.value=true;error.value=''
  try{inventory.value=await read(props.session,'softwareInventory')}
  catch(e){inventory.value=undefined;error.value=errorText(e)}
  finally{busy.value=false}
}
onMounted(refresh)
</script>

<template>
  <section class="ops-panel software-manager" :class="{'ops-subpage':product}" aria-label="软件管理">
    <Software v-if="product" :key="product" :product="product" :session="session" :inventory="inventory" :inventory-error="error" :visible="visible" @back="product=undefined;refresh()" @refresh="refresh" @terminal="$emit('terminal')"/>
    <template v-else>
      <header><h2>常用软件</h2><Button variant="ghost" size="icon-sm" aria-label="刷新安装状态" title="刷新安装状态" :disabled="busy" @click="refresh"><RotateCw/></Button></header>
      <RootSessionNotice v-if="inventory?.terminalRoot===false" class="root-notice"/>
      <div class="op-box">
        <button v-for="(label,id) in softwareNames" :key="id" type="button" class="op-row" @click="product=id;refresh()">
          <component :is="icons[id]" aria-hidden="true"/>
          <span>{{label}}</span>
          <small>{{inventory?(Object.keys(inventory.products[id]).length?'已安装':'未安装'):busy?'读取中…':'状态未知'}}</small>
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
