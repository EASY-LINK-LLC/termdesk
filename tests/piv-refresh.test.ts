import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { macCardState, refreshLoginCard, userAgentPID } from '../src/main/pivRefresh'
import type { CardStatus, PivOperation } from '../src/shared/pivCard'

const hash = createHash('sha256').update('fresh').digest('hex')
const login:CardStatus = {slot:'9A',serial:1,key:'key',previous:hash}
const reader = 'Yubico YubiKey OTP+FIDO+CCID'
function report(leaf?:string, secondReader=false) {
  const items:Record<string,string>[] = [{_name:'com.apple.setoken'}]
  if (leaf) items.push({_name:'com.apple.pivtoken:test','#01':
    'Kind: private ECDSA\n-----BEGIN CERTIFICATE-----\n'+Buffer.from(leaf).toString('base64')+'\n-----END CERTIFICATE-----\n'})
  return JSON.stringify({SPSmartCardsDataType:[
    {_name:'READERS','#01':reader,...(secondReader?{'#02':'Other reader'}:{})},
    {_name:'AVAIL_SMARTCARDS_KEYCHAIN',_items:items},
  ]})
}

describe('macOS smart card detection',()=>{
  it('compares the complete certificate and rejects ambiguous reports',()=>{
    expect(macCardState(report('fresh'),hash)).toBe('ready')
    expect(macCardState(report('old'),hash)).toBe('stale')
    expect(macCardState(report(),hash)).toBe('stale')
    expect(macCardState(report('old',true),hash)).toBe('unknown')
    expect(macCardState(report().replace(reader,'Unknown'),hash)).toBe('unknown')
    expect(macCardState('{}',hash)).toBe('unknown')
  })
  it('requires the expected launch agent and PID',()=>{
    const sample='"Label" = "com.apple.ctkd";\n"Program" = "/System/Library/Frameworks/CryptoTokenKit.framework/ctkd";\n "PID" = 123;'
    expect(userAgentPID(sample)).toBe(123)
    for (const invalid of [sample.replace('123','0'),sample.replace('123','-1'),sample.replace('Library','tmp'),sample.replace('apple','unknown')])
      expect(userAgentPID(invalid)).toBeUndefined()
  })
})

function fixture() {
  const controller = new AbortController()
  const host = {platform:'darwin' as NodeJS.Platform,
    check:vi.fn(async (_hash:string,_signal:AbortSignal):Promise<ReturnType<typeof macCardState>>=>'ready'),reload:vi.fn(async()=>true)}
  const inspect = vi.fn(async()=>login)
  const run = (op:PivOperation='selfsign',result=login)=>refreshLoginCard(op,result,controller.signal,inspect,host)
  return {controller,host,inspect,run}
}

describe('after a verified card write',()=>{
  it('does nothing for a read, CSR, secrets, no-op repair, key-only writes or Windows',async()=>{
    const {host,run,inspect}=fixture()
    for (const op of ['inspect','csr','pin','puk','management','repair'] as const) await run(op)
    await run('generate',{...login,previous:''})
    await run('selfsign',{...login,slot:'9C'})
    host.platform='win32'
    await run('import')
    expect(host.check).not.toHaveBeenCalled()
    expect(host.reload).not.toHaveBeenCalled()
    expect(inspect).not.toHaveBeenCalled()
  })
  it('skips reloading if the OS already picked up the exact new certificate',async()=>{
    const {host,run}=fixture()
    for (const op of ['generate','selfsign','import'] as const) expect(await run(op)).toBe('ready')
    expect(host.check).toHaveBeenCalledWith(hash,expect.any(AbortSignal))
    expect(host.reload).not.toHaveBeenCalled()
  })
  it('checks 9A after repairing shared objects from another slot, and stops on a swap',async()=>{
    const {host,inspect,run}=fixture()
    const repair={...login,slot:'84',addedObjects:'CHUID',previous:''}
    expect(await run('repair',repair)).toBe('ready')
    expect(await run('repair',{...repair,serial:2})).toBe('reinsert')
    expect(inspect).toHaveBeenCalledTimes(2)
    expect(host.check).toHaveBeenCalledTimes(1)
  })
  it('rechecks a stale list, reloads only once, then verifies the new certificate',async()=>{
    const {host,run}=fixture()
    host.check.mockResolvedValueOnce('stale').mockResolvedValueOnce('stale')
    expect(await run('import')).toBe('ready')
    expect(host.reload).toHaveBeenCalledTimes(1)
    expect(host.check).toHaveBeenCalledTimes(3)
  })
  it('preserves the write and requests reinsertion when the service stays stale',async()=>{
    const {host,run}=fixture()
    host.check.mockResolvedValue('stale')
    expect(await run('generate')).toBe('reinsert')
    expect(host.reload).toHaveBeenCalledTimes(1)
  })
  it('stops before signaling if the card changed during enumeration',async()=>{
    const {host,run,inspect}=fixture()
    host.check.mockResolvedValue('stale')
    inspect.mockResolvedValue({...login,serial:2})
    expect(await run()).toBe('reinsert')
    expect(host.reload).not.toHaveBeenCalled()
  })
  it('never signals on cancellation, unknown state or discovery failure',async()=>{
    const {controller,host,run}=fixture()
    host.check.mockResolvedValueOnce('unknown').mockRejectedValueOnce(new Error('timeout'))
    expect(await run()).toBe('reinsert')
    expect(await run()).toBe('reinsert')
    controller.abort()
    expect(await run()).toBe('reinsert')
    expect(host.reload).not.toHaveBeenCalled()
  })
})
