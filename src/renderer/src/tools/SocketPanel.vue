<script setup lang="ts">
import { nextTick, onBeforeUnmount, ref } from 'vue'
import { Send, Trash2 } from '@lucide/vue'
import Input from '../components/ui/Input.vue'
import Button from '../components/ui/Button.vue'
import Textarea from '../components/ui/Textarea.vue'
import { notify } from '../tips'

const api = window.termdesk?.toolbox
const address = ref('')
const message = ref('')
const state = ref<'未连接' | '连接中' | '已连接'>('未连接')
const history = ref<{ time: string; direction: string; text: string }[]>([])
const log = ref<HTMLElement>()
function record(direction: string, text: string) {
  history.value.push({ time: new Date().toLocaleTimeString(), direction, text })
  if (history.value.length > 100) history.value.shift()
  void nextTick(() => {
    if (log.value) log.value.scrollTop = log.value.scrollHeight
  })
}
const off = api?.onSocket(({ type, text }) => {
  if (type === 'open') state.value = '已连接'
  if (type === 'close') state.value = '未连接'
  if (type === 'error') notify(text, 'error')
  record(type === 'message' ? '接收' : '系统', text)
})
function fail(error: unknown) {
  notify(String(error).replace(/^.*?Error invoking remote method '[^']+': Error: /, ''), 'error')
}
async function toggle() {
  if (!api) return notify('请在 TermDesk 桌面端使用 WebSocket 调试', 'error')
  try {
    if (state.value === '未连接') {
      state.value = '连接中'
      await api.connect(address.value.trim())
    } else {
      await api.disconnect()
      state.value = '未连接'
      record('系统', '已断开')
    }
  } catch (error) {
    state.value = '未连接'
    fail(error)
  }
}
async function send() {
  if (!api || state.value !== '已连接' || !message.value) return
  const text = message.value
  try {
    await api.send(text)
    record('发送', text)
    if (text === message.value) message.value = ''
  } catch (error) {
    fail(error)
  }
}
onBeforeUnmount(() => {
  off?.()
  void api?.disconnect().catch(() => {})
})
</script>

<template>
  <div class="socket">
    <form @submit.prevent="toggle">
      <Input
        v-model="address"
        label="WebSocket 地址"
        placeholder="ws:// 或 wss://"
        :disabled="state !== '未连接'"
      />
      <Button type="submit" :disabled="!address.trim()">{{ state === '未连接' ? '连接' : '断开' }}</Button>
    </form>
    <div class="summary">
      <strong>{{ state }}</strong
      ><span>最近 100 条消息</span>
      <Button size="icon-sm" variant="ghost" aria-label="清空记录" @click="history = []"><Trash2 /></Button>
    </div>
    <div ref="log" class="messages" role="log">
      <div v-for="(item, i) in history" :key="i">
        <small>{{ item.time }} · {{ item.direction }}</small>
        <pre>{{ item.text }}</pre>
      </div>
    </div>
    <Textarea
      v-model="message"
      label="发送内容"
      placeholder="输入文本消息"
      @keydown.meta.enter.prevent="send"
      @keydown.ctrl.enter.prevent="send"
    />
    <Button variant="primary" :disabled="state !== '已连接' || !message" @click="send"><Send />发送</Button>
  </div>
</template>
<style scoped>
.socket {
  background: var(--card);
  border: 1px solid var(--toolbar-divider);
  border-radius: 12px;
  display: flex;
  flex-direction: column;
  padding: 16px;
  gap: 12px;
}
form,
.summary {
  display: flex;
  align-items: center;
  gap: 10px;
}
form :deep(.input) {
  flex: 1;
  min-width: 0;
}
.button {
  flex: none;
}
.summary .button {
  margin-left: auto;
  width: 28px;
  height: 28px;
  padding: 0;
}
.summary span,
small {
  color: var(--console-secondary);
  font-size: 12px;
}
.messages {
  height: 32vh;
  min-height: 140px;
  overflow: auto;
  border-block: 1px solid var(--border);
  user-select: text;
}
.messages div {
  padding: 8px;
}
pre {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  margin: 4px 0;
}
.socket :deep(textarea.input) {
  min-height: 90px;
}
.socket > .button {
  align-self: flex-end;
  height: 34px;
}
</style>
