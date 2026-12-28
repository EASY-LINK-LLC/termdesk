<script setup lang="ts">
import { computed } from 'vue'
import { variableNames, variablePattern } from '../../../shared/apiClient'
import ActionTip from './ui/ActionTip.vue'
import Input from './ui/Input.vue'

const props = defineProps<{
  modelValue: string
  label: string
  placeholder: string
  disabled: boolean
  bearer?: boolean
  origin: string
  defined: Set<string>
}>()
const emit = defineEmits<{ 'update:modelValue': [value: string]; refresh: [] }>()
const names = computed(() => variableNames(props.modelValue))
const mask = computed(
  () => props.bearer && !(names.value.length === 1 && props.modelValue.replace(variablePattern, '') === ''),
)
const hint = computed(() => {
  if (!names.value.length) return '输入 {{变量名}} 引用当前地址的变量'
  const entries = names.value
    .slice(0, 8)
    .map(
      (name) =>
        '{{' +
        name +
        '}} ' +
        (!props.origin ? '请先填写请求地址' : props.defined.has(name) ? '已赋值' : '未赋值'),
    )
  if (names.value.length > 8) entries.push('共 ' + names.value.length + ' 个变量')
  return entries.join(' · ')
})
</script>
<template>
  <ActionTip :label="hint">
    <span class="variable-input" @mouseenter="names.length && emit('refresh')">
      <Input
        :model-value="modelValue"
        :type="mask ? 'password' : 'text'"
        :label="label"
        :disabled="disabled"
        :placeholder="placeholder"
        :autocomplete="bearer ? 'new-password' : 'off'"
        :class="{ reference: names.length, missing: names.some((name) => !defined.has(name)) }"
        @update:model-value="emit('update:modelValue', $event)"
      />
    </span>
  </ActionTip>
</template>
<style scoped>
.variable-input {
  display: block;
  width: 100%;
  min-width: 0;
}
.variable-input :deep(.input) {
  width: 100%;
}
.variable-input :deep(.reference) {
  color: var(--primary);
}
.variable-input :deep(.missing) {
  color: var(--destructive);
}
</style>
