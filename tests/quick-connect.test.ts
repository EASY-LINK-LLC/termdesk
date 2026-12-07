import { describe, expect, it } from 'vitest'
import { parseQuickConnect } from '../src/shared/quickConnect'

describe('quick connect destinations',()=>{
 it.each([
  ['198.51.100.7',{address:'198.51.100.7',port:22,explicitPort:false}],
  ['example.com',{address:'example.com',port:22,explicitPort:false}],
  ['  LocalHost  ',{address:'LocalHost',port:22,explicitPort:false}],
  ['api-server',{address:'api-server',port:22,explicitPort:false}],
  ['example.com.',{address:'example.com.',port:22,explicitPort:false}],
  ['deploy@Example.COM:2222',{address:'Example.COM',port:2222,username:'deploy',explicitPort:true}],
  ['DOMAIN\\user@host',{address:'host',port:22,username:'DOMAIN\\user',explicitPort:false}],
  ['2001:db8::A',{address:'2001:db8::A',port:22,explicitPort:false}],
  ['[2001:db8::A]:2222',{address:'2001:db8::A',port:2222,explicitPort:true}],
  ['root@[::1]',{address:'::1',port:22,username:'root',explicitPort:false}],
  ['root@[::ffff:192.0.2.1]:22',{address:'::ffff:192.0.2.1',port:22,username:'root',explicitPort:true}],
  ['fe80::1%en0',{address:'fe80::1%en0',port:22,explicitPort:false}],
  ['ssh root@example.com',{address:'example.com',port:22,username:'root',explicitPort:false}],
  ['ssh -p 2222 root@example.com',{address:'example.com',port:2222,username:'root',explicitPort:true}],
  ['ssh root@example.com -p 2222',{address:'example.com',port:2222,username:'root',explicitPort:true}],
  ['ssh -p 65535 [2001:db8::1]',{address:'2001:db8::1',port:65535,explicitPort:true}],
 ] as const)('parses %s without changing destination text',(value,expected)=>{expect(parseQuickConnect(value)).toEqual(expected)})

 it.each([
  '','   ','ssh','生产环境','api servers','root@','@host','root@@host','root:password@host','ssh://host',
  '999.1.1.1','192.168.001.2','1.2.3','256.0.0.1','host:0','host:65536','host:-1','host:22.5','host:',
  'host:222222','[host]:22','[::1]:','[::1]:no','[::1]:0','[::1]:22:80','[::1','::1]',
  '2001:db8:::1','2001:db8::ffff::1','2001:db8:1','gggg::1','::ffff:999.1.1.1','fe80::1%',
  '-host','host-','.host','host..com','name_with_underscore.com','ssh -o ProxyCommand=x host','ssh -i key host',
  'ssh -p','ssh -p 0 host','ssh -p 22 -p 2222 host','ssh host:22 -p 2222','ssh host second',
  'host;whoami','host|whoami','host&&whoami','$HOST','`hostname`','"host"',"'host'",'host\n','host\t',
  `${'a'.repeat(64)}.com`,`${'a'.repeat(257)}@host`,`${'a'.repeat(257)}.com`,
 ])('rejects search text or unsupported destination %s',value=>{expect(parseQuickConnect(value)).toBeNull()})

 it('only assigns a port to bracketed IPv6 or an explicit ssh option',()=>{
  expect(parseQuickConnect('2001:db8::2222')).toEqual({address:'2001:db8::2222',port:22,explicitPort:false})
  expect(parseQuickConnect('ssh -p 2222 2001:db8::1')).toEqual({address:'2001:db8::1',port:2222,explicitPort:true})
 })
})

it('keeps an explicit ssh command from reusing an RDP host at the same endpoint',async()=>{
 const {searchConnection}=await import('../src/renderer/src/quickConnect')
 const host={id:'rdp',name:'fixture',address:'127.0.0.1',port:3389,username:'fixture',protocol:'rdp' as const,auth:'password' as const,group:'',tags:[],favorite:false,note:''}
 expect(searchConnection('127.0.0.1',[host],[host])).toEqual({kind:'saved',host})
 expect(searchConnection('ssh fixture@127.0.0.1 -p 3389',[host],[host]).kind).toBe('temporary')
})
