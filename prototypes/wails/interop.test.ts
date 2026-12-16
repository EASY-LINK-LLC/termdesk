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

it.skipIf(process.env.TERMDESK_WAILS_SERVICE_TEST!=='1')('imports an Electron backup into the packaged service and reopens the edited backup in Electron', async()=>{
  const dir=mkdtempSync(join(tmpdir(),'termdesk-service-interop-'))
  try {
    const {SecurityManager}=await import('../../src/main/security')
    const {Vault}=await import('../../src/main/vault')
    const {Snippets}=await import('../../src/main/snippets')
    const native=new SecureNative(join(process.cwd(),'native/resources',process.platform+'-'+process.arch,
      process.platform==='win32'?'termdesk-security.exe':'termdesk-security'))
    const legacy=new SecurityManager(join(dir,'security-v1.json'),[])
    const source=new WorkspaceDatabase(dir,native,()=>{})
    const password='temporary-interop-only'
    const data=createDemo()
    await source.initialize()
    await source.setup(password,5)
    source.write('workspace-v1.json',JSON.stringify(data))
    const vault=new Vault(join(dir,'credentials-v1.json'),legacy.protector,source)
    const snippets=new Snippets(join(dir,'snippets-v1.json'),legacy.protector,source)
    await vault.save({kind:'password',name:'electron-fixture',username:'fixture',password:crypto.randomUUID()})
    await snippets.save({name:'electron-snippet',command:'pwd'})
    const original=source.read('credentials-v1.json')
    await source.exportFile(join(dir,'from-electron.db'))
    source.lock()
    execFileSync('go',['test','-count=1','-run','^TestServiceElectronBackup$','.'],{
      cwd:join(process.cwd(),'prototypes/wails'),stdio:'inherit',
      env:{...process.env,TERMDESK_LAB_FIXTURES:dir}
    })
    const target=new WorkspaceDatabase(join(dir,'target'),native,()=>{})
    await target.initialize()
    await target.importBackup(target.inspectBackup(join(dir,'from-wails.db')),password)
    expect(JSON.parse(target.read('workspace-v1.json')!)).toEqual(data)
    expect(target.read('credentials-v1.json')===original).toBe(true)
    expect(target.read('snippets-v1.json')).toContain('wails-snippet')
    expect(target.read('snippets-v1.json')).toContain('electron-snippet')
    target.lock()
  } finally {rmSync(dir,{recursive:true,force:true})}
},120000)
