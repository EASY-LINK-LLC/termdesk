<script setup lang="ts">
import { ref, useId } from 'vue'
import { Eye, EyeOff } from '@lucide/vue'
import Input from './ui/Input.vue'
import Textarea from './ui/Textarea.vue'
import PasswordVisibilityButton from './ui/PasswordVisibilityButton.vue'

defineProps<{ value: string; kind: '密码' | '私钥'; fieldLabel?: string }>()
const shown = ref(false)
const fieldId = useId()
</script>

<template>
 <label class="export-secret-label" :for="fieldId">{{kind}}</label>
 <div class="export-secret-field">
  <Textarea v-if="shown && kind === '私钥'" :id="fieldId" class="key-text" :model-value="value" :label="kind" readonly spellcheck="false" wrap="off"/>
  <Input v-else :id="fieldId" :model-value="shown ? value : '•'.repeat(32)" :type="shown ? 'text' : 'password'" :label="fieldLabel || kind" readonly autocomplete="off" spellcheck="false"/>
  <PasswordVisibilityButton size="icon-sm" class="export-secret-eye" :aria-label="(shown ? '隐藏' : '显示') + kind" :title="(shown ? '隐藏' : '显示') + kind" @click="shown = !shown">
   <EyeOff v-if="shown"/><Eye v-else/>
  </PasswordVisibilityButton>
 </div>
</template>

<style scoped>
.export-secret-label {
 display: block;
 margin-bottom: 5px;
 color: light-dark(#4c5560, var(--muted-foreground));
 font-size: 12px;
 font-weight: 550;
 line-height: 16px;
}
.export-secret-field { position: relative; }
.export-secret-field .input {
 width: 100%;
 height: 40px;
 padding: 0 44px 0 14px;
 border: 1px solid light-dark(#ccd1d8, var(--border));
 border-radius: 8px;
 background: light-dark(#f3f5f7, var(--muted));
 font: 14px/1.5 ui-monospace, Menlo, Consolas, monospace;
}
.export-secret-field .export-secret-eye {
 position: absolute;
 inset: 4px 5px auto auto;
 width: 32px;
 height: 32px;
 color: light-dark(#525d6a, var(--muted-foreground));
}
.export-secret-eye svg { width: 19px; height: 19px; }
.export-secret-field .key-text {
 display: block;
 min-height: 80px;
 height: min(190px, 32dvh);
 padding-block: 9px;
 resize: vertical;
 font-size: 12px;
}
</style>
