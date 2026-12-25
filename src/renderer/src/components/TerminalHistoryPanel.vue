<script setup lang="ts">
import {computed} from 'vue'
import {RotateCw,Search} from '@lucide/vue'
import {snippetsSupported,snippetsUnavailableReason} from '../snippets'
import Button from './ui/Button.vue'

const props=defineProps<{
  history:string[];connected:boolean;historyLoaded:boolean;historyLoading:boolean;historySaveBusy:boolean
}>()
const emit=defineEmits<{refresh:[];paste:[command:string];save:[command:string]}>()
const historyFilter=defineModel<string>('filter',{default:''})
const expandedHistory=defineModel<string>('expanded',{default:''})
const visibleHistory=computed(()=>props.history.filter(command=>command.toLowerCase().includes(historyFilter.value.toLowerCase())))
</script>
<template>
<section class="terminal-tool-panel history-panel">
  <div class="terminal-search"><Search/><input v-model="historyFilter" aria-label="筛选命令历史" placeholder="搜索命令历史…" maxlength="256" autocorrect="off" autocapitalize="off" spellcheck="false"/>
  <Button variant="ghost" size="icon-sm" aria-label="刷新命令历史" title="读取远程已保存历史" :disabled="!connected||historyLoading" @click="emit('refresh')"><RotateCw :class="{spinning:historyLoading}"/></Button></div>
  <div class="terminal-history-list">
  <div v-for="(command,i) in visibleHistory" :key="i" class="command-row history-row" :class="{selected:expandedHistory===command,expanded:expandedHistory===command}">
  <button class="command-row-main history-command" :title="command" aria-description="单击展开完整命令，双击填入终端，不执行" :aria-expanded="expandedHistory===command" @click="expandedHistory=expandedHistory===command?'':command" @dblclick="emit('paste',command)">{{command}}</button>
  <div class="command-row-actions">
  <Button variant="ghost" size="sm" :aria-label="`保存命令片段 ${command}`" :title="snippetsSupported?'保存到 Snippets':snippetsUnavailableReason" :disabled="historySaveBusy||!snippetsSupported" @click.stop="$event.detail<2&&emit('save',command)" @dblclick.stop>Save</Button>
  <Button variant="ghost" size="sm" :aria-label="`填入历史命令 ${command}，不执行`" title="填入终端，不执行" :disabled="!connected" @click.stop="$event.detail<2&&emit('paste',command)" @dblclick.stop>Paste</Button></div></div>
  <p v-if="!visibleHistory.length&&(historyLoading||historyLoaded)" class="terminal-tool-hint">{{historyLoading?'正在读取…':historyFilter?'没有匹配的命令':'没有已保存的 Bash / Zsh 历史'}}</p></div>
  </section>
</template>
