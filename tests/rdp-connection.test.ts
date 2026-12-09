import { describe, expect, it, vi } from 'vitest'
import { temporaryHost } from '../src/renderer/src/quickConnect'
import { suggestRdpPort, prepareRdpHost } from '../src/renderer/src/rdpConnection'

it('suggests a different editable RDP listener port',()=>{
  for(const current of [3389,20000,22289,49151,65535]){
    const next=suggestRdpPort(current)
    expect(next).not.toBe(current)
    expect(next).toBeGreaterThanOrEqual(20000)
    expect(next).toBeLessThanOrEqual(49151)
  }
})

const host = { ...temporaryHost({ address: 'windows.test', port: 3389, username: 'Administrator', explicitPort: true }, 'quick-test'), protocol: 'rdp' as const, domain: 'OFFICE' }
describe('RDP quick connection persistence', () => {
  it('persists the RDP endpoint and uses its stable host ID for authentication', async () => {
    const persist = vi.fn(async value => ({ ...value, id: 'saved-host' }))
    expect(await prepareRdpHost(host, true, persist)).toEqual({ ...host, id: 'saved-host' })
    expect(persist).toHaveBeenCalledWith(host)
  })
  it('keeps connection-only and independent windows temporary', async () => {
    const persist = vi.fn()
    expect(await prepareRdpHost(host, false, persist)).toBe(host)
    expect(await prepareRdpHost(host, true)).toBe(host)
    expect(persist).not.toHaveBeenCalled()
  })
  it('does not rewrite a saved host', async () => {
    const persist = vi.fn()
    await prepareRdpHost({ ...host, id: 'saved-host' }, true, persist)
    expect(persist).not.toHaveBeenCalled()
  })
  it('propagates persistence failure before connecting or saving a password', async () => {
    await expect(prepareRdpHost(host, true, async () => { throw new Error('保存失败') })).rejects.toThrow('保存失败')
  })
})
