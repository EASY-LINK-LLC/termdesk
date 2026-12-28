<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef } from 'vue'
import { Copy, Download, Play, Square } from '@lucide/vue'
import { probes, type Probe, type ToolFields } from '../../../shared/toolbox'
import Button from '../components/ui/Button.vue'
import Input from '../components/ui/Input.vue'
import Select from '../components/ui/Select.vue'
import Textarea from '../components/ui/Textarea.vue'
import { notify } from '../tips'
import { forms } from './forms'
import { references } from './reference'
import SocketPanel from './SocketPanel.vue'

const { id } = defineProps<{ id: string }>()
const form = forms[id]
const fields = ref<ToolFields>(Object.fromEntries((form?.fields ?? []).map((f) => [f.key, f.initial ?? ''])))
const file = shallowRef<File>()
const busy = ref(false)
const result = ref<string>()
const image = ref('')
const download = ref('')
const filter = ref('')
const entries = computed(() =>
  references[id]?.filter((row) => row.join(' ').toLowerCase().includes(filter.value.trim().toLowerCase())),
)
const diagnostic = probes.includes(id as Probe)
const textLimit = computed(() =>
  fields.value.mode === '解密' || fields.value.mode === '解码' ? 5242880 : 524288,
)
const api = window.termdesk?.toolbox
let worker: Worker | undefined
let timer: number | undefined
let revision = 0
function clearOutput() {
  result.value = undefined
  image.value = ''
  download.value = ''
}
function chooseFile(event: Event) {
  file.value = (event.target as HTMLInputElement).files?.[0]
  clearOutput()
}
function finish() {
  clearTimeout(timer)
  worker?.terminate()
  worker = undefined
  busy.value = false
}
function cancel() {
  revision++
  if (busy.value && diagnostic) void api?.cancel().catch(() => {})
  finish()
}
onBeforeUnmount(cancel)
function run() {
  if (busy.value) return
  const task = ++revision
  clearOutput()
  const values = { ...fields.value }
  if (Object.values(values).some((v) => v.length > textLimit.value))
    return notify('输入超过 ' + textLimit.value + ' 个字符，请缩小范围', 'error')
  function fail(reason: unknown) {
    if (task !== revision) return
    finish()
    const message = reason instanceof Error ? reason.message : String(reason)
    notify(message.replace(/^Error invoking remote method '[^']+': Error: /, '') || '请检查输入内容', 'error')
  }
  busy.value = true
  if (diagnostic) {
    if (!api) return fail('请在 TermDesk 桌面端使用网络与端口检测')
    api
      .probe(id as Probe, values)
      .then((text) => {
        if (task === revision) {
          result.value = text
          finish()
        }
      })
      .catch(fail)
    return
  }
  if (form.fields.some((f) => f.type === 'file') && !file.value) return fail('请先选择文件')
  try {
    worker = new Worker(new URL('./tool.worker.ts', import.meta.url), { type: 'module' })
    timer = window.setTimeout(() => fail('处理超时，请检查输入或减小数据量'), id === 'regex' ? 3000 : 30000)
    worker.onerror = () => fail('工具加载或处理失败')
    worker.onmessage = ({ data }) => {
      if (task !== revision) return
      if (data.error) return fail(data.error)
      if (!data.image) {
        result.value = data.text
        finish()
        return
      }
      const reader = new FileReader()
      reader.onerror = () => fail('图片读取失败')
      reader.onload = () => {
        if (task !== revision || !busy.value) return
        image.value = String(reader.result)
        download.value = data.name
        result.value = data.text
        finish()
      }
      reader.readAsDataURL(data.image)
    }
    worker.postMessage({ id, fields: values, file: file.value })
  } catch (error) {
    fail(error)
  }
}
async function copy(value: string) {
  try {
    await navigator.clipboard.writeText(value)
    notify('已复制')
  } catch {
    notify('无法写入剪贴板，请手动复制', 'error')
  }
}
</script>
<template>
  <SocketPanel v-if="id === 'ws'" />
  <div v-else-if="entries" class="reference">
    <Input v-model="filter" label="筛选条目" placeholder="搜索关键词或说明" type="search" />
    <div v-for="[code, note] in entries" :key="code" class="entry">
      <code>{{ code }}</code><span>{{ note }}</span>
      <Button variant="ghost" size="icon-sm" :aria-label="'复制 ' + code" @click="copy(code)"><Copy /></Button>
    </div>
    <p v-if="!entries.length">没有匹配项</p>
  </div>
  <div v-else class="tool-grid">
    <form
      class="tool-pane"
      autocomplete="off"
      @submit.prevent="run"
      @keydown.ctrl.enter.prevent="run"
      @keydown.meta.enter.prevent="run"
    >
      <div v-for="field in form.fields" :key="field.key" class="field" :class="{ large: field.type === 'area' }">
        <span>{{ field.label }}</span>
        <Select
          v-if="field.options"
          v-model="fields[field.key]"
          :label="field.label"
          :disabled="busy"
          :options="field.options.map((value) => ({ value, label: value }))"
        />
        <Textarea
          v-else-if="field.type === 'area'"
          v-model="fields[field.key]"
          :label="field.label"
          :placeholder="field.placeholder"
          :disabled="busy"
        />
        <input
          v-else-if="field.type === 'file'"
          type="file"
          :aria-label="field.label"
          :disabled="busy"
          :accept="id === 'checksum' ? undefined : 'image/png,image/jpeg,image/webp'"
          @change="chooseFile"
        />
        <Input
          v-else
          v-model="fields[field.key]"
          :type="field.type"
          :label="field.label"
          :placeholder="field.placeholder"
          :disabled="busy"
          :autocomplete="field.type === 'password' ? 'new-password' : 'off'"
          maxlength="8192"
        />
      </div>
      <p v-if="form.note">{{ form.note }}</p>
      <div class="actions">
        <Button v-if="busy" @click="cancel"><Square />取消</Button>
        <Button v-else variant="primary" type="submit"><Play />{{ form.action }}</Button>
      </div>
    </form>
    <section class="tool-pane output">
      <div class="output-bar">
        <strong>{{ id === 'markdown' ? '排版预览' : '处理结果' }}</strong>
        <a v-if="image" :href="image" :download="download"><Download />保存图片</a>
        <Button
          v-else
          variant="ghost"
          size="icon-sm"
          :disabled="!result"
          aria-label="复制结果"
          title="复制结果"
          @click="copy(result!)"
          ><Copy
        /></Button>
      </div>
      <p v-if="busy || result === undefined" class="placeholder">{{ busy ? '处理中…' : '结果将在这里显示' }}</p>
      <template v-else>
        <img v-if="image" :src="image" alt="输出图片" />
        <article v-if="id === 'markdown'" class="markdown" v-html="result"></article>
        <pre v-else-if="result" class="result">{{ result }}</pre>
        <p v-else>输出为空</p>
      </template>
    </section>
  </div>
</template>
<style scoped>
.tool-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 14px;
}
.tool-pane,
.reference {
  display: flex;
  flex-direction: column;
  min-width: 0;
  border: 1px solid var(--toolbar-divider);
  border-radius: 12px;
  background: var(--card);
  padding: 16px;
  gap: 14px;
}
.field {
  display: flex;
  flex-direction: column;
  gap: 7px;
  min-width: 0;
}
.field span,
strong {
  font-weight: 550;
}
.field :deep(.input),
.reference :deep(.input) {
  font-size: 13px;
  height: 36px;
  min-width: 0;
}
.field :deep(textarea.input) {
  font:
    13px/1.6 ui-monospace,
    monospace;
  min-height: 140px;
  height: clamp(180px, 35vh, 440px);
  resize: vertical;
}
.large:has(+ .large) :deep(textarea.input),
.large + .large :deep(textarea.input) {
  height: 19vh;
}
input[type='file'] {
  width: 100%;
  font-size: 12px;
  color: var(--console-secondary);
}
input::file-selector-button {
  color: var(--foreground);
  border: 1px solid var(--border);
  padding: 9px 12px;
  border-radius: 7px;
  background: var(--control-background);
  cursor: pointer;
}
p,
.entry span {
  margin: 0;
  color: var(--console-secondary);
  line-height: 1.65;
  font-size: 12px;
}
.actions,
.output-bar,
a {
  display: flex;
  align-items: center;
  gap: 8px;
}
.actions {
  justify-content: flex-end;
  margin-top: auto;
}
.actions .button {
  height: 34px;
}
.output-bar {
  min-height: 28px;
  justify-content: space-between;
  padding-bottom: 10px;
  border-bottom: 1px solid var(--toolbar-divider);
}
.button.icon-sm {
  width: 28px;
  height: 28px;
  padding: 0;
  min-height: 28px;
}
.button svg,
a svg {
  width: 15px;
  height: 15px;
}
.output {
  min-height: 220px;
}
.placeholder {
  margin: auto;
}
a {
  text-decoration: none;
  color: var(--primary);
  font-size: 12px;
}
img {
  max-width: 100%;
  max-height: 340px;
  object-fit: contain;
  align-self: center;
}
.result,
code,
.markdown {
  user-select: text;
  overflow-wrap: anywhere;
  line-height: 1.65;
}
.result,
.markdown {
  max-height: 60vh;
  overflow: auto;
  margin: 0;
}
.result,
code {
  white-space: pre-wrap;
  font:
    13px/1.65 ui-monospace,
    monospace;
}
.markdown :deep(pre),
.markdown :deep(code) {
  background: var(--control-background);
  white-space: pre-wrap;
  border-radius: 5px;
  padding: 3px;
}
.markdown :deep(pre) {
  padding: 10px;
}
.markdown :deep(.link) {
  color: var(--primary);
}
.markdown :deep(blockquote) {
  margin-left: 0;
  border-left: 3px solid var(--primary);
  padding-left: 10px;
}
.markdown :deep(td),
.markdown :deep(th) {
  border: 1px solid var(--border);
  padding: 5px;
}
.reference {
  gap: 0;
}
.reference :deep(.input) {
  margin-bottom: 10px;
}
.entry {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) 28px;
  gap: 12px;
  padding: 9px 2px;
  align-items: center;
}
.entry + .entry {
  border-top: 1px solid var(--toolbar-divider);
}
@container (max-width:680px) {
  .tool-grid {
    grid-template-columns: minmax(0, 1fr);
    align-content: start;
  }
  .entry {
    grid-template-columns: minmax(0, 1fr) 28px;
    gap: 2px;
  }
  .entry span {
    grid-row: 2;
  }
  .entry button {
    grid-column: 2;
    grid-row: 1/3;
  }
}
</style>
