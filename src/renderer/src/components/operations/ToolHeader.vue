<script setup lang="ts">
import { ArrowLeft, RotateCw } from '@lucide/vue'
import Button from '../ui/Button.vue'
defineProps<{ title:string; refreshLabel:string; backLabel?:string; refreshing?:boolean; busy?:boolean }>()
defineEmits<{ back:[]; refresh:[] }>()
</script>

<template>
  <header class="tool-header">
    <Button size="icon-sm" variant="ghost" :title="backLabel||'返回运维工具'" :aria-label="backLabel||'返回运维工具'" :disabled="busy" @click="$emit('back')"><ArrowLeft/></Button>
    <h2>{{ title }}</h2>
    <Button size="icon-sm" variant="ghost" :title="refreshLabel" :aria-label="refreshLabel" :aria-busy="!!refreshing" :disabled="busy || refreshing" @click="$emit('refresh')"><RotateCw/></Button>
  </header>
</template>

<style scoped>
.tool-header { display:flex; align-items:center; gap:8px; flex-shrink:0; color:var(--toolbar-foreground); }
.tool-header h2 { flex:1; min-width:0; margin:0; color:inherit; font-size:14px; line-height:1.4; font-weight:600; }
</style>
