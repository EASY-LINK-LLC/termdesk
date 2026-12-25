export type PivOperation = 'inspect' | 'repair' | 'pin' | 'puk' | 'management' | 'generate' | 'selfsign' | 'csr' | 'import'
export const certificateYears = [1,3,5,10]
export const pinLabels = {never:'免 PIN',once:'每次会话验证一次',always:'每次验证 PIN'}
export const touchLabels = {never:'无需触摸',cached:'触摸缓存 15 秒',always:'每次触摸'}
export type PinPolicy = keyof typeof pinLabels
export type TouchPolicy = keyof typeof touchLabels

export function defaultPinPolicy(slot:string):PinPolicy {
  return slot==='9A'?'once':slot==='9C'?'always':'never'
}

export function policyWarning(slot:string,pin:PinPolicy,touch:TouchPolicy) {
  const warnings:string[]=[]
  if(slot==='84'&&(pin!=='never'||touch!=='always'))warnings.push('此组合无法用于 TermDesk 工作区解锁。')
  if(slot==='9C'&&pin!=='always'&&touch!=='always')warnings.push('OpsDesk 团队签署要求 9C 每次验证 PIN 或每次触摸。')
  if(pin==='never'&&touch==='never')warnings.push('持有钥匙即可使用私钥，无需 PIN 或触摸。')
  return warnings.join('')
}
export interface CardStatus {
  macLogin?: 'ready' | 'reinsert'
  missingObjects?: string
  addedObjects?: string
  objectReadError?: boolean
  selfSigned?: boolean
  slot: string
  serial: number
  pinPolicy?: PinPolicy
  touchPolicy?: TouchPolicy
  slotError?: string
  details?: {
    algorithm: string
    origin: string
    pinPolicy: string
    touchPolicy: string
    publicHash: string
    certStatus: string
    subject?: string
    issuer?: string
    serialHex?: string
    validFrom?: string
    validUntil?: string
  }
  key: string
  previous: string
  expiry?: string
  csr?: string
  attestation?: string
}
export interface CardRequest {
  years?: number
  slot: string
  operation: PivOperation
  pinPolicy?: PinPolicy
  touchPolicy?: TouchPolicy
  serial?: number
  key?: string
  previous?: string
  pin?: string
  management?: string
  protectManagement?: boolean
  newValue?: string
  ca?: string
  certificate?: string
}
export type PivCard = (request: CardRequest) => Promise<CardStatus>
