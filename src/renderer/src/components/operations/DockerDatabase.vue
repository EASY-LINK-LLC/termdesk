<script setup lang="ts">
import { Database,Table2,Layers,ChevronRight } from '@lucide/vue'
import ManagedProcesses from './ManagedProcesses.vue'
import DatabaseDetails from './DatabaseDetails.vue'
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { databaseCompose, dockerDatabases, type DatabaseAction, type DockerDatabase } from '../../../../shared/dockerDatabase'
import { softwareNames } from '../../../../shared/software'
import type { OpsResponse } from '../../../../shared/operations'
import { notify } from '../../tips'
import { read, errorText } from './client'
import SoftwareConfig from './SoftwareConfig.vue'
import ToolHeader from './ToolHeader.vue'
import Button from '../ui/Button.vue'
import Input from '../ui/Input.vue'
import Select from '../ui/Select.vue'
import Dialog from '../ui/Dialog.vue'
import RootSessionNotice from '../RootSessionNotice.vue'

const props=defineProps<{session:string;product:DockerDatabase;visible:boolean;refreshing:boolean;inventory?:OpsResponse['softwareInventory'];inventoryError:string}>()
const emit=defineEmits<{back:[];refresh:[];terminal:[]}>()
const spec=dockerDatabases[props.product]
const profile={
  mysql:{icon:Database,account:'root',check:'MySQL · SELECT 1',description:'InnoDB 数据目录持久化'},
  postgresql:{icon:Table2,account:'postgres',check:'PostgreSQL · SELECT 1',description:'共享内存 256 MiB · PGDATA 持久化'},
  redis:{icon:Layers,account:'default',check:'Redis · PING',description:'AOF 持久化 · 每秒同步到磁盘'}
}[props.product]
const project='/etc/termdesk/databases/'+props.product
const operating=ref(false), inspecting=ref(false), review=ref(false)
const tag=ref<string>(spec.tags[0]), port=ref(String(spec.port)), submitting=ref(false), removeId=ref('')
const busy=computed(()=>props.refreshing||operating.value||submitting.value||inspecting.value)
const containers=computed(()=>props.inventory?.databases?.containers[props.product]??[])
const managed=computed(()=>containers.value.find(c=>c.managed))
const error=computed(()=>props.inventoryError || props.inventory?.databases?.error)
const deployment=computed(()=>{
  if(error.value)return 'Docker 状态未知'
  if(!props.inventory)return '读取中…'
  if(!props.inventory.databases)return 'Docker 状态未知'
  return containers.value.length?'已部署':'未部署'
})
const ready=computed(()=>!!props.inventory?.databases && !!props.inventory.terminalRoot && !error.value && !busy.value)
const validPort=computed(()=>/^\d{1,5}$/.test(port.value) && Number(port.value)>0 && Number(port.value)<=65535)
const portTouched=ref(false), configOpen=ref(false)
watch(()=>props.visible,visible=>{if(!visible){removeId.value='';configOpen.value=false;review.value=false}})
let disposed=false
onBeforeUnmount(()=>{disposed=true})
async function submit(action:DatabaseAction) {
  if(!ready.value || (action.action==='deploy'?!!managed.value||!validPort.value:managed.value?.id!==action.containerId))return
  review.value=false
  submitting.value=true;removeId.value=''
  try {
    emit('terminal')
    await read(props.session,'dockerDatabase',action)
    if(!disposed)notify(action.action==='deploy'?'数据库已部署并通过健康检查':'已移除容器，数据已保留')
  } catch(e) {
    if(!disposed)notify(errorText(e),'error')
  } finally {
    if(!disposed){submitting.value=false;emit('refresh')}
  }
}
</script>
<template>
  <ToolHeader :title="'常用软件 › '+softwareNames[product]" refresh-label="刷新容器状态" :refreshing="refreshing" :busy="operating||inspecting||submitting" @back="emit('back')" @refresh="emit('refresh')"/>
  <div class="database-form">
    <div class="identity">
      <span class="icon"><component :is="profile.icon"/></span>
      <div><h2>{{softwareNames[product]}}</h2><small>Docker Compose · {{containers.length}} 个实例</small></div>
      <span class="op-state" role="status">{{deployment}}</span>
    </div>
    <RootSessionNotice v-if="inventory?.terminalRoot===false"/>
    <p v-else-if="inventory?.terminalRoot===null" class="op-note">请回到空闲终端后刷新权限。</p>
    <p v-if="error" class="op-error" role="status">{{error}}</p>
    <p v-if="inventory && Object.keys(inventory.products[product]).length" class="op-note">检测到已有系统包，Docker 部署使用独立的数据目录。</p>
    <details v-if="!managed" :open="!containers.length">
      <summary><ChevronRight/>部署新实例</summary>
      <div class="op-box setup">
        <label>官方镜像<Select v-model="tag" label="官方镜像" :disabled="busy" :options="spec.tags.map(t=>({value:t,label:spec.image+':'+t}))"/></label>
        <label>本机端口<Input v-model="port" inputmode="numeric" label="本机监听端口" :disabled="busy" :aria-invalid="portTouched&&!validPort" @blur="portTouched=true"/></label>
        <small v-if="portTouched&&!validPort" class="op-error">请输入 1 至 65535 的端口</small>
        <div><small>端口映射</small><code>127.0.0.1:{{validPort?port:'…'}} → {{spec.port}}</code></div>
        <div><small>健康检查</small><span>{{profile.check}}</span></div>
        <div><small>存储策略</small><span>{{profile.description}}</span></div>
        <div><small>日志轮转</small><span>20 MB × 5</span></div>
      </div>
      <div class="deploy-actions">
        <Button size="sm" :disabled="!validPort||busy" @click="configOpen=true">查看 Compose</Button>
        <Button variant="primary" size="sm" :disabled="!ready||!validPort" @click="review=true">{{submitting?'部署中…':'部署实例…'}}</Button>
      </div>
    </details>
    <details v-if="managed||!containers.length" :open="!managed" class="paths">
      <summary><ChevronRight/>TermDesk 存储与凭据</summary>
      <div class="op-box">
        <div><small>项目目录</small><code>{{project}}</code></div>
        <div><small>数据挂载</small><code>./data → {{spec.mount}}</code></div>
        <div><small>管理账号</small><span>{{profile.account}}</span></div>
        <div><small>密码位置</small><code>.env · DB_PASSWORD</code></div>
      </div>
      <p class="op-note">仅在服务器本机监听。重新部署会复用数据和凭据，请选择原镜像版本。</p>
    </details>
    <ManagedProcesses v-if="visible&&containers.length" product="docker" :session="session" :root="!!inventory?.terminalRoot&&!error"
      :instances="containers" :paused="refreshing||submitting||inspecting||!!removeId||configOpen||review" @busy="operating=$event" @refresh="emit('refresh')">
      <template #details="{instance}">
        <DatabaseDetails :session="session" :product="product" :instance="instance" :enabled="ready" @busy="inspecting=$event" @remove="removeId=instance.id"/>
      </template>
    </ManagedProcesses>
  </div>
  <SoftwareConfig v-if="configOpen" :product="product" :file="databaseCompose(product,Number(port),tag)" @close="configOpen=false"/>
  <Dialog :open="review" :title="'部署 '+softwareNames[product]+'？'" :description="spec.image+':'+tag+' · 127.0.0.1:'+port+' → '+spec.port" @update:open="review=false">
    <p class="op-note">将在 {{project}} 写入 Compose 配置并启动容器。首次部署自动生成密码。已有数据会保留，请先确认备份。</p>
    <template #footer><Button @click="review=false">取消</Button><Button variant="primary" :disabled="!ready||!validPort||!!managed" @click="submit({product,action:'deploy',port:Number(port),tag})">确认部署</Button></template>
  </Dialog>
  <Dialog :open="!!removeId" :title="'移除 '+softwareNames[product]+' 容器？'" :description="'停止并移除 '+managed?.name+'，现有连接将中断。保留服务器上的配置、数据和密码文件。'" @update:open="removeId=''">
    <template #footer><Button @click="removeId=''">取消</Button><Button variant="destructive" :disabled="!ready||managed?.id!==removeId" @click="submit({product,action:'remove',containerId:removeId})">确认移除</Button></template>
  </Dialog>
