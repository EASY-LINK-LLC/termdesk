import {afterEach,describe,expect,it,vi} from 'vitest'
import {SecureNative} from '../src/main/secureNative'

// Exercise the bridge with a simulated helper. No device or installed binary is used.
function fixture(){
  const native=new SecureNative('unused')
  const controller=new AbortController()
  const changes:boolean[]=[]
  let progress!:(line:string)=>void
  let finish!:()=>void
  Object.assign(native,{
    verify:()=>{},
    runHardware:(_request:object,_signal:AbortSignal,_timeout:number,receive:typeof progress)=>{
      progress=receive
      return new Promise<void>(resolve=>{finish=resolve})
    },
  })
  const result=native.manageCard({slot:'9A',operation:'selfsign',years:1,confirm:true},controller.signal,waiting=>changes.push(waiting))
  return {controller,changes,progress,finish,result}
}

describe('PIV card signing prompt',()=>{
  afterEach(()=>{vi.useRealTimers()})
  it('opens only for signing and closes before the certificate write',async()=>{
    const f=fixture()
    f.progress('pair-touch-ready')
    expect(f.changes).toEqual([])
    f.progress('piv-touch-always')
    expect(f.changes).toEqual([true])
    f.progress('piv-touch-done')
    expect(f.changes).toEqual([true,false])
    f.finish()
    await f.result
    expect(f.changes).toEqual([true,false])
  })
  it('skips cache hits, prompts on a cache miss and cleans up on helper exit',async()=>{
    vi.useFakeTimers()
    const f=fixture()
    f.progress('piv-touch-cached')
    f.progress('piv-touch-done')
    vi.advanceTimersByTime(500)
    expect(f.changes).toEqual([])
    f.progress('piv-touch-cached')
    vi.advanceTimersByTime(250)
    expect(f.changes).toEqual([true])
    f.finish()
    await f.result
    expect(f.changes).toEqual([true,false])
  })
  it('does not show a late prompt after cancellation',async()=>{
    vi.useFakeTimers()
    const f=fixture()
    f.progress('piv-touch-cached')
    f.controller.abort()
    vi.advanceTimersByTime(500)
    f.finish()
    await f.result
    expect(f.changes).toEqual([])
  })
})
