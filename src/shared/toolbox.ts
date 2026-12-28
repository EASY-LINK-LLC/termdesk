export const probes = ['ping', 'tcp', 'dns', 'trace', 'http', 'tls', 'port'] as const
export type Probe = (typeof probes)[number]
export type ToolFields = Record<string, string>
export type SocketUpdate = { type: 'open' | 'message' | 'close' | 'error'; text: string }
export interface ToolboxApi {
  probe(kind: Probe, fields: ToolFields): Promise<string>
  cancel(): Promise<void>
  connect(address: string): Promise<void>
  send(message: string): Promise<void>
  disconnect(): Promise<void>
  onSocket(callback: (update: SocketUpdate) => void): () => void
}
