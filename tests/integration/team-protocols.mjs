import {spawn} from 'node:child_process'
import {existsSync} from 'node:fs'
import {chmod,mkdtemp,realpath,rm,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {setTimeout as delay} from 'node:timers/promises'
import assert from 'node:assert/strict'

const desktop=fileURLToPath(new URL('../../',import.meta.url))
const server=join(desktop,'../server')
const temp=await realpath(await mkdtemp(join(tmpdir(),'termdesk-gateway-')))
const test=join(temp,process.platform==='win32'?'gateway.test.exe':'gateway.test')
const env={...process.env}
for(const name of Object.keys(env))if(name.startsWith('OPSDESK_')||name==='TEST_DATABASE_URL')delete env[name]
function launch(cwd,bin,args,vars={}){
  const p=spawn(bin,args,{cwd,stdio:'inherit',env:{...env,...vars}})
  const finish=new Promise((resolve,reject)=>{p.on('error',reject);p.on('exit',code=>resolve(code))})
  return {p,finish}
}
const running=[]
try{
  assert.equal(await launch(server,'go',['test','-c','-tags','opsdesk_lab','-o',test,'./internal/gateway']).finish,0)
  const paths={}
  for(const [name,variable] of [['TestDesktopFixture','OPSDESK_FIXTURE'],['TestDesktopProtocolFixture','OPSDESK_PROTOCOL_FIXTURE'],['TestLocalDesktopFixture','OPSDESK_LOCAL_FIXTURE']]){
    const dir=await mkdtemp(join(temp,'lab-'))
    await chmod(dir,0o700)
    const file=paths[variable]=join(dir,'fixture.json')
    const harness=launch(server,test,['-test.run','^'+name+'$','-test.timeout','120s'],{[variable==='OPSDESK_LOCAL_FIXTURE'?variable:'OPSDESK_FIXTURE']:file})
    running.push({dir,...harness})
    for(let i=0;i<300&&!existsSync(file)&&harness.p.exitCode===null;i++)await delay(50)
    assert.ok(existsSync(file),'gateway fixture not ready')
  }
  const run=launch(desktop,process.execPath,['node_modules/vitest/vitest.mjs','run','tests/team-gateway.test.ts','tests/team-protocols.test.ts','tests/team-local-login.test.ts'],paths)
  assert.equal(await run.finish,0)
}finally{
  try{
    await Promise.all(running.map(({dir})=>writeFile(join(dir,'stop'),'',{flag:'wx',mode:0o600})))
    const results=await Promise.all(running.map(({finish})=>finish))
    for(const result of results)assert.equal(result,0)
  }finally{await rm(temp,{recursive:true,force:true})}
}
