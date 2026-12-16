<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import type { OpsResponse, SupervisorFileTarget } from '../../../../shared/operations'
import { previewSupervisorConfig, type ConfigIssue } from '../../../../shared/supervisorConfig'
import { notify } from '../../tips'
import Button from '../ui/Button.vue'
import Dialog from '../ui/Dialog.vue'
import { errorText, read } from './client'
import SupervisorConfigEditor from './SupervisorConfigEditor.vue'

const props=defineProps<{session:string;target:SupervisorFileTarget;root:boolean}>()
const emit=defineEmits<{close:[];sftp:[path:string]}>()
const original=ref<OpsResponse['readSupervisorConfig']>()
const text=ref(''), failure=ref('')
const saving=ref(false), discard=ref(false)
const dirty=computed(()=>!!original.value && original.value.text!==text.value)
// Existing files can contain multiple sections or omit optional program settings.
const singleProgram=computed(()=>original.value && !!previewSupervisorConfig(original.value.text).file)
const issues=computed<ConfigIssue[]>(()=>{
  if(!text.value.trim())return [{line:1,message:'配置内容不能为空'}]
  if(text.value.length>65536)return [{line:0,message:'配置不能超过 65536 个字符'}]
  return singleProgram.value ? previewSupervisorConfig(text.value).issues : []
})
const canSave=computed(()=>props.root && dirty.value && !issues.value.length && !saving.value)

async function load(){
  failure.value=''
  try{
    const file=await read(props.session,'readSupervisorConfig',{...props.target})
    text.value=file.text.replace(/\r\n/g,'\n')
    original.value={text:text.value,revision:file.revision}
  }catch(e){failure.value=errorText(e)}
}
function close(){
  if(dirty.value)discard.value=true
  else emit('close')
}
function openSftp(){
  emit('sftp',props.target.path)
  emit('close')
}
async function save(){
  if(!canSave.value || !original.value)return
  saving.value=true
  try{
    await read(props.session,'updateSupervisorConfig',{...props.target,revision:original.value.revision,text:text.value})
    notify('配置已保存，点击「重载」应用变更')
    emit('close')
  }catch(e){notify('保存配置失败：'+errorText(e),'error')}
  finally{saving.value=false}
}
onMounted(load)
</script>

<template>
  <Dialog :open="true" wide :busy="saving" :title="root?'编辑 Supervisor 配置':'查看 Supervisor 配置'" @update:open="close">
    <SupervisorConfigEditor v-if="original" v-model="text" :path="target.path" :readonly="!root" :issues="issues" :busy="saving"/>
    <template v-else>
      <p class="op-note">{{target.path}}</p>
      <p v-if="failure" class="op-error" role="alert">{{failure}}</p>
      <p v-else class="op-note" role="status">正在读取服务器配置…</p>
    </template>
    <template #footer>
      <Button class="sftp" variant="ghost" :disabled="dirty || saving" @click="openSftp">SFTP 查看</Button>
      <Button :disabled="saving" @click="close">{{root?'取消':'关闭'}}</Button>
      <Button v-if="failure" variant="primary" @click="load">重新读取</Button>
      <Button v-else-if="root" variant="primary" :disabled="!canSave" @click="save">{{saving?'保存中…':'保存修改'}}</Button>
    </template>
  </Dialog>
  <Dialog v-if="discard" :open="true" title="放弃未保存的修改？" @update:open="discard=false">
    <template #footer>
      <Button @click="discard=false">继续编辑</Button>
      <Button variant="destructive" @click="emit('close')">放弃修改</Button>
    </template>
  </Dialog>
</template>

<style scoped>
.sftp{margin-right:auto}
</style>
