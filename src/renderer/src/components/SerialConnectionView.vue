<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import type { Host } from '../../../shared/model'
import type { SessionState } from '../../../shared/ssh'
import { terminalPreferences, terminalRenderOptions, terminalThemes, terminalTypography } from '../terminalPreferences'
import { securityState } from '../security'
import TerminalClipboardMenu from './TerminalClipboardMenu.vue'
import Button from './ui/Button.vue'
import Dialog from './ui/Dialog.vue'

const props = defineProps<{host: Host; active: boolean}>()
const emit = defineEmits<{state:[state:SessionState]; output:[]}>()
const api = window.termdesk?.serial
const canvas = ref<HTMLDivElement>(), details = ref(false), message = ref(''), state = ref<SessionState>('idle')
let id = '', terminal: Terminal | undefined, observer: ResizeObserver | undefined, unsubscribe = () => {}
const fit = new FitAddon()
const options = () => ({
  ...terminalTypography, fontSize:terminalPreferences.value.fontSize,
  ...terminalRenderOptions(terminalThemes.find(theme=>theme.id===terminalPreferences.value.theme) || terminalThemes[0])
})
function setState(value: SessionState, text: string) {
  state.value = value
  message.value = text
  emit('state', value)
}
function fitTerminal() {
  if (canvas.value?.clientWidth && canvas.value.clientHeight && props.active) fit.fit()
}
function focusTerminal() {
  if (!props.active || !terminal || details.value) return false
  terminal.focus()
  return true
}
function failure(error: unknown) {
  return error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': Error: /, '') : '串口连接失败'
}
async function connect() {
  if (securityState.locked || state.value === 'connecting' || state.value === 'connected') return
  if (!api || !props.host.serial) { setState('error', '请在 TermDesk 桌面版打开串口'); return }
  const attempt = crypto.randomUUID()
  id = attempt
  setState('connecting', '正在打开串口…')
  try {
    await api.open(attempt, props.host.address, {...props.host.serial})
    if (id === attempt) { setState('connected', '已连接'); focusTerminal() }
  } catch (error) {
    if (id === attempt) { id = ''; setState('error', failure(error)) }
  }
}
onMounted(() => {
  terminal = new Terminal({...options(), rightClickSelectsWord:false, cursorBlink:true, scrollback:5000})
  terminal.loadAddon(fit)
  terminal.open(canvas.value!)
  observer = new ResizeObserver(fitTerminal)
  observer.observe(canvas.value!)
  terminal.onData(data => {
    if (!props.active || securityState.locked || !id || state.value !== 'connected') return
    const attempt = id
    void api?.write(attempt, data).catch(error => {
      if (id !== attempt || securityState.locked) return
      id = ''
      void api.close(attempt).catch(()=>{})
      setState('error', failure(error))
    })
  })
  unsubscribe = api?.onEvent(event => {
    if (event.id !== id) return
    if (event.type === 'data') { terminal?.write(new Uint8Array(event.data)); emit('output') }
    else { id = ''; setState('closed', event.message) }
  }) || (()=>{})
  void connect()
})
watch(terminalPreferences, () => { if (terminal) { terminal.options = options(); fitTerminal() } }, {deep:true})
watch(() => props.active, async active => { if (active) { await nextTick(); fitTerminal(); focusTerminal() } })
onBeforeUnmount(() => {
  unsubscribe()
  observer?.disconnect()
  if (id) void api?.close(id).catch(()=>{})
  id = ''
  terminal?.dispose()
})
defineExpose({focusTerminal, showConnectionDetails: () => { details.value = true }})
</script>

<template>
  <section class="serial-session" aria-label="串口终端">
    <div v-if="state!=='connected'" class="serial-status" role="status">
      <span>{{host.address}} · {{message}}</span>
      <Button v-if="api && (state==='error'||state==='closed')" size="sm" @click="connect">重新连接</Button>
    </div>
    <div class="terminal-canvas"><TerminalClipboardMenu :active="active" :connected-session="state==='connected'?id:''" :get-selection="() => terminal?.getSelection() || ''" @paste="terminal?.paste($event)" @focus="focusTerminal"><div ref="canvas" class="xterm-container"/></TerminalClipboardMenu></div>
    <Dialog v-model:open="details" title="串口连接详情" :description="host.address">
      <p>{{message}}</p>
      <p v-if="host.serial">{{host.serial.baudRate}} baud · {{host.serial.dataBits}} 数据位 · {{host.serial.stopBits}} 停止位 · {{ {none:'无校验',odd:'奇校验',even:'偶校验'}[host.serial.parity] }} · {{ {none:'无流控',hardware:'RTS/CTS',software:'XON/XOFF'}[host.serial.flowControl] }}</p>
    </Dialog>
  </section>
</template>

<style scoped>
.serial-session{display:flex;flex-direction:column;flex:1;min-width:0;min-height:0;height:100%}
.serial-status{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:8px 16px;background:var(--card);color:var(--foreground);font-size:13px}
.serial-session>.terminal-canvas{flex:1;min-height:0;position:relative}
</style>
