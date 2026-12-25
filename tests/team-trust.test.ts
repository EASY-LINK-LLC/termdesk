import {describe,expect,it} from 'vitest'
import {mkdtempSync,readdirSync,rmSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {certificateStore,discovery,fingerprint,trustStore} from '../src/main/team/trust'

const protocol='Noise_NK_25519_ChaChaPoly_SHA256'
const instance='a'.repeat(32)
const public_key=Buffer.alloc(32,1).toString('base64')
const info={instance,public_key,enabled:true,protocol,fingerprint:fingerprint(public_key)}
const storage={isEncryptionAvailable:()=>true,encryptString:(v:string)=>Buffer.from(v),decryptString:(v:Buffer)=>v.toString()}

describe('team server identity',()=>{
  it('scopes a certificate to one HTTPS origin and fails closed on damaged records',()=>{
    const dir=mkdtempSync(join(tmpdir(),'team-https-'))
    try{
      const site='https://localhost:9445'
      const sha256=Array(32).fill('AF').join(':')
      const load=(origin=site)=>certificateStore(dir,storage,origin)
      load().save({sha256})
      expect(load().previous).toEqual({sha256})
      expect(load('https://localhost:9447').previous).toBeUndefined()
      expect(load('https://other.test:9445').previous).toBeUndefined()
      expect(()=>certificateStore(dir,{...storage,isEncryptionAvailable:()=>false},site).save({sha256})).toThrow()
      writeFileSync(join(dir,readdirSync(dir)[0]),JSON.stringify({address:site,sha256:'short'}))
      expect(load).toThrow()
    }finally{rmSync(dir,{recursive:true,force:true})}
  })
  it('checks discovery before returning a key or an explicit disabled state',()=>{
    expect(discovery(info)).toEqual({instance,public_key})
    expect(discovery({protocol,instance,enabled:false})).toBeUndefined()
    for(const value of [null,{}, {...info,enabled:false},{...info,protocol:'unknown'},{...info,fingerprint:'wrong'},{...info,public_key:'bad'}]){
      expect(()=>discovery(value)).toThrow()
    }
  })
  it('isolates pins by installation, replaces approved keys and fails closed on unreadable pins',()=>{
    const dir=mkdtempSync(join(tmpdir(),'team-trust-'))
    try{
      const address='https://ops.test/'+instance
      const load=()=>trustStore(dir,storage,address)
      expect(load().previous).toBeUndefined()
      load().save({instance,public_key})
      expect(load().previous).toEqual({instance,public_key})
      expect(trustStore(dir,storage,'https://ops.test/'+'b'.repeat(32)).previous).toBeUndefined()
      const replacement={instance,public_key:Buffer.alloc(32,2).toString('base64')}
      load().save(replacement)
      expect(load().previous).toEqual(replacement)
      writeFileSync(join(dir,readdirSync(dir)[0]),'broken')
      expect(load).toThrow()
    }finally{rmSync(dir,{recursive:true,force:true})}
  })
})
