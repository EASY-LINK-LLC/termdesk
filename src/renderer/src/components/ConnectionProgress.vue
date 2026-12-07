<script setup lang="ts">
import { computed, ref, useId } from 'vue'
import { Plug, Terminal } from '@lucide/vue'
import type { Host } from '../../../shared/model'
import type { SessionState } from '../../../shared/ssh'
import HostSystemIcon from './HostSystemIcon.vue'
import Button from './ui/Button.vue'

const props = withDefaults(defineProps<{
  host: Pick<Host, 'name' | 'address' | 'port' | 'tags'>
  protocol?: 'SSH' | 'SFTP'
  state: SessionState
  busy?: boolean
  message?: string
  logs: string[]
  embedded?: boolean
  closeLabel?: string
}>(), { protocol: 'SSH', busy: false, message: '', embedded: false, closeLabel: '关闭' })
defineEmits<{ close: [] }>()

const showLogs = ref(false)
const logRegionId = `connection-log-${useId()}`
const connecting = computed(() => props.busy || ['connecting', 'verifying', 'authenticating'].includes(props.state))
const complete = computed(() => props.state === 'connected' && !connecting.value)
const stage = computed(() => props.message || (connecting.value ? `正在建立 ${props.protocol} 连接` : props.state === 'connected' ? `${props.protocol} 已连接` : props.state === 'error' ? `${props.protocol} 连接失败` : `等待连接 ${props.protocol}`))
const closeTitle = computed(() => props.protocol === 'SFTP' ? '关闭文件连接，不影响终端' : connecting.value ? '取消连接并关闭标签' : '关闭连接')
</script>

<template>
  <div class="connection-view" :class="{ 'connection-embedded': embedded }">
    <div class="connection-panel">
      <header class="connection-host">
        <HostSystemIcon :host="host" :tags="host.tags" />
        <div class="connection-identity">
          <h1 :title="host.name">{{ host.name }}</h1>
          <p :title="`SSH ${host.address}:${host.port}`">SSH {{ host.address }}:{{ host.port }}</p>
        </div>
        <Button :aria-expanded="showLogs" :aria-controls="logRegionId" @click="showLogs = !showLogs">{{ showLogs ? '收起日志' : '查看日志' }}</Button>
      </header>
      <div class="connection-route" role="img" :aria-label="stage">
        <div class="connection-step source" :class="{ current: connecting, failed: state === 'error', complete }"><span><Plug /></span></div>
        <div class="connection-line" />
        <div class="connection-step destination" :class="{ complete }"><span><Terminal /></span></div>
      </div>
      <p v-if="message || connecting || complete" class="connection-status" :class="{ 'form-error': state === 'error', 'status-only': connecting }" role="status">{{ stage }}</p>
      <slot />
      <Button class="connection-close" :title="closeTitle" @click="$emit('close')">{{ closeLabel }}</Button>
      <div v-if="showLogs" :id="logRegionId" class="connection-logs" role="region" aria-label="连接日志">
        <p v-if="!logs.length">尚未开始连接</p>
        <p v-for="(line, index) in logs" :key="index">{{ line }}</p>
      </div>
    </div>
  </div>
</template>
