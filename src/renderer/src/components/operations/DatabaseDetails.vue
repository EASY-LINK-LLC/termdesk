<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { DockerDatabase } from '../../../../shared/dockerDatabase'
import Button from '../ui/Button.vue'
import { read, errorText } from './client'

const props=defineProps<{session:string;product:DockerDatabase;instance:{id:string;state:string;managed?:boolean;ports?:string;status?:string};enabled:boolean}>()
const emit=defineEmits<{busy:[boolean];remove:[]}>()
const loading=ref(false), failure=ref(''), metrics=ref<Record<string,number>>()
const health=computed(()=>{
  const status=props.instance.status??''
  if(props.instance.state!=='RUNNING')return '未运行'
  if(status.includes('(healthy)'))return '健康'
  if(status.includes('(unhealthy)'))return '不健康'
  return status.includes('starting')?'检查中':'未配置'
})
const samples=computed(()=>{
  const m=metrics.value
  if(!m)return []
  return props.product==='redis'
    ? [['客户端',m.connected_clients],['内存占用',(m.used_memory/1048576).toFixed(1)+' MiB'],['AOF',m.aof_enabled?'开启':'关闭'],['累计淘汰键',m.evicted_keys]]
    : [['连接数 / 上限',m.connections+' / '+m.limit],[props.product==='mysql'?'业务库':'非模板库',m.databases],
      props.product==='mysql'?['只读模式',m.readonly?'开启':'关闭']:['恢复模式',m.recovery?'是':'否']]
})
watch(()=>props.instance,()=>{failure.value='';metrics.value=undefined})
async function inspect(){
  const current=props.instance
  if(!props.enabled||loading.value||!current.managed||current.state!=='RUNNING')return
  loading.value=true;emit('busy',true);failure.value='';metrics.value=undefined
  try{
    const data=await read(props.session,'databaseMetrics',{id:current.id,product:props.product})
    if(current===props.instance)metrics.value=data
  }catch(e){if(current===props.instance)failure.value=errorText(e)}
  finally{loading.value=false;emit('busy',false)}
}
</script>
<template>
  <section class="instance">
    <div class="facts">
      <div><small>健康检查</small><span :class="{ok:health==='健康',bad:health==='不健康'}">{{health}}</span></div>
      <div><small>端口映射</small><code>{{instance.ports||'暂无映射'}}</code></div>
    </div>
    <template v-if="instance.managed">
      <div class="actions">
        <Button size="sm" :disabled="!enabled||loading||instance.state!=='RUNNING'" @click="inspect">{{loading?'读取中…':metrics?'刷新指标':'查看运行指标'}}</Button>
        <Button size="sm" variant="ghost" class="bad" :disabled="!enabled||loading" @click="emit('remove')">移除容器…</Button>
      </div>
      <p v-if="failure" class="op-error" role="alert">{{failure}}</p>
      <div v-if="metrics" class="facts samples">
        <div v-for="[key,value] in samples" :key="key"><small>{{key}}</small><strong>{{value}}</strong></div>
      </div>
    </template>
  </section>
</template>
<style scoped>
.instance{display:grid;gap:10px;margin:0 0 12px}
.facts,.actions{display:flex;align-items:flex-start;gap:10px 18px;flex-wrap:wrap}
.facts div{display:grid;gap:3px;font-size:12px;overflow-wrap:anywhere;user-select:text}
.facts small{color:var(--muted-foreground);font-size:11px}
.samples{padding:10px;background:var(--toolbar-control-background);border-radius:8px;justify-content:space-between}
.samples strong{font-size:14px;font-variant-numeric:tabular-nums}
.actions{justify-content:space-between;gap:6px}
.bad{color:var(--destructive)}.ok{color:var(--success)}
</style>
