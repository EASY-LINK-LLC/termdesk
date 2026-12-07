import { isSshHost, type Host } from '../shared/model'

export const rootPasswordDocument = 'host-root-passwords-v1.json'
export interface HostRootPassword { hostId: string; address: string; port: number; password: string }

export function sameServer(record: Pick<Host, 'address' | 'port'>, host: Host) {
  return isSshHost(host) && record.address.toLowerCase() === host.address.toLowerCase() && record.port === host.port
}

export function parseRootPasswords(content: string | undefined): HostRootPassword[] {
  if (content === undefined) return []
  const records = JSON.parse(content)
  const ids = new Set<string>()
  if (!Array.isArray(records) || records.length > 5000 || !records.every(record => {
    if (!record || typeof record.hostId !== 'string' || !record.hostId || ids.has(record.hostId) ||
        typeof record.address !== 'string' || !record.address || !Number.isInteger(record.port) || record.port < 1 || record.port > 65535 ||
        typeof record.password !== 'string' || !record.password || record.password.length > 8192) return false
    ids.add(record.hostId)
    return true
  })) throw new Error('主机 root 密码记录无效')
  return records
}
