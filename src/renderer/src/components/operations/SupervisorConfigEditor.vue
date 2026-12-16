<script setup lang="ts">
import { computed, ref } from 'vue'
import type { ConfigIssue } from '../../../../shared/supervisorConfig'
import Input from '../ui/Input.vue'

const text=defineModel<string>({required:true})
const filename=defineModel<string>('filename',{default:''})
const props=defineProps<{nginx?:boolean;hint?:string;path?:string;readonly?:boolean;defaultName?:string;filenameError?:string;issues:ConfigIssue[];busy:boolean}>()
const editor=ref<HTMLTextAreaElement>()
const display=ref<HTMLPreElement>()
const firstIssue=computed(()=>props.issues[0])
const tokens=computed(()=>props.nginx
  ? text.value.split(/(\{\{[^{}\n]*\}\}|#[^\n]*|^[ \t]*[a-z_]+(?=\s)|\$[\w]+|\b(?:on|off|\d+[smhd]?)\b)/gm)
  : text.value.split(/(\{\{[^{}\n]*\}\}|^[ \t]*[;#][^\n]*|^\[program:|^[\w]+(?=[ \t]*=)|\b(?:true|false|unexpected|\d+(?:MB|KB|GB)?)\b)/gm))
function kind(token:string){
  if(token.startsWith('{{'))return 'variable'
  if(/^[ \t]*[;#]/.test(token))return 'comment'
  if(token.startsWith('[')||token.startsWith('$'))return 'section'
  if(/^(?:true|false|unexpected|on|off|\d)/.test(token))return 'literal'
  return 'key'
}
function syncScroll(){
  if(display.value && editor.value){
    display.value.scrollTop=editor.value.scrollTop
    display.value.scrollLeft=editor.value.scrollLeft
  }
}
function locateIssue(){
  const area=editor.value, issue=firstIssue.value
  if(!area || !issue)return
  const lines=area.value.split('\n')
  const row=issue.line?issue.line-1:lines.length-1
  const line=lines[row]??''
  const offset=lines.slice(0,row).join('\n').length+(row?1:0)
  const variable=line.match(/\{\{[^{}]*\}\}/)
  const start=offset+(variable?.index??(issue.line?0:line.length))
  area.focus()
  area.setSelectionRange(start,start+(variable?.[0].length??(issue.line?line.length:0)))
  area.scrollTop=Math.max(0,row*parseFloat(getComputedStyle(area).lineHeight)-area.clientHeight/3)
}
</script>

<template>
  <section class="supervisor-editor" :class="{nginx}">
    <div class="editor-heading">
      <strong v-if="path" class="config-path">{{ path }}</strong>
      <label v-else>配置文件名
        <Input v-model="filename" label="配置文件名" :placeholder="defaultName || (nginx?'默认使用域名':'默认使用程序名')"
          :readonly="busy" :aria-invalid="!!filenameError" autocomplete="off" spellcheck="false"/>
      </label>
      <span v-if="!path">{{nginx?'后缀 .conf':'自动匹配后缀'}}</span>
      <button v-if="firstIssue" type="button" @click="locateIssue">{{path?'定位问题':'定位待填项'}}</button>
    </div>
    <small v-if="filenameError" class="op-error" role="alert">{{ filenameError }}</small>
    <div class="code">
      <pre ref="display" aria-hidden="true"><span v-for="(token,i) in tokens" :key="i" :class="i%2 ? kind(token) : undefined">{{ token }}</span>{{ '\n' }}</pre>
      <textarea ref="editor" v-model="text" :readonly="busy || readonly" :aria-label="nginx?'Nginx 配置内容':'Supervisor 配置内容'" :aria-invalid="!!firstIssue"
        wrap="off" spellcheck="false" autocomplete="off" autocapitalize="off" autocorrect="off" @scroll="syncScroll"/>
    </div>
    <p role="status" :class="{invalid:firstIssue}">
      <template v-if="firstIssue">{{ firstIssue.line?'第 '+firstIssue.line+' 行 · ':'' }}{{ firstIssue.message }}<template v-if="issues.length>1">，共 {{ issues.length }} 处待完善</template></template>
      <template v-else-if="hint">{{hint}}</template>
      <template v-else-if="readonly">当前为只读模式。切换到 root 并刷新服务状态后可编辑。</template>
      <template v-else-if="path">保存后点击「重载」应用变更。</template>
      <template v-else>将写入 Supervisor 的配置目录，不会自动重载服务。</template>
    </p>
  </section>
</template>

<style scoped>
.supervisor-editor{display:grid;gap:10px;grid-template-columns:minmax(0,1fr);font-size:12px}
.editor-heading{display:flex;align-items:center;flex-wrap:wrap;gap:8px 10px}
.config-path{overflow-wrap:anywhere;user-select:text;font:13px/20px 'Source Code Pro',ui-monospace,monospace}
.editor-heading label{display:flex;align-items:center;gap:10px;flex:1 1 190px;max-width:320px;min-width:0;white-space:nowrap}
.editor-heading :deep(.input){height:32px;min-width:0;flex:1}
.editor-heading span{color:var(--muted-foreground)}
.editor-heading button{margin-left:auto;color:var(--primary);padding:2px 0}
.code{position:relative;height:clamp(180px,calc(90dvh - 290px),570px);border-radius:9px;border:1px solid var(--border);background:var(--surface);overflow:hidden}
.nginx .code{height:clamp(180px,calc(90dvh - 375px),555px)}
.code:focus-within{border-color:var(--ring)}
.code pre,.code textarea{position:absolute;inset:0;width:100%;height:100%;padding:12px 14px;margin:0;border:none;border-radius:0;font:13px/20px 'Source Code Pro',ui-monospace,monospace;font-variant-ligatures:none;letter-spacing:normal;white-space:pre;tab-size:4;text-align:left}
.code pre{overflow:hidden;pointer-events:none;user-select:none;color:var(--foreground)}
.code textarea{resize:none;outline:none;overflow:auto;background:transparent;color:transparent;caret-color:var(--foreground);-webkit-text-fill-color:transparent}
.code textarea::selection{background:color-mix(in srgb,var(--primary) 30%,transparent)}
.variable{color:light-dark(#17579a,#8bc7ff);background:var(--primary-soft);border-radius:3px}
.comment,p{color:var(--muted-foreground)}
.section{color:light-dark(#7440a5,#cfabff)}
.key{color:light-dark(#785000,#efd184)}
.literal{color:light-dark(#a4470f,#ffac80)}
p{line-height:18px;overflow-wrap:anywhere}
.invalid{color:var(--foreground)}
@media(forced-colors:active){.code pre{display:none}.code textarea{-webkit-text-fill-color:currentColor;color:CanvasText}}
</style>
