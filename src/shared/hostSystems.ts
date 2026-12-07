import type { HostSystemId } from './hostSystem'

export interface HostSystemSnapshot {
  revision: number
  systems: Record<string, HostSystemId>
}

export interface HostSystemsApi {
  list(): Promise<HostSystemSnapshot>
  onChange(callback: (value: HostSystemSnapshot) => void): () => void
}
