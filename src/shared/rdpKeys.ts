export const rdpKeysDocument = 'rdp-keys-v1.json'
export interface RdpKeyProfile {
  port: number
  ids: string[]
  previousPort?: number
  closeAfterLogin?: boolean
  fingerprint?: string
  lastLoginKey?: string
}
export interface RdpKeyLogin { id: string; port?:number; pin?: string }
export interface RdpKeyAccess {
  profile(host: import('./model').Host): Promise<RdpKeyProfile | null>
  setup(session: string, port: number, ids: string[], delivery:'send'|'save'|'apply', closePassword:boolean): Promise<boolean>
  status(session: string): Promise<{ keyed: boolean; closed: boolean; port:number; notice?:string; error?:string }>
}
export const validGatewayFingerprint = (value: unknown): value is string =>
  typeof value === 'string' && /^SHA256:[A-Za-z0-9+/]{43}$/.test(value)
export function validKeyProfile(value: RdpKeyProfile): boolean {
  return !!value && Number.isInteger(value.port) && value.port > 0 && value.port <= 65535 &&
    Array.isArray(value.ids) && value.ids.length > 0 && value.ids.length <= 64 &&
    value.ids.every(id => typeof id === 'string' && /^(?:[a-f0-9-]{36}|fido:[a-f0-9]{64})$/.test(id)) &&
    new Set(value.ids).size === value.ids.length &&
    (value.lastLoginKey === undefined || value.ids.includes(value.lastLoginKey)) &&
    (value.previousPort === undefined || Number.isInteger(value.previousPort) && value.previousPort > 0 && value.previousPort <= 65535 && value.previousPort !== value.port) &&
    (value.closeAfterLogin === undefined || typeof value.closeAfterLogin === 'boolean') &&
    (value.fingerprint === undefined || validGatewayFingerprint(value.fingerprint))
}
export function parseRdpKeyProfiles(text: string): Record<string,RdpKeyProfile> {
  const profiles = JSON.parse(text)
  if (!profiles || typeof profiles !== 'object' || Array.isArray(profiles) ||
      !Object.entries(profiles).every(([name,p]) => /^[a-f0-9]{64}$/.test(name) && validKeyProfile(p as RdpKeyProfile))) {
    throw new Error('RDP 网关配置无效')
  }
  return profiles
}

export function suggestGatewayPort(current: number) {
  const first = 20000, last = 49151
  const skip = current >= first && current <= last
  const value = first + crypto.getRandomValues(new Uint32Array(1))[0] % (last - first + (skip ? 0 : 1))
  return skip && value >= current ? value + 1 : value
}
