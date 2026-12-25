import { shallowRef } from 'vue'
import { clearTip, showLockTip, showTip, tipDuration, tipTimer, type TipTone } from './feedback'

export type { TipTone } from './feedback'
export interface OperationTip { id: number; message: string; tone: TipTone }
export const tips = shallowRef<OperationTip[]>([])
const timers = new Map<number, ReturnType<typeof tipTimer>>()
let nextId = 0

export function dismissTip(id: number) {
  timers.get(id)?.cancel()
  timers.delete(id)
  tips.value = tips.value.filter(tip => tip.id !== id)
}

export function pauseTip(id: number) { timers.get(id)?.pause() }
export function resumeTip(id: number) { timers.get(id)?.resume() }

export function clearTips() {
  clearTip()
  for (const timer of timers.values()) timer.cancel()
  timers.clear()
  tips.value = []
}

export function notify(message: string, tone: TipTone = 'success', lockHost?: HTMLElement, until?: number) {
  if (!message) return
  if (until) return showTip(message, tone, { host: lockHost, lock: !!lockHost, until })
  // The ordinary tips stack is inert while the workspace is locked.
  if (lockHost) return showLockTip(lockHost, message)
  // Native modal dialogs sit above the ordinary tips stack.
  if (typeof document !== 'undefined' && document.querySelector('dialog.fido-prompt[open]')) return showTip(message, tone)
  const previous = tips.value.find(tip => tip.message === message && tip.tone === tone)
  if (previous) dismissTip(previous.id)
  if (tips.value.length >= 3) dismissTip(tips.value[0]!.id)
  const tip = { id: ++nextId, message, tone }
  tips.value = [...tips.value, tip]
  timers.set(tip.id, tipTimer(tipDuration[tone], () => dismissTip(tip.id)))
}

if (import.meta.hot) import.meta.hot.dispose(clearTips)
