import type { Transfer } from '../../shared/files'

interface Sample { at: number; done: number }
interface Meter { samples: Sample[]; done: number; movedAt: number }

const windowMs = 5000
const bytes = (value: number) => Number.isFinite(value) ? Math.max(0, value) : 0

/** A bounded, recent throughput window; restored jobs start measuring from now. */
export class TransferProgressMeter {
 private meters = new Map<string, Meter>()

 observe(task: Transfer, now = performance.now()) {
  if (task.state !== 'running') { this.meters.delete(task.id); return }
  const done = bytes(task.done), previous = this.meters.get(task.id)
  if (!previous || done < previous.done || done > previous.done && now - previous.movedAt >= windowMs) {
   this.meters.set(task.id, { samples: [{ at: now, done }], done, movedAt: now })
   return
  }
  if (done === previous.done) return
  previous.done = done; previous.movedAt = now
  const samples = previous.samples
  // Bound allocation even if a source reports progress more often than the UI needs.
  if (now - samples[samples.length - 1].at >= 100) samples.push({ at: now, done })
  while (samples.length > 2 && samples[1].at <= now - windowMs) samples.shift()
  if (samples.length > 64) samples.splice(0, samples.length - 64)
 }

 read(task: Transfer, now = performance.now()) {
  const done = bytes(task.done), total = bytes(task.total), meter = this.meters.get(task.id)
  const elapsed = meter ? now - meter.samples[0].at : 0
  const speed = task.state === 'running' && meter && elapsed >= 250 && now - meter.movedAt < windowMs
   ? Math.max(0, (done - meter.samples[0].done) * 1000 / elapsed) : 0
  return { done, total, speed, remaining: speed > 0 && total > done ? (total - done) / speed : null, percent: total > 0 ? Math.min(100, done / total * 100) : undefined }
 }

 clear() { this.meters.clear() }
}

export function transferSize(value: number) {
 let amount = bytes(value), unit = 0
 const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB']
 while (amount >= 1024 && unit < units.length - 1) { amount /= 1024; unit++ }
 return (unit ? amount.toFixed(1) : Math.floor(amount)) + ' ' + units[unit]
}

export function transferRemaining(seconds: number) {
 const remaining = Math.max(1, Math.ceil(seconds))
 if (remaining < 60) return `约 ${remaining} 秒`
 if (remaining < 3600) return `约 ${Math.ceil(remaining / 60)} 分钟`
 const hours = Math.floor(remaining / 3600), minutes = Math.ceil(remaining % 3600 / 60)
 return minutes === 60 ? `约 ${hours + 1} 小时` : `约 ${hours} 小时${minutes ? ` ${minutes} 分钟` : ''}`
}
