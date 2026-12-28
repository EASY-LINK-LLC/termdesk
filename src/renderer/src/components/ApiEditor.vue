<script setup lang="ts">
import { computed, onActivated, onMounted, onBeforeUnmount, toRaw, ref, shallowRef, watch } from 'vue'
import { Braces, Copy, Plus, Send, Square, X } from '@lucide/vue'
import { TooltipProvider } from 'reka-ui'
import ApiGrpc from './ApiGrpc.vue'
import ApiVariableInput from './ApiVariableInput.vue'
import ApiVariables from './ApiVariables.vue'
import {
  newRequest,
  apiOrigin,
  type GrpcMethod,
  type ApiVariableInfo,
  methods,
  type ApiRequest,
  type ApiResult,
  type Pair,
} from '../../../shared/apiClient'
import { prettyJson, queryRows, withQuery } from '../apiRequest'
import { notify } from '../tips'
import Button from './ui/Button.vue'
import Input from './ui/Input.vue'
import Select from './ui/Select.vue'
import Textarea from './ui/Textarea.vue'

const props = defineProps<{
  request: ApiRequest
  result: ApiResult | null
  sending: boolean
  discovering: boolean
}>()
const emit = defineEmits<{
  send: []
  cancel: []
  curl: [text: string]
  discover: [accept: (methods: GrpcMethod[]) => void]
  protocol: []
}>()
const methodOptions = [...methods, 'gRPC'].map((value) => ({ value, label: value }))
const bodyOptions = [
  { value: 'none', label: '无请求体' },
  { value: 'json', label: 'JSON' },
  { value: 'text', label: '纯文本' },
  { value: 'form', label: '表单（URL 编码）' },
]
const authOptions = [
  { value: 'none', label: '无需授权' },
  { value: 'bearer', label: 'Bearer Token' },
  { value: 'basic', label: 'Basic Auth' },
]
const grpc = computed(() => props.request.method === 'gRPC')
const tab = ref(grpc.value ? '服务' : '参数')
const tabs = computed(() =>
  grpc.value ? ['服务', '元数据', '消息', '授权', '变量'] : ['参数', '请求头', '请求体', '授权', '变量'],
)
const grpcKind = ref<GrpcMethod['kind']>()
const stream = ref<string[]>([])
const unsubscribe = window.termdesk?.apiClient?.onGrpcMessage((text) => {
  if (grpc.value && props.sending && !props.discovering) stream.value.push(text)
})
onBeforeUnmount(() => unsubscribe?.())
watch(
  () => props.sending,
  (value) => {
    if (value && !props.discovering) stream.value = []
  },
)
// Keep protocol drafts separate so switching cannot forward HTTP credentials to gRPC.
let otherDraft: ApiRequest | undefined
function resetAuth() {
  props.request.secret = ''
  props.request.username = ''
}
function setMethod(method: string) {
  const request = props.request
  if (grpc.value === (method === 'gRPC')) {
    request.method = method
    return
  }
  const previous = structuredClone(toRaw(request))
  const next = otherDraft ?? newRequest()
  otherDraft = previous
  delete request.grpc
  delete request.autoToken
  delete request.extract
  Object.assign(request, next, { method })
  if (grpc.value) {
    request.grpc ??= { rpc: '', protos: [] }
    request.bodyType = 'json'
  }
  params.value = queryRows(request.url)
  tab.value = grpc.value ? '服务' : '参数'
  responseTab.value = '响应体'
  stream.value = []
  grpcKind.value = undefined
  emit('protocol')
}
const origin = computed(() => apiOrigin(props.request.url, props.request.method))
const variables = shallowRef<ApiVariableInfo[]>([])
const entries = computed(() => variables.value.filter((entry) => entry.origin === origin.value))
const defined = computed(() => new Set(entries.value.map((entry) => entry.name)))
let revision = 0
function updated(list: ApiVariableInfo[]) {
  revision++
  variables.value = list
}
async function refresh() {
  const api = window.termdesk?.apiClient
  if (!api) return
  const id = ++revision
  try {
    const list = await api.variables()
    if (id === revision) variables.value = list
  } catch {
    if (id === revision) notify('无法读取本地变量', 'error')
  }
}
onMounted(refresh)
onActivated(refresh)
watch(tab, (name) => {
  if (name === '变量') void refresh()
})
watch(
  () => props.result,
  (result) => {
    if (result?.cacheError) notify(result.cacheError, 'error')
    if (result?.cached?.length) {
      void refresh()
      notify('已缓存变量 ' + result.cached.map((name) => '{{' + name + '}}').join('、'))
    }
  },
)
const responseTab = ref('响应体')
const canBody = computed(() => !['GET', 'HEAD'].includes(props.request.method))
const params = ref(queryRows(props.request.url))
const rows = computed(() => (tab.value === '参数' ? params.value : props.request.headers))
function setUrl(value: string) {
  props.request.url = value
  params.value = queryRows(value)
}
function paste(event: ClipboardEvent) {
  const text = event.clipboardData?.getData('text/plain').trim()
  if (!grpc.value && text && /^curl\s/.test(text)) {
    event.preventDefault()
    emit('curl', text)
  }
}
function edit(index: number, field: keyof Pair, value: string) {
  if (!rows.value[index]) rows.value.push({ key: '', value: '' })
  rows.value[index][field] = value
  syncQuery()
}
function syncQuery() {
  if (tab.value === '参数') props.request.url = withQuery(props.request.url, params.value)
}
function remove(index: number) {
  rows.value.splice(index, 1)
  syncQuery()
}
function formatBody() {
  try {
    props.request.body = prettyJson(props.request.body)
  } catch {
    notify('请检查 JSON 格式、大小和嵌套层数', 'error')
  }
}
const formatted = computed(() => {
  const body = props.result?.body
  if (!body || props.result?.truncated || body.length > 524288 || !/^\s*[\[{]/.test(body)) return ''
  try {
    return prettyJson(body)
  } catch {
    return ''
  }
})
const output = computed(() => {
  if (!props.result) return ''
  if (responseTab.value === '尾部元数据')
    return (props.result.trailers ?? []).map((h) => h.key + ': ' + h.value).join('\n')
  if (responseTab.value === '响应头' || responseTab.value === '初始元数据')
    return props.result.headers.map((h) => h.key + ': ' + h.value).join('\n')
  return responseTab.value === '响应体' && formatted.value ? formatted.value : props.result.body
})
async function copy() {
  try {
    await navigator.clipboard.writeText(output.value)
    notify('已复制响应内容')
  } catch {
    notify('复制失败，请手动选择内容', 'error')
  }
}
</script>

<template>
  <section
    class="editor"
    @keydown.meta.enter.prevent="!sending && emit('send')"
    @keydown.ctrl.enter.prevent="!sending && emit('send')"
  >
    <div class="line address">
      <Select
        :model-value="request.method"
        @update:model-value="setMethod"
        label="请求方法"
        :disabled="sending"
        :options="methodOptions"
      />
      <Input
        :model-value="request.url"
        label="请求地址"
        :disabled="sending"
        :placeholder="grpc ? 'grpc://localhost:50051 或 grpcs://example.com:443' : '输入请求 URL 或粘贴 cURL'"
        @update:model-value="setUrl"
        @paste="paste"
      />
      <Button v-if="sending" @click="emit('cancel')"><Square />取消</Button>
      <Button
        v-else
        variant="primary"
        :disabled="!request.url.trim() || (grpc && !request.grpc?.rpc.trim())"
        title="发送（⌘ / Ctrl + Enter）"
        @click="emit('send')"
        ><Send />发送</Button
      >
    </div>
    <div class="split">
      <TooltipProvider :delay-duration="180" disable-hoverable-content ignore-non-keyboard-focus>
        <section class="pane">
          <div class="api-tabs">
            <button v-for="name in tabs" :key="name" :aria-pressed="tab === name" @click="tab = name">
              {{ name }}<small v-if="name === '参数' && params.length">{{ params.length }}</small>
              <small v-if="(name === '请求头' || name === '元数据') && request.headers.length">{{
                request.headers.length
              }}</small>
              <small v-if="name === '变量' && entries.length">{{ entries.length }}</small>
              <i
                v-if="
                  (name === '授权' && request.auth !== 'none') ||
                  (name === '请求体' && canBody && request.bodyType !== 'none')
                "
              />
            </button>
          </div>
          <ApiGrpc
            v-if="grpc && request.grpc"
            v-show="tab === '服务'"
            :config="request.grpc"
            :url="request.url"
            :sending="sending"
            :discovering="discovering"
            @discover="emit('discover', $event)"
            @selected="grpcKind = $event"
          />
          <div v-if="tab === '参数' || tab === '请求头' || tab === '元数据'" :key="tab" class="pairs">
            <div v-for="index in rows.length + 1" :key="index" class="line">
              <Input
                :model-value="rows[index - 1]?.key ?? ''"
                :label="tab + '名 ' + index"
                :placeholder="tab + '名'"
                :disabled="sending"
                @update:model-value="edit(index - 1, 'key', $event)"
              />
              <ApiVariableInput
                v-if="tab !== '参数'"
                :model-value="rows[index - 1]?.value ?? ''"
                :label="tab + '值 ' + index"
                :placeholder="tab + '值或 {{变量名}}'"
                :origin="origin"
                :defined="defined"
                :disabled="sending"
                @refresh="refresh"
                @update:model-value="edit(index - 1, 'value', $event)"
              />
              <Input
                v-else
                :model-value="rows[index - 1]?.value ?? ''"
                :label="tab + '值 ' + index"
                :placeholder="tab + '值'"
                :disabled="sending"
                @update:model-value="edit(index - 1, 'value', $event)"
              />
              <Button
                v-if="index <= rows.length"
                variant="ghost"
                size="icon-sm"
                :aria-label="'移除' + tab + index"
                :disabled="sending"
                @click="remove(index - 1)"
                ><X
              /></Button>
              <Plus v-else class="add" aria-hidden="true" />
            </div>
          </div>
          <div v-else-if="tab === '消息'" class="fields">
            <div class="line">
              <strong class="rpc" :title="request.grpc?.rpc">{{
                request.grpc?.rpc || '请在服务中选择方法'
              }}</strong>
              <Button size="sm" :disabled="sending" @click="formatBody">格式化</Button>
            </div>
            <p>
              {{
                grpcKind === 'client_streaming' || grpcKind === 'bidi_streaming'
                  ? '按 JSON 数组顺序发送消息，发送完毕后关闭写入端。'
                  : '使用 Protobuf JSON。客户端流和双向流请填写 JSON 数组。'
              }}
            </p>
            <Textarea
              v-model="request.body"
              label="gRPC 消息"
              :disabled="sending"
              :placeholder="grpcKind === 'client_streaming' || grpcKind === 'bidi_streaming' ? '[{}, {}]' : '{}'"
            />
          </div>
          <div v-else-if="tab === '请求体'" class="fields">
            <p v-if="!canBody">{{ request.method }} 请求不发送请求体</p>
            <template v-else>
              <div class="line">
                <Select
                  v-model="request.bodyType"
                  label="请求体类型"
                  :disabled="sending"
                  :options="bodyOptions"
                />
                <Button v-if="request.bodyType === 'json'" size="sm" :disabled="sending" @click="formatBody"
                  >格式化</Button
                >
              </div>
              <Textarea
                v-if="request.bodyType !== 'none'"
                v-model="request.body"
                label="请求体"
                :disabled="sending"
                :placeholder="
                  request.bodyType === 'form'
                    ? 'name=demo&limit=10'
                    : request.bodyType === 'json'
                      ? '{ }'
                      : '输入请求内容'
                "
              />
            </template>
          </div>
          <div v-else-if="tab === '授权'" class="fields">
            <Select
              v-model="request.auth"
              label="授权方式"
              :disabled="sending"
              :options="authOptions"
              @update:model-value="resetAuth"
            />
            <Input
              v-if="request.auth === 'basic'"
              v-model="request.username"
              label="用户名"
              placeholder="用户名"
              :disabled="sending"
              autocomplete="off"
            />
            <Input
              v-if="request.auth === 'basic'"
              v-model="request.secret"
              label="授权凭据"
              type="password"
              autocomplete="new-password"
              :disabled="sending"
              placeholder="密码"
            />
            <template v-if="request.auth === 'bearer'">
              <ApiVariableInput
                v-model="request.secret"
                bearer
                label="授权凭据"
                placeholder="Bearer Token 或 {{token}}"
                :origin="origin"
                :defined="defined"
                :disabled="sending"
                @refresh="refresh"
              />
              <p>
                输入
                <code v-text="'{{token}}'" /> 引用登录令牌，悬停查看是否已赋值。在「变量」中管理当前地址的缓存。
              </p>
            </template>
            <p>
              {{
                grpc ? 'API Key 可在元数据中填写。' : 'API Key 可在请求头或参数中填写。'
              }}点击「保存」或「另存为」会一并保存授权信息。
            </p>
          </div>
          <ApiVariables
            v-else-if="tab === '变量'"
            :request="request"
            :result="result"
            :origin="origin"
            :entries="entries"
            :sending="sending"
            @updated="updated"
          />
        </section>
      </TooltipProvider>
      <section class="pane response">
        <div class="api-tabs">
          <button
            v-for="name in grpc ? ['响应体', '原文', '初始元数据', '尾部元数据'] : ['响应体', '原文', '响应头']"
            :key="name"
            :aria-pressed="responseTab === name"
            @click="responseTab = name"
          >
            {{ name }}
          </button>
          <Button
            variant="ghost"
            size="icon-sm"
            title="复制响应内容"
            aria-label="复制响应内容"
            :disabled="!output"
            @click="copy"
            ><Copy
          /></Button>
        </div>
        <template v-if="sending && !discovering && stream.length">
          <div class="line stats">已接收 {{ stream.length }} 条消息</div>
          <pre tabindex="0">{{ stream.join('\n') }}</pre>
        </template>
        <div v-else-if="sending || !result" class="empty">
          <Braces />{{ discovering ? '正在读取服务定义…' : sending ? '正在发送请求…' : '等待发送请求' }}
        </div>
        <template v-else>
          <div class="line stats">
            <strong v-if="result.grpc" :class="{ bad: result.status !== 0 }"
              >gRPC {{ result.status }} {{ result.statusText }}</strong
            >
            <strong v-else-if="result.status" :class="{ bad: result.status >= 400 }"
              >{{ result.status }} {{ result.statusText }}</strong
            >
            <strong v-if="result.error" class="bad">{{ result.error }}</strong>
            <span>{{ result.duration }} ms</span><span>{{ result.bytes.toLocaleString() }} B</span>
            <span v-if="result.truncated">仅显示前 2 MiB</span>
          </div>
          <pre v-if="output" tabindex="0">{{ output }}</pre>
          <div v-else class="empty">{{ responseTab === '响应头' ? '无响应头' : '无响应体' }}</div>
        </template>
      </section>
    </div>
  </section>
</template>

<style scoped>
.editor,
.pane,
.fields {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
}
.editor {
  flex: 1;
  overflow: auto;
  container-type: inline-size;
}
.line,
.api-tabs,
.api-tabs button {
  display: flex;
  align-items: center;
  gap: 8px;
}
.address {
  padding: 14px 16px;
  border-bottom: 1px solid var(--toolbar-divider);
}
.address :deep(.input),
.address .button {
  height: 36px;
  min-height: 36px;
}
.address :deep(.termdesk-select-trigger) {
  width: 106px;
  flex: none;
}
.address :deep(input) {
  flex: 1;
  min-width: 0;
  font-family: ui-monospace, monospace;
}
.button {
  white-space: nowrap;
  flex: none;
}
.button svg {
  width: 15px;
  height: 15px;
}
.split {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  flex: 1;
  min-height: 240px;
  grid-template-rows: minmax(0, 1fr);
}
.response {
  border-left: 1px solid var(--toolbar-divider);
}
.api-tabs {
  flex: none;
  gap: clamp(12px, 2cqw, 22px);
  padding: 0 16px;
  height: 42px;
  border-bottom: 1px solid var(--toolbar-divider);
  overflow-x: auto;
}
.api-tabs button[aria-pressed] {
  flex: none;
  height: 100%;
  padding: 0;
  font-size: 12px;
  white-space: nowrap;
  color: var(--console-secondary);
  gap: 4px;
}
.api-tabs button[aria-pressed='true'] {
  color: var(--primary);
  box-shadow: inset 0 -2px var(--primary);
  font-weight: 600;
}
.api-tabs .button {
  margin-left: auto;
}
.api-tabs i {
  width: 5px;
  height: 5px;
  background: var(--primary);
  border-radius: 50%;
}
.pairs,
.fields {
  padding: 14px;
  overflow: auto;
  flex: 1;
}
.pairs .line {
  display: grid;
  grid-template-columns: minmax(0, 2fr) minmax(0, 3fr) 28px;
  margin-bottom: 8px;
}
.pairs :deep(.input),
.fields :deep(.input) {
  min-width: 0;
  height: 34px;
  font-size: 13px;
}
.add {
  width: 15px;
  height: 15px;
  margin: auto;
  color: var(--muted-foreground);
}
.fields {
  gap: 12px;
}
.rpc {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  margin-right: auto;
  font-size: 13px;
}
.fields > * {
  flex-shrink: 0;
}
.fields :deep(textarea.input) {
  flex: 1;
  font:
    13px/1.6 ui-monospace,
    monospace;
  resize: none;
  min-height: 110px;
}
.fields p,
.stats,
.empty {
  color: var(--console-secondary);
  font-size: 12px;
}
.stats {
  padding: 10px 16px;
  background: var(--control-background);
  flex-wrap: wrap;
  gap: 12px;
  overflow-wrap: anywhere;
}
.stats strong {
  color: var(--success);
}
.stats .bad {
  color: var(--destructive);
}
pre {
  padding: 14px 16px;
  margin: 0;
  overflow: auto;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  user-select: text;
  font:
    13px/1.6 ui-monospace,
    monospace;
}
.empty {
  flex: 1;
  display: grid;
  place-content: center;
  justify-items: center;
  gap: 12px;
}
.empty svg {
  width: 48px;
  height: 48px;
  padding: 12px;
  border-radius: 12px;
  color: var(--primary);
  background: var(--primary-soft);
}
@container (max-width: 740px) {
  .split {
    grid-template-columns: minmax(0, 1fr);
    grid-template-rows: minmax(200px, 1fr) minmax(200px, 1fr);
    min-height: 400px;
  }
  .response {
    border-left: 0;
    border-top: 1px solid var(--toolbar-divider);
  }
}
@container (max-width: 435px) {
  .address {
    padding: 10px;
    flex-wrap: wrap;
  }
  .address :deep(input) {
    order: -1;
    flex-basis: 100%;
  }
  .address .button {
    margin-left: auto;
  }
}
</style>
