<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { FileUp, RefreshCw } from '@lucide/vue'
import type { GrpcConfig, GrpcMethod } from '../../../shared/apiClient'
import { notify } from '../tips'
import Button from './ui/Button.vue'
import Input from './ui/Input.vue'
import Select from './ui/Select.vue'
import Textarea from './ui/Textarea.vue'

const props = defineProps<{ config: GrpcConfig; url: string; sending: boolean; discovering: boolean }>()
const emit = defineEmits<{
  discover: [accept: (methods: GrpcMethod[]) => void]
  selected: [kind: GrpcMethod['kind'] | undefined]
}>()
const fileInput = ref<HTMLInputElement>()
const methods = ref<GrpcMethod[]>([])
const file = ref('0')
const sources = [
  { value: 'reflection', label: '服务反射' },
  { value: 'local', label: '本地 .proto' },
]
const local = computed(() => !!props.config.protos.length)
const kinds = {
  unary: '一元调用',
  server_streaming: '服务端流',
  client_streaming: '客户端流',
  bidi_streaming: '双向流',
}
const choices = computed(() => methods.value.map((item) => ({ value: item.path, label: item.path })))
const selected = computed(() => methods.value.find((m) => m.path === props.config.rpc))
const files = computed(() =>
  props.config.protos.map((text, i) => ({
    value: String(i),
    label: '文件 ' + (i + 1) + ' · ' + (text.match(/\b(?:service|package|message)\s+([\w.]+)/)?.[1] ?? '.proto'),
  })),
)
watch(selected, (item) => emit('selected', item?.kind))
watch(
  () => props.config.protos,
  () => {
    methods.value = []
  },
  { deep: true },
)
watch(
  () => props.url,
  () => {
    if (!local.value) methods.value = []
  },
)
let localFiles = ['']
function source(value: string) {
  if (local.value) localFiles = props.config.protos.slice()
  file.value = '0'
  props.config.protos = value === 'local' ? localFiles : []
}
function discover() {
  emit('discover', (list) => {
    methods.value = list
    if (!list.some((m) => m.path === props.config.rpc)) props.config.rpc = list[0].path
  })
}
async function importProto(event: Event) {
  const input = event.target as HTMLInputElement
  const files = Array.from(input.files ?? [])
  input.value = ''
  if (!files.length) return
  if (
    files.length > 32 ||
    files.some((f) => !f.name.toLowerCase().endsWith('.proto')) ||
    files.reduce((n, f) => n + f.size, 0) > 1048576
  )
    return notify('请选择最多 32 个 .proto 文件，合计不超过 1 MiB', 'error')
  try {
    const contents = await Promise.all(files.map((f) => f.text()))
    if (props.sending) return
    file.value = '0'
    props.config.protos = contents
    notify('已导入 ' + contents.length + ' 个定义文件，请解析方法')
  } catch {
    notify('读取 .proto 文件失败', 'error')
  }
}
</script>
<template>
  <div class="grpc-service">
    <div class="row">
      <Select
        label="服务定义来源"
        :model-value="local ? 'local' : 'reflection'"
        :options="sources"
        :disabled="sending"
        @update:model-value="source"
      />
      <Button size="sm" :disabled="sending" @click="fileInput?.click()"><FileUp />导入 .proto</Button>
      <input
        ref="fileInput"
        hidden
        type="file"
        multiple
        accept=".proto"
        aria-label="导入服务定义"
        @change="importProto"
      />
    </div>
    <p v-if="!local">填写主机和端口后读取服务反射。未开启反射时，请导入服务及依赖的 .proto 文件。</p>
    <template v-else>
      <Select v-if="files.length > 1" v-model="file" label="定义文件" :options="files" :disabled="sending" />
      <Textarea
        v-model="config.protos[Number(file)]"
        label="Proto 定义"
        :disabled="sending"
        placeholder="粘贴 .proto 定义，或一次导入服务和依赖文件"
      />
    </template>
    <div class="row">
      <strong>服务方法</strong>
      <Button
        size="sm"
        :disabled="sending || (local ? config.protos.some((text) => !text.trim()) : !url.trim())"
        @click="discover"
      >
        <RefreshCw />{{ discovering ? '读取中…' : local ? '解析方法' : '读取方法' }}
      </Button>
    </div>
    <Select
      v-if="choices.length"
      v-model="config.rpc"
      label="gRPC 方法"
      :options="choices"
      :disabled="sending"
      wide-menu
    />
    <Input
      v-else
      v-model="config.rpc"
      label="gRPC 方法"
      placeholder="package.Service/Method"
      :disabled="sending"
    />
    <p v-if="selected">
      <b>{{ kinds[selected.kind] }}</b> · {{ selected.input }} → {{ selected.output }}
    </p>
    <p>地址用 grpc:// 或 grpcs://（TLS）。仅填写主机和端口时使用明文连接。</p>
  </div>
</template>
<style scoped>
.grpc-service {
  flex: 1;
  padding: 14px;
  overflow: auto;
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
}
.grpc-service > * {
  flex: none;
  min-width: 0;
}
.row {
  display: flex;
  gap: 8px;
  justify-content: space-between;
  align-items: center;
  font-size: 13px;
}
.row .button {
  flex: none;
  white-space: nowrap;
}
.row svg {
  width: 14px;
  height: 14px;
}
p {
  font-size: 12px;
  color: var(--console-secondary);
  line-height: 1.6;
  overflow-wrap: anywhere;
  margin: 0;
}
b {
  color: var(--primary);
}
.grpc-service :deep(.input) {
  min-width: 0;
  width: 100%;
  height: 34px;
  font-size: 13px;
}
.grpc-service :deep(textarea.input) {
  flex: 1 0 126px;
  resize: none;
  font:
    12px/1.55 ui-monospace,
    monospace;
}
</style>
