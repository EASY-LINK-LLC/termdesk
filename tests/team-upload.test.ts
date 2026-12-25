import {describe,it,expect,vi} from 'vitest'
import {setImmediate} from 'node:timers/promises'
import {uploadToDrive} from '../src/shared/teamUpload'

function transfer(){
  const sent:number[][]=[]
  const end=vi.fn(),progress=vi.fn(),complete=vi.fn(),fail=vi.fn()
  let active=true
  const writer:Parameters<typeof uploadToDrive>[0]={
    blobLength:3,onack:null,sendEnd:end,sendData:data=>{sent.push([...new Uint8Array(data as ArrayBuffer)])}
  }
  uploadToDrive(writer,new Blob([Uint8Array.of(1,2,3,4,5)]),{active:()=>active,progress,complete,fail})
  return {end,sent,progress,complete,fail,cancel:()=>{active=false},
    ack:(error=false)=>writer.onack?.({isError:()=>error} as Parameters<NonNullable<typeof writer.onack>>[0])}
}

describe('team RDP drive upload',()=>{
  it('waits for file creation, then sends exactly one bounded chunk per successful ACK',async()=>{
    const t=transfer()
    await setImmediate()
    expect(t.sent).toEqual([])
    t.ack()
    await setImmediate()
    expect(t.sent).toEqual([[1,2,3]])
    t.ack()
    await setImmediate()
    expect(t.sent).toEqual([[1,2,3],[4,5]])
    expect(t.end).not.toHaveBeenCalled()
    t.ack()
    t.ack()
    expect(t.end).toHaveBeenCalledTimes(1)
    expect(t.complete).toHaveBeenCalledTimes(1)
    expect(t.progress.mock.calls).toEqual([[0],[3],[5]])
    expect(t.fail).not.toHaveBeenCalled()
  })
  it('fails closed on a duplicate ACK during a read or a denied creation',async()=>{
    for(const denied of [false,true]){
      const t=transfer()
      t.ack(denied)
      t.ack()
      await setImmediate()
      expect(t.sent).toEqual([])
      expect(t.fail).toHaveBeenCalledTimes(1)
      expect(t.end).not.toHaveBeenCalled()
    }
  })
  it('ignores pending reads and late ACKs once a session closes',async()=>{
    const t=transfer()
    t.ack()
    t.cancel()
    await setImmediate()
    t.ack()
    expect(t.sent).toEqual([])
    expect(t.end).not.toHaveBeenCalled()
    expect(t.complete).not.toHaveBeenCalled()
    expect(t.fail).not.toHaveBeenCalled()
  })
})
