import { expect, it } from 'vitest'
import { takeVaultPrivateKey } from '../src/main/vaultInput'

const token='12345678-1234-1234-1234-123456789abc'
it('accepts pasted contents without trimming or normalizing them',()=>{
 const content='  -----BEGIN OPENSSH PRIVATE KEY-----\r\nsynthetic-content\r\n'
 const key=takeVaultPrivateKey({privateKey:content},new Map(),true)!
 try{expect(key.toString('utf8')).toBe(content)}finally{key.fill(0)}
})
it('consumes the selected window file token once and leaves unrelated tokens intact',()=>{
 const key=Buffer.from('synthetic-file-content'),other=Buffer.from('other-content'),keyFiles=new Map([[token,key],['other',other]])
 try{
  expect(takeVaultPrivateKey({keyToken:token},keyFiles,true)).toBe(key)
  expect(keyFiles.has(token)).toBe(false);expect(keyFiles.get('other')).toBe(other)
  expect(()=>takeVaultPrivateKey({keyToken:token},keyFiles,true)).toThrow('重新选择')
 }finally{key.fill(0);other.fill(0)}
})
it('rejects conflicting input before consuming a file token',()=>{
 const key=Buffer.from('synthetic-file-content'),keyFiles=new Map([[token,key]])
 try{
  expect(()=>takeVaultPrivateKey({keyToken:token,privateKey:'pasted-content'},keyFiles,true)).toThrow('不能同时')
  expect(keyFiles.get(token)).toBe(key)
 }finally{key.fill(0)}
})
it('keeps omitted edit input undefined while requiring a source for new private keys',()=>{
 expect(takeVaultPrivateKey({},new Map())).toBeUndefined()
 expect(takeVaultPrivateKey({keyToken:''},new Map())).toBeUndefined()
 expect(()=>takeVaultPrivateKey({},new Map(),true)).toThrow('填写私钥内容')
})
it('passes explicitly empty contents to the existing Vault validator rather than keeping an old key',()=>{
 const key=takeVaultPrivateKey({privateKey:''},new Map())!
 expect(key).toBeInstanceOf(Buffer);expect(key.length).toBe(0)
})
it.each([null,7,{},[]])('rejects non-string contents %j',value=>{
 expect(()=>takeVaultPrivateKey({privateKey:value},new Map(),true)).toThrow('内容无效')
})
it('limits pasted keys to 1MiB of UTF-8 bytes, including multibyte contents',()=>{
 const key=takeVaultPrivateKey({privateKey:'a'.repeat(1048576)},new Map(),true)!
 try{expect(key.length).toBe(1048576)}finally{key.fill(0)}
 expect(()=>takeVaultPrivateKey({privateKey:'a'.repeat(1048577)},new Map(),true)).toThrow('1MB')
 expect(()=>takeVaultPrivateKey({privateKey:'钥'.repeat(349526)},new Map(),true)).toThrow('1MB')
})
it.each([null,7,{},'invalid-token'])('rejects malformed file references %j',value=>{
 expect(()=>takeVaultPrivateKey({keyToken:value},new Map(),true)).toThrow('引用无效')
})
