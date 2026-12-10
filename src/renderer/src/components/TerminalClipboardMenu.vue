<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { ClipboardPaste, Copy } from '@lucide/vue'
import { securityState } from '../security'
import { notify } from '../tips'
import DropdownMenu from './ui/DropdownMenu.vue'

const props = defineProps<{
  active: boolean
  connectedSession: string
  getSelection: () => string
}>()
const emit = defineEmits<{ paste: [text: string]; focus: [] }>()
const selection = ref('')
const items = computed(() => [
  {id:'copy', label:'复制', icon:Copy, disabled:!selection.value || !props.active},
  {id:'paste', label:'粘贴', icon:ClipboardPaste, disabled:!props.connectedSession || !props.active},
])

let revision = 0
function invalidate() {
  ++revision
  selection.value = ''
}
watch(() => [props.active, props.connectedSession, securityState.locked], invalidate, {flush:'sync'})
onBeforeUnmount(invalidate)

function openChanged(open: boolean) {
  selection.value = open && props.active && !securityState.locked ? props.getSelection() : ''
}

async function select(action: string) {
  if (!props.active || securityState.locked) return
  const request = ++revision
  try {
    if (action === 'copy' && selection.value) {
      await navigator.clipboard.writeText(selection.value)
    } else if (action === 'paste' && props.connectedSession) {
      const text = await navigator.clipboard.readText()
      if (request === revision && text) emit('paste', text)
    }
  } catch {
    if (request === revision) notify(action === 'copy' ? '无法复制终端选区' : '无法读取剪贴板，请使用粘贴快捷键', 'error')
  }
}
function restoreFocus(event: Event) {
  event.preventDefault()
  if (props.active && !securityState.locked) emit('focus')
}
</script>

<template>
  <DropdownMenu context :items="items" @open-change="openChanged" @select="select" @close-auto-focus="restoreFocus">
    <!-- Keep the xterm mount element and its Vue ref separate from the menu trigger. -->
    <div class="terminal-clipboard-target"><slot/></div>
  </DropdownMenu>
</template>

<style scoped>
.terminal-clipboard-target { display: flex; flex: 1; min-width: 0; min-height: 0; }
</style>
