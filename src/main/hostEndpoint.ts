import { createHash } from 'node:crypto'
import type { Host } from '../shared/model'

export function credentialEndpoint(host: Host) {
  const identity = host.protocol === 'rdp'
    ? ['rdp', host.address.toLowerCase(), host.port, host.username, host.auth, host.domain || '']
    : [host.address.toLowerCase(), host.port, host.username, host.auth]
  return createHash('sha256').update(JSON.stringify(identity)).digest('hex')
}
