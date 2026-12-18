<script setup lang="ts">
import { computed } from 'vue'
import { newRule, type FirewallRule } from '../../../../shared/operations'
import Select from '../ui/Select.vue'

defineProps<{outboundDisabled?:boolean; disabled?:boolean}>()
const rule = defineModel<FirewallRule>({ required: true })
const protocol = computed({
  get: () => rule.value.protocol,
  set: (value: FirewallRule['protocol']) => {
    rule.value.protocol = value
    if (rule.value.port === null && value !== 'all') rule.value.port = newRule().port
  }
})
function setPort(event: Event) {
  const input = event.target as HTMLInputElement
  rule.value.port = input.value === '' && !input.validity.badInput ? null : input.valueAsNumber
}
</script>

<template>
 <div class="fw-fields fw-rule-fields">
   <label>方向<Select v-model="rule.direction" label="规则方向" :disabled="disabled"
     :options="[{value:'in',label:'入站'},{value:'out',label:'出站',disabled:outboundDisabled}]"/></label>
   <label>动作<Select v-model="rule.action" label="规则动作" :disabled="disabled" :options="[{value:'allow',label:'允许'},{value:'deny',label:'拒绝'}]"/></label>
   <label>协议<Select v-model="protocol" label="传输协议" :disabled="disabled"
     :options="[{value:'tcp',label:'TCP'},{value:'udp',label:'UDP'},{value:'all',label:'ALL'}]"/></label>
   <label>目标端口<input class="input" type="number" min="1" max="65535"
     :value="rule.port" :placeholder="protocol === 'all' ? '留空表示全部端口' : undefined" :disabled="disabled"
     :required="protocol !== 'all'" @input="setPort" autocorrect="off" autocapitalize="off" spellcheck="false"/></label>
   <label>{{rule.direction==='out'?'目标网段':'来源网段'}}<input v-model.trim="rule.source" class="input" placeholder="0.0.0.0/0" :disabled="disabled" required autocorrect="off" autocapitalize="off" spellcheck="false"/></label>
   <slot name="scope"/>
   <label class="wide">备注<input v-model="rule.note" class="input" placeholder="选填" :disabled="disabled" maxlength="80" autocorrect="off" autocapitalize="off" spellcheck="false"/></label>
 </div>
</template>
