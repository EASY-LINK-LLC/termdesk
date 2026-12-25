import {afterEach, expect, it, vi} from 'vitest'
import {readFirewallStatus} from '../src/renderer/src/components/operations/client'

afterEach(()=>vi.unstubAllGlobals())

it('shares only an in-flight read on the same session and rechecks root on return', async ()=>{
  let finish
  const operation=vi.fn().mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve}))
    .mockResolvedValue({active:null,permissionDenied:true})
  vi.stubGlobal('window',{termdesk:{ssh:{operation}}})
  const first=readFirewallStatus('session-a')
  expect(readFirewallStatus('session-a')).toBe(first)
  expect(await readFirewallStatus('session-b')).toMatchObject({active:null})
  finish({active:true})
  expect(await first).toMatchObject({active:true})
  expect(await readFirewallStatus('session-a')).toMatchObject({active:null})
  expect(operation.mock.calls).toEqual(['session-a','session-b','session-a'].map(id=>[id,'firewall',undefined]))
})

it('retries after a busy terminal becomes available', async ()=>{
  const operation=vi.fn().mockRejectedValueOnce(new Error('终端正忙')).mockResolvedValueOnce({active:false})
  vi.stubGlobal('window',{termdesk:{ssh:{operation}}})
  await expect(readFirewallStatus('session-a')).rejects.toThrow('终端正忙')
  await expect(readFirewallStatus('session-a')).resolves.toMatchObject({active:false})
})

it('waits out a stale firewall read and fetches the new shell privileges', async ()=>{
  let finish
  const operation=vi.fn().mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve}))
    .mockResolvedValue({active:true})
  vi.stubGlobal('window',{termdesk:{ssh:{operation}}})
  const before=readFirewallStatus('session-a',false)
  const after=readFirewallStatus('session-a',true)
  expect(readFirewallStatus('session-a',true)).toBe(after)
  expect(operation).toHaveBeenCalledTimes(1)
  finish({active:null,permissionDenied:true})
  await expect(before).resolves.toMatchObject({permissionDenied:true})
  await expect(after).resolves.toMatchObject({active:true})
  expect(operation).toHaveBeenCalledTimes(2)
})
