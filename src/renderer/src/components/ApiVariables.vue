<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { Copy, Plus, Trash2, X } from '@lucide/vue'
import { successful, type ApiRequest, type ApiResult, type ApiVariableInfo, type Pair } from '../../../shared/apiClient'
import { extractVariables } from '../../../shared/apiExtraction'
import { notify } from '../tips'
import Button from './ui/Button.vue'
import Input from './ui/Input.vue'
import Select from './ui/Select.vue'

const props = defineProps<{
  request: ApiRequest
  result: ApiResult | null
  origin: string
  entries: ApiVariableInfo[]
  sending: boolean
}>()
const emit = defineEmits<{ updated: [entries: ApiVariableInfo[]] }>()
const name = ref(''),
  value = ref(''),
  saving = ref(false)
const sources = [
  { value: 'json', label: 'JSON' },
  { value: 'header', label: props.request.grpc ? '元数据' : '响应头' },
]
const busy = computed(() => props.sending || saving.value)
const canExtract = computed(
  () =>
    props.origin &&
    props.result?.origin === props.origin &&
    successful(props.result),
)
watch(
  () => props.origin,
  () => {
    name.value = ''
    value.value = ''
  },
)
function addRule() {
  const rules = (props.request.extract ??= [])
  rules.push({ source: 'json', path: '', name: '' })
}
function removeRule(index: number) {
  props.request.extract?.splice(index, 1)
  if (!props.request.extract?.length) delete props.request.extract
}
function toggleAuto() {
  if (props.request.autoToken === false) delete props.request.autoToken
  else props.request.autoToken = false
}
async function update(pairs: Pair[], message: string) {
  if (busy.value || !props.origin) return
  saving.value = true
  try {
    const list = await window.termdesk!.apiClient!.updateVariables(props.origin, pairs)
    emit('updated', list)
    notify(message)
    return true
  } catch (error) {
    notify(
      error instanceof Error
        ? error.message.replace(/^Error invoking remote method '[^']+': Error: /, '')
        : '变量更新失败',
      'error',
    )
  } finally {
    saving.value = false
  }
}
async function save() {
  if (!name.value.trim() || !value.value.trim()) return
  if (await update([{ key: name.value.trim(), value: value.value }], '变量已保存')) {
    name.value = ''
    value.value = ''
  }
}
function extract() {
  if (!canExtract.value || !props.result) return
  try {
    const pairs = extractVariables(props.request, props.result, true)
    if (!pairs.length) return notify('未找到登录令牌，请添加提取规则', 'error')
    void update(pairs, '已从响应提取 ' + pairs.length + ' 个变量')
  } catch (error) {
    notify(error instanceof Error ? error.message : '提取失败', 'error')
  }
}
const reference = (key: string) => '{{' + key + '}}'
async function copy(key: string) {
  try {
    await navigator.clipboard.writeText(reference(key))
    notify('已复制变量引用')
  } catch {
    notify('复制失败', 'error')
  }
}
</script>
<template>
  <section class="variables">
    <div class="row">
      <strong>从响应提取</strong>
      <Button size="sm" :disabled="busy || (request.extract?.length ?? 0) >= 20" @click="addRule"
        ><Plus />添加规则</Button
      >
    </div>
    <label class="auto">
      <input type="checkbox" :checked="request.autoToken !== false" :disabled="busy" @change="toggleAuto" />
      自动提取登录令牌
    </label>
    <p>
      登录或刷新成功后，将常见的 token、access_token 或 accessToken 缓存为
      <code>{{ reference('token') }}</code>。自定义规则随请求保存。
    </p>
    <div v-for="(rule, index) in request.extract" :key="index" class="rule">
      <Select v-model="rule.source" :options="sources" :label="'来源 ' + (index + 1)" :disabled="busy" />
      <Input
        v-model="rule.path"
        :placeholder="rule.source === 'json' ? 'data.token' : 'X-Token'"
        :label="'提取路径 ' + (index + 1)"
        :disabled="busy"
      />
      <Input v-model="rule.name" placeholder="变量名" :label="'变量名 ' + (index + 1)" :disabled="busy" />
      <Button
        size="icon-sm"
        variant="ghost"
        :aria-label="'移除规则 ' + (index + 1)"
        :disabled="busy"
        @click="removeRule(index)"
        ><X
      /></Button>
    </div>
    <Button v-if="canExtract" size="sm" :disabled="busy" @click="extract">从当前响应提取</Button>
    <div class="cache">
      <strong>本地变量</strong>
      <p>{{ origin || '请先填写请求地址' }} · 按协议、主机和端口隔离</p>
      <p>
        在 Bearer Token 或{{ request.grpc?'元数据':'请求头' }}值中填写 <code>{{ reference('变量名') }}</code>。同名变量会被覆盖。
      </p>
      <form class="manual" @submit.prevent="save" @keydown.enter.stop>
        <Input v-model="name" label="本地变量名" placeholder="变量名" :disabled="busy || !origin" />
        <Input
          v-model="value"
          label="本地变量值"
          placeholder="变量值"
          type="password"
          autocomplete="new-password"
          :disabled="busy || !origin"
        />
        <Button type="submit" size="sm" :disabled="busy || !origin || !name.trim() || !value.trim()"
          >保存变量</Button
        >
      </form>
      <div v-for="entry in entries" :key="entry.name" class="row entry">
        <button :title="'复制引用 ' + reference(entry.name)" @click="copy(entry.name)">
          <code>{{ reference(entry.name) }}</code
          ><Copy />
        </button>
        <span :title="new Date(entry.updatedAt).toLocaleString()">已赋值</span>
        <Button
          size="icon-sm"
          variant="ghost"
          :aria-label="'删除变量 ' + entry.name"
          :disabled="busy"
          @click="update([{ key: entry.name, value: '' }], '变量已删除')"
          ><Trash2
        /></Button>
      </div>
      <p v-if="origin && !entries.length">当前地址暂无变量</p>
    </div>
  </section>
</template>
<style scoped>
.variables {
  flex: 1;
  overflow: auto;
  min-height: 0;
  padding: 14px 16px;
  font-size: 13px;
}
.row,
.auto,
.entry button {
  display: flex;
  gap: 8px;
  align-items: center;
}
.row,
.manual,
.rule,
.auto,
p {
  margin-bottom: 10px;
}
.row strong,
.entry button:first-child {
  margin-right: auto;
}
.auto input {
  margin: 0;
  accent-color: var(--primary);
}
p,
.entry span {
  font-size: 12px;
  line-height: 1.6;
  color: var(--console-secondary);
  overflow-wrap: anywhere;
}
.cache {
  margin-top: 16px;
  padding-top: 14px;
  border-top: 1px solid var(--toolbar-divider);
}
.cache strong {
  display: block;
  margin-bottom: 6px;
}
.manual,
.rule {
  display: grid;
  gap: 6px;
  align-items: center;
  grid-template-columns: minmax(0, 2fr) minmax(0, 3fr) auto;
}
.rule {
  grid-template-columns: 90px minmax(0, 3fr) minmax(0, 2fr) 28px;
}
.variables :deep(.input) {
  height: 32px;
  min-height: 32px;
  min-width: 0;
  width: 100%;
  font-size: 12px;
  padding-inline: 8px;
}
.entry {
  margin: 0;
  padding: 4px 0;
}
.entry button:first-child {
  min-width: 0;
  color: var(--primary);
  text-align: left;
  overflow-wrap: anywhere;
}
.entry span,
svg {
  flex: none;
}
svg {
  width: 14px;
  height: 14px;
}
</style>
