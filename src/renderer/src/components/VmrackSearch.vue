<script setup lang="ts">
import {ref} from 'vue'
import {Search,X} from '@lucide/vue'

defineOptions({inheritAttrs:false})
defineProps<{placeholder:string;label?:string;clearLabel?:string}>()
const query=defineModel<string>({required:true})
const searchInput=ref<HTMLInputElement>()

function clearSearch(event?:KeyboardEvent){
  if(!query.value||event?.isComposing)return
  event?.stopPropagation()
  query.value=''
  searchInput.value?.focus()
}
</script>

<template>
  <div class="vm-field vm-search">
    <label>
      <Search aria-hidden="true"/>
      <input ref="searchInput" v-model="query" v-bind="$attrs" :aria-label="label||placeholder"
        :placeholder="placeholder" autocorrect="off" autocapitalize="off" spellcheck="false"
        @keydown.esc="clearSearch"/>
    </label>
    <button v-if="query" type="button" :aria-label="clearLabel||'清空搜索'" @mousedown.prevent @click="clearSearch()">
      <X aria-hidden="true"/>
    </button>
  </div>
</template>

<style scoped src="./vmrackField.css"></style>
<style scoped>
.vm-search{position:relative}
.vm-search label{display:flex;align-items:center;gap:8px;height:100%;padding:0 32px 0 10px;cursor:text}
.vm-search label svg{width:15px;height:15px;stroke-width:2;flex:none}
.vm-search:focus-within label svg{color:var(--primary)}
.vm-search button{position:absolute;right:3px;top:3px;display:grid;place-items:center;width:26px;height:26px;padding:0;border-radius:50%}
.vm-search button svg{width:15px;height:15px;padding:2px;border-radius:50%;stroke-width:3;background:var(--muted-foreground);color:var(--card)}
.vm-search button:hover svg{background:var(--foreground)}
</style>
