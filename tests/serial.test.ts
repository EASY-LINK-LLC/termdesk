import { describe, expect, it, vi } from 'vitest'
import { createEmptyWorkspace, isSshHost, parseWorkspace } from '../src/shared/model'
import { defaultSerialSettings, parseSerialSettings } from '../src/shared/serial'
import { SerialSessions } from '../src/main/serial'

const host = {id:'uart', name:'Console', protocol:'serial', address:'COM12', username:'', port:0,
  auth:'password', serial:defaultSerialSettings, tags:[], group:'', favorite:false, note:''}
const workspace = {...createEmptyWorkspace(), hosts:[host]}

describe('serial host configuration', () => {
  it('round trips communication settings without network credentials', () => {
    const saved = parseWorkspace({...workspace, hosts:[{...host, username:'old-user', port:22, domain:'LAB',
      serial:{...defaultSerialSettings, dataBits:7, stopBits:2, flowControl:'software', password:'discard'}}]})
    expect(saved.hosts[0]).toEqual({...host, serial:{...defaultSerialSettings,dataBits:7,stopBits:2,flowControl:'software'}})
    expect(parseWorkspace(JSON.parse(JSON.stringify(saved)))).toEqual(saved)
    expect(isSshHost(saved.hosts[0])).toBe(false)
  })
  it.each([{baudRate:0},{baudRate:2.5},{dataBits:9},{parity:'bad'},{stopBits:0},{flowControl:'bad'}])('rejects invalid settings %j', change => {
    expect(()=>parseSerialSettings({...defaultSerialSettings,...change})).toThrow()
  })
  it.each(['COM0','COM2/other','/etc/passwd','/dev/tty.foo/../disk0'])('rejects invalid device %s', address => {
    expect(()=>parseWorkspace({...workspace, hosts:[{...host,address}]})).toThrow()
  })
})

describe('serial device access', () => {
  const access = () => {}
  it('only opens devices present in the current enumeration', async () => {
    const open = vi.fn()
    const sessions = new SerialSessions(vi.fn(), async()=>({list:async()=>[{path:'COM1'}],open}))
    expect(await sessions.list()).toEqual(['COM1'])
    await expect(sessions.open('id','COM2',defaultSerialSettings,access)).rejects.toThrow('未找到')
    expect(open).not.toHaveBeenCalled()
    await expect(sessions.write('id','x')).rejects.toThrow('未连接')
  })
  it('honors cancellation and lock changes while enumeration is pending', async () => {
    const open = vi.fn()
    const sessions = new SerialSessions(vi.fn(),async()=>({list:async()=>[{path:'COM1'}],open}))
    const attempt=sessions.open('id','COM1',defaultSerialSettings,access)
    sessions.closeAll()
    await expect(attempt).rejects.toThrow('取消')
    await expect(sessions.open('id','COM1',defaultSerialSettings,()=>{throw new Error('locked')})).rejects.toThrow('locked')
    expect(open).not.toHaveBeenCalled()
  })
})
