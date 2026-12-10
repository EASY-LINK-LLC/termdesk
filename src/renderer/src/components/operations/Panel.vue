<script setup lang="ts">
import {computed, ref} from 'vue'
import {Activity,Layers,HardDrive,Container,ArrowUpDown,SlidersHorizontal,UserPlus,UserMinus,ChevronRight} from '@lucide/vue'
import { accountToolNames } from './accountToolNames'
import Logs from './Logs.vue'
import SoftwareManager from './SoftwareManager.vue'
import Disk from './Disk.vue'
import LinuxTuning from './LinuxTuning.vue'
import Network from './Network.vue'
const props=defineProps<{session:string;visible:boolean}>()
const emit=defineEmits<{terminal:[];account:[tool:'init'|'cleanup'];directory:[path:string];file:[path:string];configFile:[path:string]}>()
const sections=[
 {title:'系统服务',items:[{name:'systemd',icon:Activity},{name:'Supervisor',icon:Layers}]},
 {title:'主机诊断',items:[{name:'磁盘占用',icon:HardDrive},{name:'Docker 容器',icon:Container},{name:'Linux 参数优化',icon:SlidersHorizontal}]},
 {title:'网络',items:[{name:'查看网络',icon:ArrowUpDown}]},
]
const current=ref('')
const shortcut=computed(()=>current.value==='Supervisor'?'supervisor':current.value==='Docker 容器'?'docker':undefined)
</script>
<template>
 <SoftwareManager v-if="shortcut" :key="session+shortcut" :initial-product="shortcut" :session="session" :visible="visible" @back="current=''" @terminal="emit('terminal')" @config-file="emit('configFile',$event)"/>
 <section v-else class="ops-panel" :class="{'ops-subpage':current}" :aria-label="current || '运维工具'">
 <template v-if="!current">
   <section>
     <h3>账户管理</h3>
     <div class="op-box">
       <button type="button" class="op-row" @click="emit('account','init')"><UserPlus/><span>{{accountToolNames.init}}</span><ChevronRight/></button>
       <button type="button" class="op-row" @click="emit('account','cleanup')"><UserMinus/><span>{{accountToolNames.cleanup}}</span><ChevronRight/></button>
     </div>
   </section>
   <section v-for="group in sections" :key="group.title"><h3>{{group.title}}</h3><div class="op-box"><button v-for="tool in group.items" :key="tool.name" class="op-row" @click="current=tool.name"><component :is="tool.icon"/><span>{{tool.name}}</span><ChevronRight/></button></div></section></template>
 <Disk @file="emit('file',$event)" v-else-if="current==='磁盘占用'" v-show="props.visible" :visible="props.visible" :session="session" :title="current" @back="current=''" @directory="emit('directory',$event)"/>
 <template v-else-if="props.visible"><Logs v-if="current==='systemd'" :key="current" :session="session" :title="current" @back="current=''" :docker="false" :supervisor="false" @config-file="emit('configFile',$event)"/>
 <LinuxTuning v-else-if="current==='Linux 参数优化'" :key="session" :session="session" :title="current" @back="current=''"/>
 <Network v-else-if="current==='查看网络'" :session="session" :title="current" @back="current=''"/></template>
</section></template>
