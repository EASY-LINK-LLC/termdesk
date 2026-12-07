<script setup lang="ts">
import { useId } from 'vue'
import Select from './ui/Select.vue'
import { terminalPreferences, terminalThemes } from '../terminalPreferences'

const id = useId()
const themeOptions = terminalThemes.map(theme => ({ value: theme.id, label: theme.name }))
const fontSizeOptions = [10, 12, 14, 16, 18, 20, 22, 24].map(size => ({
  value: String(size),
  label: `${size} px`
}))

function setFontSize(value: string) {
  if (fontSizeOptions.some(option => option.value === value)) {
    terminalPreferences.value.fontSize = Number(value)
  }
}
</script>

<template>
  <section class="setting-card appearance-settings" aria-label="外观设置">
    <div class="appearance-layout">
      <label :for="id+'-theme'">外观主题</label>
      <label :for="id+'-size'">终端字号</label>
      <div class="theme-control">
        <Select :id="id+'-theme'" v-model="terminalPreferences.theme" label="外观主题" :options="themeOptions" />
      </div>
      <div class="size-control">
        <Select :id="id+'-size'" label="终端字号" :model-value="String(terminalPreferences.fontSize)"
          :options="fontSizeOptions" @update:model-value="setFontSize" />
      </div>
    </div>
  </section>
</template>

<style scoped>
.setting-card.appearance-settings { display: block; padding: 16px 20px; container-type: inline-size; }
.appearance-layout {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) 154px 104px;
  gap: 10px;
  align-items: center;
}
.appearance-layout label { font-size: 13px; white-space: nowrap; }
.appearance-layout .input { width: 100%; }
@container (max-width: 460px) {
  .appearance-layout { grid-template-columns: minmax(0, 1fr) minmax(0, 154px); }
  .appearance-layout label { grid-column: 1; }
  .theme-control { grid-area: 1 / 2; }
  .size-control { grid-area: 2 / 2; }
}
@media (max-width: 700px) { .setting-card.appearance-settings { padding: 16px; } }
</style>
