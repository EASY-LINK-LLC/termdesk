export const HOST_SYSTEM_IDS = ['ubuntu', 'debian', 'rocky', 'alma', 'centos', 'linux'] as const
export type HostSystemId = typeof HOST_SYSTEM_IDS[number]

export function isHostSystemId(value: unknown): value is HostSystemId {
  return typeof value === 'string' && (HOST_SYSTEM_IDS as readonly string[]).includes(value)
}

export function sshRoutePrefix(host:{id?:string}){
  return host.id?.match(/^(?:quick-)?(jump-[a-f0-9]{64}-)/)?.[1]??''
}

export function hostSystemKey(host: { id?:string; address: string; port: number }): string {
  const address = host.address.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  return sshRoutePrefix(host)+`[${address}]:${host.port}`
}

const releaseIds: Record<string, HostSystemId> = {
  ubuntu: 'ubuntu', debian: 'debian', rocky: 'rocky', rockylinux: 'rocky',
  alma: 'alma', almalinux: 'alma', centos: 'centos', linux: 'linux'
}

// Parse literal os-release assignment values only; never source or expand remote text.
function releaseValue(value: string): string | undefined {
  const text = value.trim(), quote = text[0]
  if (quote !== '"' && quote !== "'") return /^[a-z0-9._-]+$/i.test(text) ? text : undefined
  let result = ''
  for (let index = 1; index < text.length; index++) {
    const character = text[index]
    if (character === quote) return text.slice(index + 1).trim() ? undefined : result
    if (character === '\\' && quote === '"') {
      const next = text[++index]
      if (next === undefined) return undefined
      result += ['\\', '"', '`', '$'].includes(next) ? next : '\\' + next
    } else result += character
  }
  return undefined
}

export function parseHostSystem(osRelease: string, uname = ''): HostSystemId | undefined {
  const fields: { ID?: string; ID_LIKE?: string } = {}
  for (const line of osRelease.split(/\r?\n/)) {
    const match = /^\s*(ID|ID_LIKE)\s*=\s*(.*)$/.exec(line)
    if (!match) continue
    const value = releaseValue(match[2])
    if (value !== undefined) fields[match[1] as 'ID' | 'ID_LIKE'] = value.toLowerCase()
  }
  const direct = fields.ID && Object.hasOwn(releaseIds, fields.ID) ? releaseIds[fields.ID] : undefined
  if (direct) return direct
  for (const id of fields.ID_LIKE?.split(/\s+/) || []) if (Object.hasOwn(releaseIds, id)) return releaseIds[id]
  return uname.trim().toLowerCase() === 'linux' ? 'linux' : undefined
}
