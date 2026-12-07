<script setup lang="ts">
withDefaults(
  defineProps<{
    variant?: "primary" | "outline" | "ghost" | "destructive";
    size?: "default" | "sm" | "icon" | "icon-sm";
    type?: "button" | "submit" | "reset";
    disabled?: boolean;
  }>(),
  { variant: "outline", size: "default", type: "button" },
);
</script>
<template>
  <button
    :type="type"
    :disabled="disabled"
    class="button"
    :class="[variant, size]"
  >
    <slot />
  </button>
</template>
