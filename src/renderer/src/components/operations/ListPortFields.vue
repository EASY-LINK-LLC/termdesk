<script setup lang="ts">
import { computed, useId } from 'vue'
import Select from '../ui/Select.vue'
import { listPort, type FirewallRule } from '../../../../shared/operations'
import { errorText } from './client'

const port = defineModel<string>('port', {required:true})
const protocol = defineModel<FirewallRule['protocol']>('protocol', {required:true})
defineProps<{disabled?:boolean}>()
const errorId = useId()
const portError = computed(() => {
  try { listPort(port.value); return '' }
  catch (error) { return errorText(error) }
})
</script>

<template>
  <div class="fw-fields ft-port-fields">
    <div class="ft-port">
      <label>目标端口<input v-model.trim="port" class="input" inputmode="numeric" placeholder="留空表示全部端口" :disabled="disabled"
        :aria-invalid="!!portError" :aria-describedby="portError ? errorId : undefined" autocorrect="off" autocapitalize="off" spellcheck="false"/></label>
      <p v-if="portError" :id="errorId" class="ft-error" role="alert">{{portError}}</p>
    </div>
    <label>协议<Select v-if="port" v-model="protocol" label="端口协议" :disabled="disabled"
      :options="[{value:'tcp',label:'TCP'},{value:'udp',label:'UDP'},{value:'all',label:'ALL'}]"/>
      <input v-else class="input" value="全部协议" disabled autocorrect="off" autocapitalize="off" spellcheck="false"/>
    </label>
  </div>
</template>
