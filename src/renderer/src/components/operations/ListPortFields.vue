<script setup lang="ts">
import Select from '../ui/Select.vue'
import type {FirewallRule} from '../../../../shared/operations'

const port = defineModel<string>('port', {required:true})
const protocol = defineModel<FirewallRule['protocol']>('protocol', {required:true})
defineProps<{disabled?:boolean}>()
</script>

<template>
  <div class="fw-fields">
    <label>目标端口<input v-model.trim="port" class="input" inputmode="numeric" placeholder="留空表示全部" :disabled="disabled"/></label>
    <label v-if="port">协议<Select v-model="protocol" label="端口协议" :disabled="disabled"
      :options="[{value:'tcp',label:'TCP'},{value:'udp',label:'UDP'},{value:'all',label:'ALL'}]"/></label>
  </div>
</template>
