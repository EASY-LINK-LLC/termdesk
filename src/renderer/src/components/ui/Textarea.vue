<script setup lang="ts">
defineProps<{ modelValue: string; label: string }>();
defineEmits<{ 'update:modelValue': [value: string] }>();
</script>
<template>
  <textarea
    autocorrect="off"
    autocapitalize="off"
    spellcheck="false"
    class="input"
    :value="modelValue"
    :aria-label="label"
    @input="$emit('update:modelValue', ($event.target as HTMLTextAreaElement).value)"
  />
</template>
