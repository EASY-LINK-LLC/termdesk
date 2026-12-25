<script setup lang="ts">
import {ref} from 'vue'
import {CaseSensitive,ChevronDown,ChevronUp,Search} from '@lucide/vue'
import {platform,shortcutLabel} from '../platform'
import Button from './ui/Button.vue'

defineProps<{searchResult:{resultIndex:number;resultCount:number}}>()
const emit=defineEmits<{find:[previous:boolean];close:[]}>()
const query=defineModel<string>({required:true})
const caseSensitive=defineModel<boolean>('caseSensitive',{required:true})
const searchField=ref<HTMLInputElement>()
defineExpose({focus:()=>searchField.value?.focus()})
</script>
<template>
<section class="terminal-tool-panel">
  <form class="terminal-search" @submit.prevent="emit('find',false)"><Search/><input ref="searchField" v-model="query" aria-label="搜索终端输出" :placeholder="platform==='darwin'?'搜索终端 · '+shortcutLabel('F'):'搜索终端'" maxlength="256" @keydown.escape="emit('close')" @keydown.enter.shift.prevent="emit('find',true)" autocorrect="off" autocapitalize="off" spellcheck="false"/>
  <Button type="button" variant="ghost" size="icon-sm" aria-label="上一个匹配" :disabled="!query" @click="emit('find',true)"><ChevronUp/></Button>
  <Button type="submit" variant="ghost" size="icon-sm" aria-label="下一个匹配" :disabled="!query"><ChevronDown/></Button></form>
  <div class="terminal-search-options">
  <Button variant="ghost" size="sm" :aria-pressed="caseSensitive" :class="{selected:caseSensitive}" @click="caseSensitive=!caseSensitive"><CaseSensitive/>区分大小写</Button><span role="status">{{query?(searchResult.resultCount?`${searchResult.resultIndex+1} / ${searchResult.resultCount}`:'无匹配'):''}}</span></div>
  </section>
</template>
