import {EventEmitter} from 'node:events'
import {describe,expect,it,vi} from 'vitest'
import type {Client} from 'ssh2'
import {TerminalReads} from '../src/main/team/terminalReads'

function fixture(data:unknown){
  const abort=new AbortController()
  const subsys=vi.fn((_name:string,ready:(error:null,stream:EventEmitter)=>void)=>{
    const channel=Object.assign(new EventEmitter(),{stderr:{resume(){}},close(){}})
    ready(null,channel)
    channel.emit('data',Buffer.from(JSON.stringify(data)))
    channel.emit('close')
  })
  const reads=new TerminalReads({subsys} as unknown as Client,abort.signal)
  return {reads,abort,subsys}
}

describe('team terminal reads',()=>{
  it('uses the history subsystem and filters timestamps and control characters',async()=>{
    const {reads,subsys}=fixture(['#123\npwd\nls\nls\n','\x1b[31m\n: 123:0;uptime\n'])
    const pending=reads.history()
    expect(reads.history()).toBe(pending)
    await expect(pending).resolves.toEqual(['ls','pwd','uptime'])
    expect(subsys).toHaveBeenCalledOnce()
    expect(subsys.mock.calls[0][0]).toBe('opsdesk-history-v1')
  })
  it('rejects malformed network counters before graph rendering',async()=>{
    const {reads,subsys}=fixture({cpu:{total:11,idle:2,cores:2},memory:{total:100,used:13},disks:[],
      network:{time:1,defaultName:'eth0',interfaces:[{name:'eth0',index:1,rx:'NaN',tx:'1'}]}})
    await expect(reads.performance()).rejects.toThrow(/机器性能/)
    expect(subsys.mock.calls[0][0]).toBe('opsdesk-performance-v1')
  })
  it('does not start queued reads after the owning session closes',async()=>{
    const {reads,abort,subsys}=fixture([])
    const pending=reads.history()
    abort.abort()
    await expect(pending).rejects.toThrow()
    expect(subsys).not.toHaveBeenCalled()
  })
})
