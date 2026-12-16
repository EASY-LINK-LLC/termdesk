<script setup lang="ts">
import { ref, watch } from 'vue'
import { Container, Globe, Database, Table2, Layers, Workflow, ChevronRight } from '@lucide/vue'
import { softwareNames, type SoftwareId } from '../../../../shared/software'
import type { OpsResponse } from '../../../../shared/operations'
import { read, errorText } from './client'
import DockerDatabase from './DockerDatabase.vue'
import {isDockerDatabase} from '../../../../shared/dockerDatabase'
import Software from './Software.vue'

const props=defineProps<{session:string;visible:boolean}>()
defineEmits<{terminal:[];configFile:[path:string]}>()
const icons={docker:Container,nginx:Globe,mysql:Database,postgresql:Table2,redis:Layers,supervisor:Workflow}
const product=defineModel<SoftwareId>('product')
const inventory=ref<OpsResponse['softwareInventory']>(),error=ref('')
const refreshing=ref(false)
let revision=0
async function refresh(){
  if(!product.value)return
  const request=++revision
  refreshing.value=true
  error.value=''
  try{
    const result=await read(props.session,'softwareInventory')
    if(request===revision)inventory.value=result
  }catch(e){
    if(request!==revision)return
    inventory.value=undefined
    error.value=errorText(e)
  }finally{if(request===revision)refreshing.value=false}
}
// Returning to the list discards the previous page's permissions and pending result.
watch(product,()=>{
  revision++
  inventory.value=undefined
  error.value=''
  if(product.value)void refresh()
})
</script>

<template>
  <DockerDatabase v-if="product && isDockerDatabase(product)" :key="session+product" :visible="visible" :session="session" :product="product" :inventory="inventory" :refreshing="refreshing" :inventory-error="error" @back="product=undefined" @refresh="refresh" @terminal="$emit('terminal')"/>
  <Software @config-file="$emit('configFile',$event)" v-else-if="product" back-label="返回运维工具" :key="product" :product="product" :session="session" :inventory="inventory" :inventory-error="error" :visible="visible" @back="product=undefined" @refresh="refresh" @terminal="$emit('terminal')"/>
  <section v-else class="software-manager">
    <h3>常用软件</h3>
    <div class="op-box">
      <button v-for="(label,id) in softwareNames" :key="id" type="button" class="op-row" @click="product=id">
        <component :is="icons[id]" aria-hidden="true"/>
        <span>{{label}}</span>
        <ChevronRight aria-hidden="true"/>
      </button>
    </div>
  </section>
</template>
