<script setup lang="ts">
defineOptions({ inheritAttrs: false });
defineProps<{
  modelValue: string;
  placeholder?: string;
  label: string;
  type?: string;
  step?: string;
  min?: string;
  max?: string;
  prefix?: string;
}>();
defineEmits<{ "update:modelValue": [value: string] }>();
</script>
<template>
  <span v-if="prefix" class="input-with-prefix"
    ><span class="input-prefix" aria-hidden="true">{{ prefix }}</span
    ><input
      v-bind="$attrs"
      autocorrect="off"
      autocapitalize="off"
      spellcheck="false"
      class="input"
      :type="type || 'text'"
      :value="modelValue"
      :placeholder="placeholder"
      :step="step"
      :min="min"
      :max="max"
      :aria-label="label"
      @input="
        $emit('update:modelValue', ($event.target as HTMLInputElement).value)
      "
  /></span>
  <input
    v-else
    v-bind="$attrs"
    autocorrect="off"
    autocapitalize="off"
    spellcheck="false"
    class="input"
    :type="type || 'text'"
    :value="modelValue"
    :placeholder="placeholder"
    :step="step"
    :min="min"
    :max="max"
    :aria-label="label"
    @input="
      $emit('update:modelValue', ($event.target as HTMLInputElement).value)
    "
  />
</template>
<style scoped>
.input-with-prefix {
  position: relative;
  display: block;
  width: 100%;
  min-width: 0;
}
.input-prefix {
  position: absolute;
  inset-inline-start: 12px;
  top: 50%;
  transform: translateY(-50%);
  color: var(--muted-foreground);
  pointer-events: none;
}
.input-with-prefix .input {
  padding-inline-start: 30px;
}
</style>
