import type { Host } from '../../shared/model'
import type { SaveConnection } from './connectionSetup'

export function suggestRdpPort(current:number) {
  const first=20000, last=49151
  const skip=current>=first && current<=last
  const port=first+crypto.getRandomValues(new Uint32Array(1))[0]%(last-first+(skip?0:1))
  return skip && port>=current ? port+1 : port
}

export async function prepareRdpHost(host: Host, save: boolean, persist?: SaveConnection): Promise<Host> {
  if (!save || !host.id.startsWith('quick-') || !persist) return host
  return persist({ ...host, tags: [...host.tags] })
}
