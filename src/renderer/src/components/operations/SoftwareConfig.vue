<script setup lang="ts">
import { computed, ref } from 'vue'
import { configFields, generateSoftwareConfig } from '../../../../shared/softwareConfig'
import { softwareNames, type SoftwareId } from '../../../../shared/software'
import Dialog from '../ui/Dialog.vue'
import Button from '../ui/Button.vue'
import Input from '../ui/Input.vue'

const props=defineProps<{product:SoftwareId}>()
const emit=defineEmits<{close:[]}>()
const value=ref<string>(configFields[props.product].value), executable=ref(''), notice=ref('')
const preview=computed(()=>{
  try{return {file:generateSoftwareConfig(props.product,value.value.trim(),executable.value.trim())}}
  catch(error){return {error:error instanceof Error?error.message:'参数无效'}}
})
async function copy(){
  if(!preview.value.file)return
  try{await navigator.clipboard.writeText(preview.value.file.text);notice.value='已复制配置'}
  catch{notice.value='无法访问剪贴板，可保存为文件'}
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
  <Dialog :open="true" :title="softwareNames[product]+' 配置'" @update:open="emit('close')">
    <div class="host-form">
      <label>{{configFields[product].label}}<Input v-model="value" :label="configFields[product].label" @update:model-value="notice=''"/></label>
      <label v-if="product==='supervisor'">可执行文件路径<Input v-model="executable" label="可执行文件路径" placeholder="/usr/local/bin/worker" @update:model-value="notice=''"/></label>
      <label v-if="preview.file">{{preview.file.filename}}<pre class="op-log config-text" tabindex="0">{{preview.file.text}}</pre></label>
      <p v-if="preview.error" class="op-note" role="status">{{preview.error}}</p>
      <p v-if="notice" class="op-note" role="status">{{notice}}</p>
    </div>
    <template #footer><Button :disabled="!preview.file" @click="copy">复制配置</Button><Button variant="primary" :disabled="!preview.file" @click="save">保存到本机</Button></template>
  </Dialog>
</template>
<style scoped>.config-text{margin:0;user-select:text}</style>
