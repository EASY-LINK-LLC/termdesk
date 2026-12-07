import { expect, it } from 'vitest'
import type { Transfer } from '../src/shared/files'
import { TransferProgressMeter, transferRemaining, transferSize } from '../src/renderer/src/transferProgress'

const job = (done = 0, state: Transfer['state'] = 'running'): Transfer => ({ id: 'large', session: 'memory', direction: 'upload', name: 'large.bin', total: 8 * 1024 ** 3, done, state, message: '正在传输' })

it('measures recent throughput and ETA beyond 4 GiB without truncating counters', () => {
 const meter = new TransferProgressMeter(), start = 5 * 1024 ** 3
 meter.observe(job(start), 0);meter.observe(job(start + 1024 ** 2), 1000)
 const progress = meter.read(job(start + 1024 ** 2), 1000)
 expect(progress.done).toBe(start + 1024 ** 2)
 expect(progress.total).toBe(8 * 1024 ** 3)
 expect(progress.speed).toBe(1024 ** 2)
 expect(progress.remaining).toBe(3071)
 expect(progress.percent).toBeCloseTo(62.5122, 4)
 expect(transferSize(progress.done)).toBe('5.0 GB')
 expect(transferRemaining(progress.remaining!)).toBe('约 52 分钟')
})

it('does not invent speed for queued, newly restored, stalled or finished jobs', () => {
 const meter = new TransferProgressMeter()
 meter.observe(job(1024), 10000)
 expect(meter.read(job(1024), 10000).speed).toBe(0)
 meter.observe(job(2048), 11000)
 expect(meter.read(job(2048), 11000).speed).toBe(1024)
 expect(meter.read(job(2048), 16000).speed).toBe(0)
 expect(meter.read(job(2048), 16000).remaining).toBeNull()
 meter.observe(job(3072), 17000)
 expect(meter.read(job(3072), 17000).speed).toBe(0)
 meter.observe(job(4096), 18000)
 expect(meter.read(job(4096), 18000).speed).toBe(1024)
 meter.observe(job(4096, 'completed'), 19000)
 expect(meter.read(job(4096), 19000).speed).toBe(0)
 meter.observe(job(0, 'queued'), 20000)
 expect(meter.read(job(0, 'queued'), 21000).speed).toBe(0)
 meter.observe(job(0), 22000);meter.observe(job(1024), 23000)
 expect(meter.read(job(1024), 23000).speed).toBe(1024)
})

it('uses a bounded recent window, resets on regression and tolerates unknown totals', () => {
 const meter = new TransferProgressMeter()
 for (let tick = 0; tick <= 10000; tick += 10) meter.observe(job(tick < 5000 ? tick : 5000 + (tick - 5000) * 2), tick)
 expect(meter.read(job(15000), 10000).speed).toBeCloseTo(2000)
 meter.observe(job(100), 11000)
 expect(meter.read(job(100), 11000).speed).toBe(0)
 const unknown = { ...job(0), total: 0 }
 expect(meter.read(unknown, 11000).percent).toBeUndefined()
 expect(meter.read({ ...job(20), total: 10 }, 11000).percent).toBe(100)
 expect(transferSize(1024 ** 4)).toBe('1.0 TB')
 expect(transferRemaining(3599)).toBe('约 60 分钟')
 expect(transferRemaining(7199)).toBe('约 2 小时')
 meter.clear();expect(meter.read(job(100), 12000).speed).toBe(0)
})
