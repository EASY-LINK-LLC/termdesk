<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { Fingerprint, X } from '@lucide/vue'
import type { YubiKeyPromptEvent, YubiKeyRole } from '../../../shared/security'
import Button from './ui/Button.vue'

const props = defineProps<{ blocked: boolean }>()
const instructions: Record<YubiKeyRole,string> = {
  primary: '请只插入要登记的主 YubiKey。',
  backup: '请拔出主钥匙，只插入要登记的备用 YubiKey。',
  fido: '请只插入本次要读取或创建凭据的一把 YubiKey。',
  paired: '请插入已配对的主 YubiKey 或备用 YubiKey。',
  'backup-file': '请插入与此备份配对的主 YubiKey 或备用 YubiKey。',
}
const state = ref<{ id: string; stage: 'insert' | 'touch' | 'failed'; message: string; elevationTarget?: string }>()
const title = computed(() => state.value?.stage === 'failed' ? 'YubiKey 操作失败' : state.value?.stage === 'touch' ? '请触摸 YubiKey' : '等待插入 YubiKey')
const container = shallowRef<HTMLElement>()
const dialog = ref<HTMLDialogElement>()
const cancelling = ref(false)
let unsubscribe: (() => void) | undefined

function clear() {
  dialog.value?.close()
  state.value = undefined
  cancelling.value = false
}
async function receive(event: YubiKeyPromptEvent) {
  if (event.stage === 'insert') {
    clear()
    // Keep the top layer inside the active focus trap, including the lock screen.
    container.value = document.querySelector<HTMLElement>('.security-gate')
      ?? Array.from(document.querySelectorAll<HTMLElement>('.dialog-content[data-state="open"]')).at(-1)
      ?? document.body
    state.value = { id: event.id, stage: 'insert', message: instructions[event.role], elevationTarget:event.elevationTarget }
    await nextTick()
    const prompt = dialog.value
    if (state.value?.id === event.id && prompt && !prompt.open) {
      prompt.showModal()
      prompt.focus({ preventScroll: true })
    }
    return
  }
  if (!state.value || state.value.id !== event.id) return
  if (event.stage === 'closed') clear()
  else if (event.stage === 'failed') {
    cancelling.value = false
    state.value = { id: event.id, stage: 'failed', message: event.message }
  } else {
    state.value.stage = 'touch'
    state.value.message = '已识别 YubiKey，请触摸钥匙上的金属触点。'
  }
}
async function dismiss() {
  const active = state.value
  if (!active || cancelling.value) return
  if (active.stage === 'failed') { clear(); return }
  cancelling.value = true
  try { await window.termdesk!.security!.cancelOperation(active.id) }
  catch {
    if (state.value?.id === active.id) {
      cancelling.value = false
      state.value.message = '取消失败，请重试。'
    }
  }
}
function keydown(event: KeyboardEvent) {
  if (!dialog.value?.open) return
  if (event.shiftKey && (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'l') return
  event.stopImmediatePropagation()
  if (event.key === 'Escape') { event.preventDefault(); void dismiss() }
  if (event.key === 'Tab') {
    event.preventDefault()
    document.documentElement.dataset.inputMethod = 'keyboard'
    dialog.value.querySelector('button')?.focus()
  }
}

watch(() => props.blocked, clear, { flush: 'sync' })
onMounted(() => {
  unsubscribe = window.termdesk?.security?.onYubiKeyPrompt(receive)
  window.addEventListener('keydown', keydown, true)
})
onBeforeUnmount(() => {
  unsubscribe?.()
  window.removeEventListener('keydown', keydown, true)
  clear()
})
</script>

<template>
  <Teleport v-if="state && container" :to="container">
    <dialog ref="dialog" class="key-prompt" autofocus aria-labelledby="key-prompt-title" aria-describedby="key-prompt-message" @cancel.prevent="dismiss">
      <h2 id="key-prompt-title">{{ title }}</h2>
      <Button class="key-close" variant="ghost" size="icon" aria-label="关闭 YubiKey 弹层" :disabled="cancelling" @click="dismiss"><X aria-hidden="true"/></Button>
      <div class="device" aria-hidden="true">
        <span class="reticle"></span>
        <div class="key"><span class="plug"></span><span class="casing"><span class="hole"></span><span class="contact"><Fingerprint/></span></span></div>
      </div>
      <p v-if="state.elevationTarget">提权验证 · {{ state.elevationTarget }}</p>
      <p id="key-prompt-message" :class="{failed: state.stage === 'failed'}" role="status">{{ cancelling ? '正在取消…' : state.message }}</p>
    </dialog>
  </Teleport>
</template>

<style scoped>
.key-prompt {
  position:fixed; inset:0; margin:auto; width:min(420px,calc(100vw - 32px)); max-height:calc(100dvh - 32px);
  box-sizing:border-box; padding:24px; border:1px solid var(--border); border-radius:14px; background:var(--card);
  color:var(--foreground); font-family:var(--font-ui); text-align:center; box-shadow:0 18px 56px var(--overlay);
  pointer-events:auto; -webkit-app-region:no-drag;
}
.key-prompt::backdrop { background:var(--overlay); }
.key-prompt:focus { outline:none; }
.key-prompt h2 { margin:0; padding:0 28px; font-size:20px; line-height:28px; }
.key-prompt .key-close { position:absolute; right:12px; top:12px; }
.key-prompt p { margin:12px 0 0; font-size:13px; line-height:20px; color:var(--muted-foreground); overflow-wrap:anywhere; }
.key-prompt p.failed { color:var(--destructive); }
.device {
  position: relative;
  display: grid;
  place-items: center;
  height: 158px;
  margin-top: 12px;
  border-radius: 8px;
  overflow: hidden;
  background: radial-gradient(ellipse, var(--muted), transparent 72%);
}
.device::before,
.device::after {
  content: "";
  position: absolute;
  background: var(--border);
}
.device::before { width: 78%; height: 1px; }
.device::after { width: 1px; height: 90%; }
.reticle {
  position: absolute;
  width: 127px;
  aspect-ratio: 1;
  border: 1px dashed var(--muted-foreground);
  border-radius: 50%;
  outline: 1px solid var(--border);
  outline-offset: 12px;
}
.key {
  position: relative;
  z-index: 1;
  width: 144px;
  height: 56px;
  transform: rotate(-32deg);
  filter: drop-shadow(2px 6px 4px #0004);
}
.casing,
.plug,
.hole,
.contact {
  position: absolute;
}
.casing {
  inset: 0 auto 0 0;
  width: 110px;
  border: 1px solid #85827d;
  border-radius: 28px 9px 9px 28px;
  background: linear-gradient(165deg, #5c5c5d, #323438 48%, #202124);
  box-shadow: inset 0 2px 2px #ffffff31, inset 0 -4px 1px #151619;
}
.plug {
  inset: 12px 0 auto auto;
  width: 43px;
  height: 32px;
  border: 1px solid #aba9a5;
  border-radius: 0 5px 5px 0;
  background: repeating-linear-gradient(90deg, #6d7075 0, #9d9b97 2px, #6d7075 3px);
  box-shadow: inset 0 4px 4px #e8e5e48a, inset 0 -4px 3px #1119;
}
.hole {
  top: 20px;
  left: 10px;
  width: 14px;
  height: 14px;
  border-radius: 50%;
  background: var(--card);
  box-shadow: inset 1px 2px 2px #000;
}
.contact {
  top: 8px;
  right: 14px;
  display: grid;
  place-items: center;
  width: 37px;
  height: 37px;
  border-radius: 50%;
  color: #624827;
  background: linear-gradient(145deg, #f3cc91, #b48a55 65%, #e3be85);
  box-shadow: 0 0 0 2px #272727, inset 0 1px 2px #ffedcd;
}
.contact svg { width: 22px; height: 22px; }
</style>
