import {it,expect} from 'vitest'
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {execFileSync} from 'node:child_process'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {WorkspaceDatabase} from '../../src/main/workspaceDatabase'
import {SecureNative} from '../../src/main/secureNative'
import {createDemo} from '../../tests/fixtures/workspace'

// Explicit opt-in keeps Go and the lab build out of the Electron unit suite.
it.skipIf(process.env.TERMDESK_WAILS_INTEROP!=='1')('round trips password-mode workspaces through the real SQLCipher helper and Go',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'termdesk-interop-'))
  try{
    const native=new SecureNative(join(process.cwd(),'native/resources',process.platform+'-'+process.arch,
      process.platform==='win32'?'termdesk-security.exe':'termdesk-security'))
    const password='临时工作区-lab-test'
    const data=createDemo()
    const electron=new WorkspaceDatabase(join(dir,'source'),native,()=>{})
    await electron.initialize()
    await electron.setup(password,5)
    electron.write('workspace-v1.json',JSON.stringify(data))
    electron.lock()
    writeFileSync(join(dir,'electron.json'),native.read(electron.file),{mode:0o600})
    execFileSync('go',['test','-count=1','-run','^TestElectronInterop$','.'],{
      cwd:join(process.cwd(),'prototypes/wails'),stdio:'inherit',
      env:{...process.env,TERMDESK_LAB_FIXTURES:dir}
    })
    const target=join(dir,'destination')
    const back=new WorkspaceDatabase(target,native,()=>{})
    await back.initialize()
    native.write(back.file,readFileSync(join(dir,'go.json'),'utf8'),true)
    await back.initialize()
    expect(back.status()).toMatchObject({locked:true,lockMinutes:10})
    await back.unlock(password)
    expect(JSON.parse(back.read('workspace-v1.json')!)).toEqual(data)
    back.lock()
  }finally{rmSync(dir,{recursive:true,force:true})}
},120000)
