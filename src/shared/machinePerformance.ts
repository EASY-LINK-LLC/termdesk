import { NetworkRates } from './networkRates'
import type { OpsResponse } from './operations'
import { usage } from './capacity'

export type Snapshot = OpsResponse['performance']
export const historySeconds = 60

export function cpuUsage(before: Snapshot['cpu'], after: Snapshot['cpu']) {
  const total = after.total - before.total
  const idle = after.idle - before.idle
  if (total <= 0 || idle < 0 || idle > total || before.cores !== after.cores) return
  return 100 * (total - idle) / total
}

// Retain the sample immediately before the window for the first delta.
export function appendSample(samples: Snapshot[], next: Snapshot) {
  const time = next.network.time
  if (time <= (samples.at(-1)?.network.time ?? -1)) return [next]
  const start = samples.findIndex(s => time - s.network.time <= historySeconds)
  return [...samples.slice(start < 0 ? -1 : Math.max(0, start - 1)), next]
}

export function measurements(samples: Snapshot[], name: string) {
  let rates = new NetworkRates()
  return samples.map(({cpu, memory, network}, i) => {
    const present = network.interfaces.some(nic => nic.name === name)
    if (!present) rates = new NetworkRates()
    const rows = present ? rates.update(network, name).rows : []
    return {
      time: network.time,
      cpu: i ? cpuUsage(samples[i - 1].cpu, cpu) : undefined,
      memory: usage(memory),
      // NetworkRates reports bits/s. The performance panel uses bytes/s.
      received: rows.length ? rows[1].live / 8 : undefined,
      sent: rows.length ? rows[0].live / 8 : undefined,
    }
  }).filter(point => samples[samples.length - 1].network.time - point.time <= historySeconds)
}
