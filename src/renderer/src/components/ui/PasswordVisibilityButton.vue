<script setup lang="ts">
import Button from './Button.vue'
</script>

<template>
  <Button variant="ghost" size="icon" class="password-visibility-toggle" tabindex="-1" @pointerdown.prevent>
    <slot/>
  </Button>
</template>

<style scoped>
.password-visibility-toggle:focus { outline: none; box-shadow: none; }
</style>