</template>
<style scoped>
.database-form{display:grid;grid-template-columns:minmax(0,1fr);gap:14px;margin-top:16px}
.identity,.deploy-actions,summary{display:flex;gap:9px;align-items:center}
.identity h2{font-size:20px;line-height:1.3}
.identity small,.op-box small{color:var(--muted-foreground);font-size:12px}
.identity .icon{display:flex;padding:9px;border-radius:9px;background:var(--toolbar-active-background);color:var(--success)}
.identity .op-state{margin-left:auto;flex:none;border-radius:12px;padding:3px 8px;background:var(--toolbar-control-background);font-size:12px}
summary{cursor:pointer;font-weight:600;font-size:13px;gap:5px}
summary svg{width:14px;height:16px;color:var(--muted-foreground)}
details[open] summary svg{transform:rotate(90deg)}
.op-box{margin-top:9px;padding:2px 12px}
.op-box div,.setup label{display:grid;grid-template-columns:76px minmax(0,1fr);gap:8px;align-items:center;padding:9px 0;overflow-wrap:anywhere;font-size:12px}
.op-box div+div,.setup label+label,.setup label+div{border-top:1px solid var(--toolbar-divider)}
.op-box div{user-select:text}
.setup :deep(.input){width:100%;height:32px;font-size:13px}
.setup .op-error{color:var(--destructive)}
.deploy-actions{margin-top:10px;justify-content:flex-end;flex-wrap:wrap}
.database-form :deep(.managed-processes){margin-top:2px}
@container (max-width:320px){.identity{flex-wrap:wrap}.identity .icon{display:none}.identity h2{font-size:17px}.op-box div,.setup label{grid-template-columns:64px minmax(0,1fr)}}
</style>
