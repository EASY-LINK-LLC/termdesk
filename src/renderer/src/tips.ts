import { shallowRef } from 'vue'

export type TipTone = 'success' | 'error' | 'info'
export interface OperationTip { id: number; message: string; tone: TipTone }
export const tips = shallowRef<OperationTip[]>([])
const defaultDurationMs: Record<TipTone, number> = { success: 2000, info: 3500, error: 7000 }
const timers = new Map<number, ReturnType<typeof setTimeout>>()
let nextId = 0

export function dismissTip(id: number) {
  clearTimeout(timers.get(id))
  timers.delete(id)
  tips.value = tips.value.filter(tip => tip.id !== id)
}

export function clearTips() {
  for (const timer of timers.values()) clearTimeout(timer)
  timers.clear()
  tips.value = []
}

export function notify(message: string, tone: TipTone = 'success', duration = defaultDurationMs[tone]) {
  if (!message) return
  const previous = tips.value.find(tip => tip.message === message && tip.tone === tone)
  if (previous) dismissTip(previous.id)
  if (tips.value.length >= 3) dismissTip(tips.value[0]!.id)
  const tip = { id: ++nextId, message, tone }
  tips.value = [...tips.value, tip]
  if (duration > 0) timers.set(tip.id, setTimeout(() => dismissTip(tip.id), duration))
}

if (import.meta.hot) import.meta.hot.dispose(clearTips)
