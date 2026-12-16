'use strict'
const {test} = require('node:test')
const assert = require('node:assert/strict')
const {spawn} = require('node:child_process')
const {mkdtempSync,rmSync} = require('node:fs')
const {tmpdir} = require('node:os')
const {resolve,join} = require('node:path')
const {createInterface} = require('node:readline')
const {once} = require('node:events')

// Check the packaged Windows JS path on the build host. No hardware I/O,
// Win32 API calls or remote connections. Native validation still needs Windows.
test('Windows packaged service reaches ready and resolves native RDP', {timeout:15000}, async t => {
  const profile = mkdtempSync(join(tmpdir(),'termdesk-service-test-'))
  const cwd = resolve(__dirname,'../../../release/wails/preview/windows-x64/resources')
  const launch = "Object.defineProperty(process,'platform',{value:'win32'});import('./out/main/index.mjs')"
  const child = spawn(process.execPath,['--no-global-search-paths','-e',launch,'index.mjs',profile],{cwd,env:{...process.env,TEMP:profile,TMP:profile},stdio:['pipe','pipe','ignore']})
  t.after(() => {
    child.kill()
    rmSync(profile,{recursive:true,force:true})
  })
  const exit = once(child,'close')
  const send = value => child.stdin.write(JSON.stringify(value)+'\n')
  let info
  for await (const line of createInterface({input:child.stdout})) {
    const packet = JSON.parse(line)
    if (packet.event==='ready') send({id:1,window:1,channel:'rdp:info',args:[]})
    if (packet.id===1 && !packet.native) {
      info = packet.value
      send({shutdown:true})
    }
  }
  assert.equal((await exit)[0],0)
  assert.equal(info?.available,true)
  assert.equal(info?.platform,'win32')
  assert.equal(info?.floatingControls,false)
})
