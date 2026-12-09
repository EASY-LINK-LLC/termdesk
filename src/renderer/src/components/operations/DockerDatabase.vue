<script setup lang="ts">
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

const props=defineProps<{session:string;product:DockerDatabase;visible:boolean;inventory?:OpsResponse['softwareInventory'];inventoryError:string}>()
const emit=defineEmits<{back:[];refresh:[];terminal:[]}>()
const spec=dockerDatabases[props.product]
const tag=ref<string>(spec.tags[0]), port=ref(String(spec.port)), submitting=ref(false), removeId=ref('')
const containers=computed(()=>props.inventory?.databases?.containers[props.product]??[])
const managed=computed(()=>containers.value.find(c=>c.managed))
const error=computed(()=>props.inventoryError || props.inventory?.databases?.error)
const ready=computed(()=>!!props.inventory?.databases && !!props.inventory.terminalRoot && !error.value && !submitting.value)
const validPort=computed(()=>/^\d{1,5}$/.test(port.value) && Number(port.value)>0 && Number(port.value)<=65535)
const portTouched=ref(false), configOpen=ref(false)
watch(()=>props.visible,visible=>{if(!visible){removeId.value='';configOpen.value=false}})
let disposed=false
onBeforeUnmount(()=>{disposed=true})
async function submit(action:DatabaseAction) {
  if(!ready.value)return
  submitting.value=true;removeId.value=''
  try {
    emit('terminal')
    await read(props.session,'dockerDatabase',action)
    if(!disposed)notify(action.action==='deploy'?'Docker Compose 部署命令执行完成':'已移除容器，数据已保留')
  } catch(e) {
    if(!disposed)notify(errorText(e),'error')
  } finally {
    if(!disposed){submitting.value=false;emit('refresh')}
  }
}
</script>
<template>
  <ToolHeader :title="softwareNames[product]" back-label="返回软件列表" refresh-label="刷新容器状态" :busy="submitting" @back="emit('back')" @refresh="emit('refresh')"/>
  <div class="database-form">
    <RootSessionNotice v-if="inventory?.terminalRoot===false"/>
    <p v-else-if="inventory?.terminalRoot===null" class="op-note">请回到空闲终端后刷新权限。</p>
    <p v-if="error" class="op-error" role="status">{{error}}</p>
    <p v-if="inventory && Object.keys(inventory.products[product]).length" class="op-note">检测到已有系统包，Docker 部署使用独立的数据目录。</p>
    <div v-if="containers.length" class="op-box">
      <div v-for="container in containers" :key="container.id" class="container-row">
        <strong>{{container.name}}</strong><small>{{container.image}} · {{container.state}}</small>
      </div>
    </div>
    <p class="op-note">Docker Compose 项目目录 <code>/etc/termdesk/databases/{{product}}</code>。数据库文件保存在 data/，连接密码保存在 .env。</p>
    <template v-if="!managed">
      <label>官方镜像<Select v-model="tag" label="官方镜像" :disabled="submitting" :options="spec.tags.map(t=>({value:t,label:spec.image+':'+t}))"/></label>
      <label>本机监听端口（127.0.0.1）<Input v-model="port" label="本机监听端口" :disabled="submitting" @blur="portTouched=true"/>
        <small v-if="portTouched&&!validPort" class="op-error">请输入 1 至 65535 的端口</small>
      </label>
      <Button size="sm" :disabled="!validPort" @click="configOpen=true">查看与导出 Compose 配置</Button>
      <Button variant="primary" size="sm" :disabled="!ready||!validPort" @click="submit({product,action:'deploy',port:Number(port),tag})">{{submitting?'处理中…':'使用 Docker 部署'}}</Button>
    </template>
    <Button v-else size="sm" :disabled="!ready" @click="removeId=managed.id">移除容器…</Button>
  </div>
  <SoftwareConfig v-if="configOpen" :product="product" :file="databaseCompose(product,Number(port),tag)" @close="configOpen=false"/>
  <Dialog :open="!!removeId" :title="'移除 '+softwareNames[product]+' 容器'" description="将停止并移除这个 TermDesk 容器，保留服务器上的数据和密码文件。" @update:open="removeId=''">
    <template #footer><Button @click="removeId=''">取消</Button><Button variant="destructive" :disabled="!ready||managed?.id!==removeId" @click="submit({product,action:'remove',containerId:removeId})">确认移除</Button></template>
  </Dialog>
</template>
<style scoped>
.database-form,.database-form label,.container-row{display:grid;gap:8px;min-width:0}.database-form{gap:12px}.container-row{padding:8px 10px}.container-row+.container-row{border-top:1px solid var(--toolbar-divider)}.container-row small{color:var(--muted-foreground)}.database-form code{overflow-wrap:anywhere}
</style>
