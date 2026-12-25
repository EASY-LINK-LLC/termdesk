import {expect,it,vi} from 'vitest'
import {newTeamSession} from '../src/main/team/login'

const hooks=vi.hoisted(()=>({
 headers:vi.fn(),
 before:vi.fn()
}))
vi.mock('electron',()=>({session:{fromPartition:()=>({
  setPermissionRequestHandler:vi.fn(),setPermissionCheckHandler:vi.fn(),on:vi.fn(),
  webRequest:{onHeadersReceived:hooks.headers,onBeforeRequest:hooks.before},
})}}))
it('allows only one same-host certificate POST after a login challenge from the team endpoint',()=>{
 const origin='https://192.0.2.1:32800/'+'a'.repeat(32)
 newTeamSession(origin)
 const [headers]=hooks.headers.mock.calls[0], [before]=hooks.before.mock.calls[0]
 const activate=(port:string)=>headers({method:'POST',url:origin+'/api/v1/auth/piv/options',statusCode:200,responseHeaders:{'X-OpsDesk-Piv-Port':[port]}},vi.fn())
 const endpoint='https://192.0.2.1:31000/piv'
 const allowed=(url:string,method='POST')=>{
   const cb=vi.fn()
   before({url,method,resourceType:'xhr'},cb)
   return !cb.mock.calls[0][0].cancel
 }
 expect(allowed(origin+'/api/v1/auth/policy','GET')).toBe(true)
 expect(allowed(endpoint)).toBe(false)
 activate('invalid')
 expect(allowed(endpoint)).toBe(false)
 activate('31000')
 expect(allowed(endpoint,'GET')).toBe(false)
 expect(allowed(endpoint+'?extra')).toBe(false)
 expect(allowed(endpoint.replace('192.0.2.1','192.0.2.2'))).toBe(false)
 expect(allowed(endpoint)).toBe(true)
 expect(allowed(endpoint)).toBe(false)
 vi.useFakeTimers()
 try{
  activate('31000')
  vi.advanceTimersByTime(91000)
  expect(allowed(endpoint)).toBe(false)
 }finally{vi.useRealTimers()}
})
