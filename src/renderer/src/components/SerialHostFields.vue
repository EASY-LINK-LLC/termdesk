<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { RotateCw } from '@lucide/vue'
import type { SerialSettings } from '../../../shared/serial'
import Button from './ui/Button.vue'
import Input from './ui/Input.vue'
import Select from './ui/Select.vue'

const path = defineModel<string>('path', {required: true})
const settings = defineModel<SerialSettings>('settings', {required: true})
const api = window.termdesk?.serial
const devices = ref<string[]>([]), loading = ref(false), error = ref('')
const dataOptions = ['5','6','7','8'].map(value => ({value,label:value}))
const stopOptions = ['1','2'].map(value => ({value,label:value}))
const parityOptions = [{value:'none',label:'无'},{value:'even',label:'偶校验'},{value:'odd',label:'奇校验'}]
const flowOptions = [{value:'none',label:'无'},{value:'hardware',label:'RTS/CTS'},{value:'software',label:'XON/XOFF'}]
async function refresh() {
  if (!api || loading.value) return
  loading.value = true
  error.value = ''
  try { devices.value = await api.list() }
  catch { devices.value = []; error.value = '无法读取本机串口，可手动填写设备名称。' }
  finally { loading.value = false }
}
onMounted(refresh)
</script>

<template>
  <label>串口设备 <span>*</span><Input v-model="path" label="串口设备" placeholder="例如 COM3 或 /dev/cu.usbserial-1234" required maxlength="256" autocomplete="off"/></label>
  <div v-if="api" class="serial-discovery">
    <Select :model-value="devices.includes(path) ? path : undefined" :options="devices.map(value=>({value,label:value}))" label="检测到的串口" :placeholder="loading?'正在检测…':devices.length?'选择本机串口':'未检测到串口'" :disabled="loading||!devices.length" @update:model-value="path=$event"/>
    <Button type="button" variant="ghost" size="icon" aria-label="刷新串口列表" title="刷新串口列表" :disabled="loading" @click="refresh"><RotateCw/></Button>
  </div>
  <p v-if="error" role="status">{{error}}</p>
  <div class="form-row serial-framing">
    <label>波特率<input v-model.number="settings.baudRate" class="input" type="number" aria-label="波特率" min="1" max="4000000" step="1" required autocorrect="off" autocapitalize="off" spellcheck="false"/></label>
    <label>数据位<Select :model-value="String(settings.dataBits)" :options="dataOptions" label="数据位" @update:model-value="settings.dataBits=Number($event) as SerialSettings['dataBits']"/></label>
    <label>停止位<Select :model-value="String(settings.stopBits)" :options="stopOptions" label="停止位" @update:model-value="settings.stopBits=Number($event) as SerialSettings['stopBits']"/></label>
  </div>
  <div class="form-row">
    <label>校验位<Select :model-value="settings.parity" :options="parityOptions" label="校验位" @update:model-value="settings.parity=$event as SerialSettings['parity']"/></label>
    <label>流控<Select :model-value="settings.flowControl" :options="flowOptions" label="流控" @update:model-value="settings.flowControl=$event as SerialSettings['flowControl']"/></label>
  </div>
</template>

<style scoped>
.serial-framing{grid-template-columns:repeat(3,minmax(0,1fr))}
.serial-discovery{display:flex;align-items:center;gap:8px}
.serial-discovery>.input{flex:1}
</style>
