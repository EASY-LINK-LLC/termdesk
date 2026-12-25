<script setup lang="ts">
import { computed, inject, reactive, ref, watch } from 'vue'
import { inspectSite, nginxFilename, nginxTemplate, variableError, type NginxPreset, type NginxSiteForm } from '../../../../shared/nginxSiteConfig'
import { nginxTemplateKey } from '../../nginxTemplate'
import { notify } from '../../tips'
import { errorText, read } from './client'
import ConfigEditor from './SupervisorConfigEditor.vue'
import Dialog from '../ui/Dialog.vue'
import Button from '../ui/Button.vue'
import Input from '../ui/Input.vue'
import Select from '../ui/Select.vue'

const props=defineProps<{session:string;root?:boolean|null;directory?:string;file?:{path:string;text:string;revision:string}}>()
const emit=defineEmits<{close:[];written:[path:string]}>()
const store=inject(nginxTemplateKey,null)
const modes={http:'HTTP',redirect:'HTTP → HTTPS',https:'HTTPS',both:'双协议'} as const
const mode=ref<NginxSiteForm['mode']>('http')
const siteType=ref<NginxSiteForm['siteType']>('static')
const preset=computed(()=>(mode.value+'-'+siteType.value) as NginxPreset)
const drafts=reactive<Partial<Record<NginxPreset,{original?:string;text:string;filename:string}>>>({})
const busy=ref(false), replacement=ref(''), failure=ref('')
const editing=ref(props.file?.text??'')
watch(preset,key=>{
  if(props.file||drafts[key])return
  const original=store?.read(key)
  drafts[key]={original,text:original??nginxTemplate(mode.value,siteType.value),filename:''}
},{immediate:true})
const draft=computed(()=>drafts[preset.value]!)
const text=computed({
  get:()=>props.file?editing.value:draft.value.text,
  set:(value:string)=>{if(props.file)editing.value=value;else draft.value.text=value}
})
const filename=computed({get:()=>props.file?'':draft.value.filename,set:(v:string)=>{draft.value.filename=v}})
const preview=computed(()=>inspectSite(text.value))
const key=computed(()=>preview.value.variable)
const invalid=computed(()=>key.value?variableError(key.value,replacement.value.trim()):'')
const examples:Record<string,string>={'站点域名':'www.example.com','后端地址':'http://127.0.0.1:8080','站点目录':'/var/www/site','证书链路径':'/etc/nginx/ssl/fullchain.pem','私钥路径':'/etc/nginx/ssl/privkey.pem'}
const name=computed(()=>nginxFilename(filename.value||preview.value.domain))
const target=computed(()=>props.file?.path??(props.directory&&name.value?props.directory+'/'+name.value:''))
const filenameError=computed(()=>!props.file && (filename.value||preview.value.domain||!preview.value.issues.length) && !name.value?'请填写有效文件名，仅支持字母、数字、点、下划线和短横线':'')
const builtin=computed(()=>nginxTemplate(mode.value,siteType.value))
const ready=computed(()=>!busy.value && !preview.value.issues.length)
const canWrite=computed(()=>ready.value && props.root && target.value && !filenameError.value && props.file?.text!==text.value)
const hint=computed(()=>!props.root?'写入需要当前终端具备 root 权限。':!target.value?'未找到可写的站点目录，请检查 http 中的 include。':'写入并校验 '+target.value+'，不会自动重载。')
watch([key,preset],()=>{replacement.value=''})
watch([text,filename,preset],()=>{failure.value=''})
function fill(){
  if(!key.value || invalid.value || busy.value)return
  text.value=text.value.replaceAll('{{'+key.value+'}}',()=>replacement.value.trim())
}
async function save(){
  if(!store || busy.value || props.file)return
  busy.value=true
  const current=draft.value
  try{
    await store.save(preset.value,current.original,current.text)
    current.original=current.text
    notify('已保存当前模板，所有服务器共用')
  }catch(e){notify('模板保存失败：'+errorText(e),'error')}
  finally{busy.value=false}
}
async function copy(){
  try{await navigator.clipboard.writeText(text.value);notify('已复制配置')}
  catch{notify('无法访问剪贴板','error')}
}
async function write(){
  if(!canWrite.value)return
  busy.value=true
  failure.value=''
  try{
    const {path}=await read(props.session,'nginxSiteWrite',{path:target.value,text:text.value,revision:props.file?.revision})
    notify('已写入并通过 Nginx 校验，重载或启动后生效')
    emit('written',path)
  }catch(e){failure.value=errorText(e)}
  finally{busy.value=false}
}
</script>
<template>
  <Dialog :open="true" wide :busy="busy" :title="file?'编辑 Nginx 站点':'Nginx 站点配置'" @update:open="emit('close')">
    <div class="site-editor">
      <div v-if="!file" class="options">
        <div class="modes">
          <button v-for="(label,id) in modes" :key="id" :disabled="busy" :aria-pressed="mode===id" @click="mode=id">{{label}}</button>
        </div>
        <button v-if="draft.original && text===draft.original && text!==builtin" class="reset" :disabled="busy" title="仅替换当前草稿，保存为模板后才会更新全局模板" @click="text=builtin">载入内置模板</button>
        <Select v-model="siteType" label="站点类型" :disabled="busy" :options="[{value:'static',label:'静态网站'},{value:'proxy',label:'反向代理'}]"/>
      </div>
      <ConfigEditor :key="preset" v-model="text" v-model:filename="filename" nginx :busy="busy" :path="file?.path"
        :default-name="preview.domain" :filename-error="filenameError" :issues="preview.issues" :hint="hint"/>
      <template v-if="key">
        <form class="replace" @submit.prevent="fill">
          <label>{{key}}<Input v-model="replacement" :label="key" :placeholder="examples[key]" :disabled="busy" autocomplete="off" spellcheck="false"/></label>
          <Button type="submit" size="sm" :disabled="busy||!!invalid">替换全部</Button>
        </form>
        <small v-if="replacement&&invalid" class="op-error">{{invalid}}</small>
      </template>
      <p v-if="failure" role="alert" class="op-error">{{failure}}</p>
    </div>
    <template #footer>
      <Button v-if="!file" :disabled="busy||!store||preview.issues.some(i=>!i.placeholder)" title="当前内容将作为所有服务器共用的同类型模板" @click="save">保存为模板</Button>
      <Button :disabled="!ready" @click="copy">复制配置</Button>
      <Button variant="primary" :disabled="!canWrite" @click="write">{{busy?'处理中…':'写入服务器'}}</Button>
    </template>
  </Dialog>
</template>
<style scoped>
.site-editor{display:grid;grid-template-columns:minmax(0,1fr);gap:12px}
.options,.replace,.replace label{display:flex;align-items:center;gap:10px;min-width:0;font-size:12px}
.reset{color:var(--primary)}
.options{justify-content:space-between;flex-wrap:wrap}
.options :deep(.termdesk-select-trigger){width:124px;height:32px}
.modes{display:flex;gap:2px;border-radius:8px;padding:3px;background:var(--background);flex-wrap:wrap}
.modes button{padding:5px 10px;border-radius:6px;color:var(--muted-foreground)}
.modes button[aria-pressed=true]{background:var(--primary-soft);color:var(--primary);font-weight:600}
.replace label{flex:1;overflow-wrap:anywhere}
.replace :deep(.input){height:32px;min-width:0;flex:1 1 50%}
.op-error{overflow-wrap:anywhere;white-space:pre-wrap;user-select:text}
</style>
