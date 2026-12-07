import type { Host } from '../../shared/model'
import type { SaveConnection } from './connectionSetup'

export async function prepareRdpHost(host: Host, save: boolean, persist?: SaveConnection): Promise<Host> {
  if (!save || !host.id.startsWith('quick-') || !persist) return host
  return persist({ ...host, tags: [...host.tags] })
}
