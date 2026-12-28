<script setup lang="ts">
import { PanelLeft } from '@lucide/vue'
import Button from './Button.vue'

defineProps<{ title: string; panel: string }>()
const expanded = defineModel<boolean>({ required: true })
</script>

<template>
  <div class="sidebar-title">
    <Button size="icon-sm" variant="ghost" :aria-label="'切换'+panel" :aria-expanded="expanded"
      :title="(expanded ? '收起' : '展开')+panel" @click="expanded=!expanded">
      <PanelLeft aria-hidden="true"/>
    </Button>
    <h1>{{ title }}</h1>
  </div>
</template>

<style scoped>
.sidebar-title { display:flex; align-items:center; gap:8px; min-height:34px; flex:none }
.sidebar-title .button.icon-sm { width:28px; height:28px; min-height:28px; padding:0 }
.sidebar-title .button svg { width:15px; height:15px }
h1 { margin:0; font-size:20px; font-weight:600 }
</style>
