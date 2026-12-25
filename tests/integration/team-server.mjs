// Optional cross-project test. Only run against the isolated inLab harness.
// The application itself does not import the lab, its database or its dependencies.
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {mkdtempSync,rmSync,readFileSync} from 'node:fs'
import {randomUUID,X509Certificate} from 'node:crypto'
import {tmpdir} from 'node:os'
import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import assert from 'node:assert/strict'
import electron from 'electron'

if(process.env.OPSDESK_USE_WEB01)throw Error('Only disposable local test fixtures are supported')
const {inLab,authenticator,utc}=await import(pathToFileURL(resolve(process.argv[2])))
await inLab(resolve(process.argv[3]),async lab=>{
  const api=async user=>{
    const page=await lab.browser.newPage()
    await authenticator(page,lab.keys[user])
    await page.goto(lab.address)
    await page.getByRole('button',{name:'使用 YubiKey 登录'}).click()
    await page.getByRole('link',{name:'个人信息'}).waitFor({timeout:10000})
    return async (path,data,expected=[200,201])=>{
      const result=await page.evaluate(async({path,data})=>{
        const response=await fetch(document.documentElement.dataset.entry + '/api/v1'+path,{method:data?'POST':'GET',body:JSON.stringify(data),
          headers:{'Content-Type':'application/json','Idempotency-Key':crypto.randomUUID()}})
        return {status:response.status,body:await response.json()}
      },{path,data})
      assert(expected.includes(result.status),path+' status '+result.status)
      return result.body
    }
  }
  const admin=await api('admin'),review=await api('review')
  const {address,port,host_key}=lab.gateway.target
  const gateway_id='qa-gateway'
  const asset=await admin('/assets',{name:'web-01',address,port,host_key,gateway_id})
  const path='/assets/'+asset.asset_id
  const {username,account_id,credential_ref}=await admin(path+'/accounts',{username:lab.gateway.target.username,protocol:'ssh',credential_ref:'qa-ref'})
  const {grant_ids:[grant]}=await admin('/grants',{asset_ids:[asset.asset_id],user_id:'ssh',expires_at:utc(1800)})
  if(process.argv[4]){
    const {desktop}=await import('./team-desktop.mjs')
    const plans=process.argv.includes('--plans')?async context=>{
      const {testPlan}=await import('./team-plan.mjs')
      await testPlan({...context,lab,admin,review,operator:await api('deploy'),asset,utc,authenticator})
    }:undefined
    await desktop(lab,admin,review,await api('audit'),asset,{username,account_id,credential_ref},authenticator,plans)
    return
  }
  const profile=mkdtempSync(resolve(tmpdir(),'team-server-'))
  try{
    const child=spawn(electron,['--user-data-dir='+profile,resolve(import.meta.dirname,'team-server-electron.mjs')],
      {stdio:['pipe','inherit','inherit'],timeout:65000})
    const done=once(child,'exit')
    child.stdin.end(JSON.stringify({origin:lab.address,credential:lab.keys.ssh.credential,device:lab.keys.ssh.id,
      fingerprint:new X509Certificate(readFileSync(lab.cert)).fingerprint256,grant}))
    assert.equal((await done)[0],0)
  }finally{rmSync(profile,{recursive:true,force:true,maxRetries:3})}
})
