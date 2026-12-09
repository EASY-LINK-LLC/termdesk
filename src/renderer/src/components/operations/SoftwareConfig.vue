<script setup lang="ts">
import { notify } from '../../tips'
import { computed, reactive, ref } from 'vue'
import { configFields, generateSoftwareConfig } from '../../../../shared/softwareConfig'
import { softwareNames, type SoftwareId } from '../../../../shared/software'
import { assetLifetimes, nginxModes, nginxSiteDefaults, previewNginxSite } from '../../../../shared/nginxSiteConfig'
import Select from '../ui/Select.vue'
import Dialog from '../ui/Dialog.vue'
import Button from '../ui/Button.vue'
import Input from '../ui/Input.vue'

const props=defineProps<{product:SoftwareId; file?:{filename:string;text:string}}>()
const emit=defineEmits<{close:[]}>()
const value=ref<string>(configFields[props.product].value), executable=ref('')
const nginx = reactive({...nginxSiteDefaults})
const textDraft = reactive({...nginxSiteDefaults})
const nginxPreview = computed(() => previewNginxSite(nginx))
type TextField = keyof typeof fields
const touched = reactive(new Set<TextField>())
const focusedField = ref<TextField>()
const fields = {
  domain: {label: '站点域名', placeholder: 'www.example.com'},
  httpPort: {label: 'HTTP 端口', placeholder: '80'},
  httpsPort: {label: 'HTTPS 端口', placeholder: '443'},
  certificate: {label: '证书链路径', placeholder: '/etc/nginx/ssl/fullchain.pem'},
  privateKey: {label: '私钥路径', placeholder: '/etc/nginx/ssl/privkey.pem'},
  root: {label: '站点目录', placeholder: '/var/www/site'},
  upstream: {label: 'HTTP 后端地址', placeholder: 'http://127.0.0.1:3000'},
}
const visibleFields = computed(() => {
  const keys: TextField[] = ['domain']
  if (nginx.mode !== 'https') keys.push('httpPort')
  if (nginx.mode !== 'http') keys.push('httpsPort', 'certificate', 'privateKey')
  keys.push(nginx.siteType === 'static' ? 'root' : 'upstream')
  return keys
})
function fieldError(key: TextField) {
  if (focusedField.value === key) return undefined
  return nginx[key] || touched.has(key) ? nginxPreview.value.errors[key] : undefined
}
function commitField(key: TextField) {
  nginx[key] = textDraft[key]
  touched.add(key)
  focusedField.value = undefined
}
function setLifetime(value: string) {
  const option = assetLifetimes.find(item => item.value === value)
  if (option) nginx.assetLifetime = option.value
}
function setMode(value: string) {
  const match = nginxModes.find(mode => mode.value === value)
  if (match) nginx.mode = match.value
}
const preview=computed(()=>{
  if(props.file)return {file:props.file}
  if(props.product==='nginx'){
    const editing = visibleFields.value.some(key => textDraft[key] !== nginx[key])
    return {file:editing ? undefined : nginxPreview.value.file}
  }
  try{return {file:generateSoftwareConfig(props.product,value.value.trim(),executable.value.trim())}}
  catch(error){return {error:error instanceof Error?error.message:'参数无效'}}
})
async function copy(){
  if(!preview.value.file)return
  try{await navigator.clipboard.writeText(preview.value.file.text);notify('已复制配置')}
  catch{notify('无法访问剪贴板，可保存为文件','error')}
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
  <Dialog :open="true" :wide="product==='nginx'" :title="softwareNames[product]+' 配置'" @update:open="emit('close')">
    <div class="host-form">
      <div v-if="product==='nginx'" class="site-fields">
        <label>访问方式<Select :model-value="nginx.mode" :options="[...nginxModes]" label="访问方式" @update:model-value="setMode"/></label>
        <label>站点类型<Select :model-value="nginx.siteType" :options="[{value:'static',label:'静态网站'},{value:'proxy',label:'反向代理'}]" label="站点类型" @update:model-value="type => { if(type==='static' || type==='proxy') nginx.siteType=type }"/></label>
        <label v-for="key in visibleFields" :key="key" :class="{full:key!=='httpPort' && key!=='httpsPort'}">
          {{fields[key].label}}
          <Input v-model="textDraft[key]" :label="fields[key].label" :placeholder="fields[key].placeholder"
            :aria-invalid="!!fieldError(key)" :spellcheck="false" @focus="focusedField=key" @blur="commitField(key)"/>
          <small v-if="fieldError(key)" class="op-error">{{fieldError(key)}}</small>
        </label>
        <details class="full tuning">
          <summary>缓存与性能</summary>
          <div class="tuning-fields">
            <template v-if="nginx.siteType==='static'">
              <label>静态资源浏览器缓存<Select :model-value="nginx.assetLifetime" :options="[...assetLifetimes]" label="静态资源浏览器缓存" @update:model-value="setLifetime"/></label>
              <small v-if="nginx.assetLifetime!=='off'">样式、脚本、图片和字体按所选时长缓存。HTML 每次访问时重新验证。</small>
              <label class="check"><input type="checkbox" v-model="nginx.gzipStaticText"/>Gzip 压缩文本资源（1 KiB 起）</label>
            </template>
            <template v-else>
              <label class="check"><input type="checkbox" v-model="nginx.cachePublicResponses"/>缓存上游明确标记为 public 的响应</label>
              <small v-if="nginx.cachePublicResponses">携带 Cookie 或 Authorization 的请求直接回源。缓存上限 128 MiB，请确保服务器的 /var/cache/nginx 目录可供 Nginx 写入。</small>
              <small v-else>请求直接转发，浏览器缓存由上游响应头控制。</small>
            </template>
            <small v-if="nginx.mode!=='http'">TLS 会话共享缓存 1 MiB，有效期 1 天。</small>
          </div>
        </details>
      </div>
      <label v-else-if="!file">{{configFields[product].label}}<Input v-model="value" :label="configFields[product].label"/></label>
      <label v-if="product==='supervisor'">可执行文件路径<Input v-model="executable" label="可执行文件路径" placeholder="/usr/local/bin/worker"/></label>
      <label v-if="preview.file">{{preview.file.filename}}<pre class="op-log config-text" tabindex="0">{{preview.file.text}}</pre></label>
      <p v-if="product==='nginx' && !preview.file" class="op-note">填写站点参数后可预览、复制或保存配置。</p>
      <p v-if="preview.error" class="op-note" role="status">{{preview.error}}</p>
    </div>
    <template #footer><Button :disabled="!preview.file" @click="copy">复制配置</Button><Button variant="primary" :disabled="!preview.file" @click="save">保存到本机</Button></template>
  </Dialog>
</template>
<style scoped>.config-text{margin:0;user-select:text}
.site-fields{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px 16px}
.site-fields label{display:grid;align-content:start;gap:6px;min-width:0}
.tuning{border-top:1px solid var(--border);padding-top:10px}
.tuning summary{cursor:pointer}
.tuning-fields{display:grid;gap:8px;margin-top:10px}
.tuning-fields small{color:var(--muted-foreground);line-height:1.5}
.site-fields .check{display:flex;align-items:center;gap:8px}
.site-fields .full{grid-column:1 / -1}
@media(max-width:520px){.site-fields{grid-template-columns:minmax(0,1fr)}}
</style>
