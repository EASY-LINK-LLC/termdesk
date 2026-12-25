// Local smoke test for an already running ../scripts/dev.sh. No account or key required.
import {app,BrowserWindow,dialog} from 'electron'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {X509Certificate} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {loginModules} from './team-login-modules.mjs'

if(!process.argv.some(s=>s.startsWith('--user-data-dir=')))throw Error('Use an isolated --user-data-dir')
const origin=readFileSync(0,'utf8').trim().replace(/\/$/,'')
assert(/^https:\/\/localhost:9445\/[a-f0-9]{32}$/.test(origin))
const root=resolve(import.meta.dirname,'../..')
app.setAppPath(root)
const timer=setTimeout(()=>app.exit(2),30000)
let result=1
async function check(){
  await app.whenReady()
  const {loginPolicy,fetchTeamInfo,closeTeamSession}=await loginModules(app.getPath('userData'))
  const parent=new BrowserWindow({show:false})
  const cancel=new AbortController()
  delete process.env.ELECTRON_RENDERER_URL
  const expected=new X509Certificate(execFileSync('docker',['exec','opsdesk-test','cat','/opt/opsdesk/server/server.crt']))
  let prompts=0
  dialog.showMessageBox=async(_parent,options)=>{
    assert(options.detail.includes('https://localhost:9445'))
    assert(options.detail.includes(expected.fingerprint256))
    assert(!options.detail.includes(origin))
    prompts++
    // Allow time to compare the fingerprint, beyond the discovery timeout.
    await delay(13000)
    return {response:1}
  }
  const {web,info}=await fetchTeamInfo(parent,origin,cancel.signal)
  assert.equal(typeof info.enabled,'boolean')
  assert.equal(prompts,1)
  const again=await fetchTeamInfo(parent,origin,cancel.signal)
  assert.equal(prompts,1)
  await closeTeamSession(again.web)
  dialog.showMessageBox=async()=>({response:0})
  const policy=await loginPolicy(web,origin,cancel.signal)
  assert.equal(policy.piv,true)
  assert.equal(parent.getChildWindows().length,0)
  parent.destroy()
  await closeTeamSession(web)
  console.log('PASS 9445 isolated Electron session, desktop discovery and PIV login policy without web UI')
  result=0
}
check().catch(e=>console.error(e.message.replace(/[0-9a-f]{32,}/gi,'[redacted]')))
  .finally(()=>{clearTimeout(timer);app.exit(result)})
