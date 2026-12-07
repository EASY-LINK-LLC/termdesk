import {it,expect} from 'vitest'
import {rdpConnectionHost} from '../src/renderer/src/connectionSetup'
import {parseWorkspace} from '../src/shared/model'
const host={id:'quick-fixture',name:'fixture',address:'127.0.0.1',port:2222,username:'root',auth:'key' as const,group:'',tags:['fixture'],note:'',favorite:false}
it('creates a validated RDP connection snapshot without changing the SSH host',()=>{
 const next=rdpConnectionHost(host,3399,' LAB ')
 expect(next).toMatchObject({protocol:'rdp',port:3399,username:'administrator',auth:'password',domain:'LAB'})
 expect(host).toMatchObject({port:2222,auth:'key',username:'root'})
 expect(next.tags).not.toBe(host.tags)
 expect(parseWorkspace({version:1,hosts:[next],groups:[],theme:'dark',demo:false}).hosts[0]).toEqual(next)
})
it('preserves explicit accounts and rejects invalid RDP endpoints',()=>{
 expect(rdpConnectionHost({...host,username:'operator'},3389).username).toBe('operator')
 for(const port of [0,65536,1.5,NaN])expect(()=>rdpConnectionHost(host,port)).toThrow()
 expect(()=>rdpConnectionHost(host,3389,'LAB\nOTHER')).toThrow()
})
