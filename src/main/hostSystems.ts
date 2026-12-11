import type { DocumentStore } from './workspaceDatabase'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { hostSystemKey, isHostSystemId, type HostSystemId } from '../shared/hostSystem'
import type { HostSystemSnapshot } from '../shared/hostSystems'

const LIMIT = 10000
const MAX_BYTES = 4 * 1024 * 1024

export function parseHostSystems(raw:Buffer):Record<string,HostSystemId>{
  if (raw.length > MAX_BYTES) throw new Error()
  const value: unknown = JSON.parse(raw.toString('utf8'))
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error()
  const data = value as { version?: unknown; systems?: unknown }
  if (data.version !== 1 || !data.systems || typeof data.systems !== 'object' || Array.isArray(data.systems)) throw new Error()
  const entries = Object.entries(data.systems)
  if (entries.length > LIMIT || entries.some(([key, system]) => !key || key.length > 1024 || /[\x00-\x1f\x7f]/.test(key) || !isHostSystemId(system))) throw new Error()
  return Object.fromEntries(entries) as Record<string, HostSystemId>
}

/** Endpoint metadata is independent of editable host records and never contains credentials. */
export class HostSystems {
  private queue: Promise<unknown> = Promise.resolve()
  private systems: Record<string, HostSystemId> | undefined
  private revision = 0

  constructor(private file: string, private changed: (value: HostSystemSnapshot) => void = () => {}, private database?:DocumentStore) {}

  private async load() {
    if (!this.database && this.systems) return this.systems
    try {
      const raw = this.database?Buffer.from(this.database.read('host-systems-v1.json')??'{"version":1,"systems":{}}'):await readFile(this.file)
      this.systems = parseHostSystems(raw)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('系统识别记录读取失败，已保留原文件')
      this.systems = {}
    }
    return this.systems
  }

  private snapshot(): HostSystemSnapshot { return { revision: this.revision, systems: { ...this.systems } } }

  list(): Promise<HostSystemSnapshot> {
    const task = this.queue.then(async () => { await this.load(); return this.snapshot() })
    this.queue = task.catch(() => {})
    return task
  }

  remember(host: { address: string; port: number }, system: HostSystemId): Promise<void> {
    const key = hostSystemKey(host)
    if (!isHostSystemId(system) || !key || key.length > 1024 || /[\x00-\x1f\x7f]/.test(key)) return Promise.reject(new Error('系统识别记录无效'))
    const task = this.queue.then(async () => {
      const systems = await this.load()
      if (systems[key] === system) return
      const next = { ...systems, [key]: system }
      // Bound metadata retained for removed hosts and temporary connections.
      const keys = Object.keys(next)
      for (const stale of keys.slice(0, Math.max(0, keys.length - LIMIT))) delete next[stale]
      if(this.database)this.database.write('host-systems-v1.json',JSON.stringify({version:1,systems:next}))
      else {
      await mkdir(dirname(this.file), { recursive: true })
      const temp = this.file + '.' + randomUUID() + '.tmp'
      try {
        await writeFile(temp, JSON.stringify({ version: 1, systems: next }), { mode: 0o600 })
        await rename(temp, this.file)
      } catch (error) {
        await unlink(temp).catch(() => {})
        throw error
      }
      }
      this.systems = next
      this.revision++
      this.changed(this.snapshot())
    })
    this.queue = task.catch(() => {})
    return task
  }

  async refresh() {
    const snapshot=await this.list()
    this.changed({...snapshot,revision:++this.revision})
  }

  async whenIdle() { await this.queue }
}
