import {app,BrowserWindow} from 'electron'
import ts from 'typescript'
import {X509Certificate} from 'node:crypto'
import {readFileSync,writeFileSync,mkdirSync,mkdtempSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import assert from 'node:assert/strict'
import {armTeamKey} from './team-login-modules.mjs'

async function scenario(){
  assert(process.argv.some(x=>x.startsWith('--user-data-dir=')))
  const {origin,credential,device,fingerprint,grant}=JSON.parse(readFileSync(0,'utf8'))
  assert(/^https:\/\/localhost:\d+\/[0-9a-f]{32}$/.test(origin))
  const base=join(import.meta.dirname,'.generated')
  mkdirSync(base,{recursive:true})
  const dir=mkdtempSync(join(base,'team-server-'))
  const timer=setTimeout(()=>app.exit(2),50000)
  let status=1
  try{
    for(const name of ['api','login','gateway','device','proof','operations','files','rdp','../../shared/team']){
      const source=readFileSync(new URL('../../src/main/team/'+name+'.ts',import.meta.url),'utf8')
      const js=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.ESNext,target:ts.ScriptTarget.ES2022}}).outputText
      writeFileSync(join(dir,name.split('/').pop()+'.mjs'),js.replace(/from ['"](?:\.\/|\.\.\/\.\.\/shared\/)(\w+)['"]/g,"from './$1.mjs'"))
    }
    const {TeamClient}=await import(pathToFileURL(join(dir,'api.mjs')))
    const {newTeamSession,loginPolicy,authenticate}=await import(pathToFileURL(join(dir,'login.mjs')))
    await app.whenReady()
    const parent=new BrowserWindow({width:500,height:360})
    const web=newTeamSession(origin)
    web.setCertificateVerifyProc(({hostname,certificate},cb)=>{
      cb(hostname==='localhost'&&new X509Certificate(certificate.data).fingerprint256===fingerprint?0:-2)
    })
    const client=new TeamClient(origin,(url,init)=>web.fetch(url,init),()=>{})
    const policy=await loginPolicy(web,origin,client.signal)
    armTeamKey({app},credential)
    await authenticate(parent,web,origin,client.signal,policy,{method:'hardware'})
    assert.equal(parent.getChildWindows().length,0)
    assert.equal(web.listenerCount('select-webauthn-account'),0)
    const snapshot=await client.load()
    assert.equal(snapshot.me.device_id,device)
    assert.equal(snapshot.me.role,'member')
    assert.equal(snapshot.grants.length,1)
    assert.equal(snapshot.grants[0].grant_id,grant)
    assert(!('approvals' in snapshot))
    await client.logout()
    await assert.rejects(client.load(),/过期/)
    client.stop()
    await web.clearData()
    await web.closeAllConnections()
    parent.destroy()
    console.log('PASS Electron + OpsDesk Server: virtual WebAuthn, single roster, authorized SSH account and logout')
    status=0
  }catch(error){console.error(error.message)}finally{
    clearTimeout(timer)
    rmSync(dir,{recursive:true,force:true})
    app.exit(status)
  }
}
void scenario().catch(error=>{console.error(error.message);app.exit(1)})
