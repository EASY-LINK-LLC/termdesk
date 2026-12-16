<script setup lang="ts">
import { notify } from '../../tips'
import { computed, inject, ref } from 'vue'
import { supervisorTemplateKey } from '../../supervisorTemplate'
import { errorText, read } from './client'
import { configFields, generateSoftwareConfig } from '../../../../shared/softwareConfig'
import { softwareNames, type SoftwareId } from '../../../../shared/software'
import { supervisorTemplate, previewSupervisorConfig, supervisorFilenameError } from '../../../../shared/supervisorConfig'
import SupervisorConfigEditor from './SupervisorConfigEditor.vue'
import Dialog from '../ui/Dialog.vue'
import Button from '../ui/Button.vue'
import Input from '../ui/Input.vue'

const props=defineProps<{product:SoftwareId; session?:string; root?:boolean|null; file?:{filename:string;text:string}}>()
const emit=defineEmits<{close:[]}>()
const templates=inject(supervisorTemplateKey, null)
let original=props.product==='supervisor' ? templates?.read() : undefined
const value=ref<string>(props.product==='supervisor' ? props.file?.text??original??supervisorTemplate : configFields[props.product].value)
const supervisor=computed(()=>previewSupervisorConfig(value.value))
const filename=ref('')
const filenameError=computed(()=>supervisorFilenameError(filename.value))
const busy=ref(false)
const overwrite=ref<{path:string;revision:string}>()
const canSaveTemplate=computed(()=>!!templates && !busy.value && supervisor.value.issues.every(issue=>issue.placeholder))
async function saveTemplate(){
  if(!templates || !canSaveTemplate.value)return
  const text=value.value
  busy.value=true
  try{
    await templates.save(original,text)
    original=text
    notify('已保存为全局模板，所有服务器共用')
  }catch(e){notify('模板保存失败：'+errorText(e),'error')}
  finally{busy.value=false}
}
async function writeSupervisor(revision?:string){
  if(!props.session || !props.root || busy.value || filenameError.value || !supervisor.value.file)return
  busy.value=true
  overwrite.value=undefined
  try{
    const result=await read(props.session,'writeSupervisorConfig',{text:supervisor.value.file.text,filename:filename.value||undefined,revision})
    if(!result.written){overwrite.value=result;return}
    notify('已写入 '+result.path+'，点击「重载」应用配置')
    emit('close')
  }catch(e){notify('写入配置失败：'+errorText(e),'error')}
  finally{busy.value=false}
}
const preview=computed(()=>{
  if(props.product==='supervisor')return {file:supervisor.value.file}
  if(props.file)return {file:props.file}
  try{return {file:generateSoftwareConfig(props.product,value.value.trim())}}
  catch(error){return {error:error instanceof Error?error.message:'参数无效'}}
})
async function copy(){
  if(!preview.value.file)return
  try{await navigator.clipboard.writeText(preview.value.file.text);notify('已复制配置')}
  catch{notify('无法访问剪贴板','error')}
}
function save(){
  const file=preview.value.file
  if(!file)return
  const url=URL.createObjectURL(new Blob([file.text],{type:'text/plain;charset=utf-8'}))
  const link=document.createElement('a')
  link.download=file.filename;link.href=url;link.click()
  setTimeout(()=>URL.revokeObjectURL(url),1000)
}
</script>
<template>
  <Dialog :open="true" :busy="busy" :wide="product==='supervisor'" :title="softwareNames[product]+' 配置'" @update:open="emit('close')">
    <template v-if="product==='supervisor'">
      <SupervisorConfigEditor v-model="value" v-model:filename="filename" :busy="busy" :default-name="supervisor.filename?.replace(/\.conf$/, '')" :filename-error="filenameError" :issues="supervisor.issues"/>
      <p v-if="!root" class="op-note">写入服务器需要当前终端的 root 权限，请切换到 root 后刷新服务状态。</p>
    </template>
    <div v-else class="host-form">
      <label v-if="!file">{{configFields[product].label}}<Input v-model="value" :label="configFields[product].label"/></label>
      <label v-if="preview.file">{{preview.file.filename}}<pre class="op-log config-text" tabindex="0">{{preview.file.text}}</pre></label>
      <p v-if="preview.error" class="op-note" role="status">{{preview.error}}</p>
    </div>
    <template #footer>
      <Button v-if="product==='supervisor'" title="保留占位符，替换所有服务器共用的模板" :disabled="!canSaveTemplate" @click="saveTemplate">保存为模板</Button>
      <Button :disabled="busy || !preview.file" @click="copy">复制配置</Button>
      <Button v-if="product==='supervisor'" variant="primary" :disabled="busy || !root || !session || !!filenameError || !preview.file" @click="writeSupervisor()">写入服务器</Button>
      <Button v-else variant="primary" :disabled="!preview.file" @click="save">保存到本机</Button>
    </template>
  </Dialog>
  <Dialog v-if="overwrite" :open="true" title="覆盖已有配置？" :description="overwrite.path+' 已存在。覆盖后不会自动重载 Supervisor。'" @update:open="overwrite=undefined">
    <template #footer>
      <Button @click="overwrite=undefined">取消</Button>
      <Button variant="destructive" @click="writeSupervisor(overwrite.revision)">确认覆盖</Button>
    </template>
  </Dialog>
</template>
<style scoped>.config-text{margin:0;user-select:text}
</style>
