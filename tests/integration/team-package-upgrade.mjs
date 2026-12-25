// Run only against two locally built macOS packages. Install, replacement,
// uninstall and a second launch are scoped to a fresh private test directory.
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {existsSync,mkdtempSync,realpathSync,renameSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'

const [older,current]=process.argv.slice(2)
const root=resolve(import.meta.dirname,'../..')
if(process.platform!=='darwin'||process.arch!=='arm64'||older===current)throw Error('Provide two different local macOS arm64 builds')
function archive(name){
  const version=name?.match(/^(\d+\.\d+\.\d+)-local-\d+$/)
  if(!version)throw Error('Expected a local build directory name')
  const path=join(root,'release/mac',name,'TermDesk-'+version[1]+'-mac-arm64-local.zip')
  if(realpathSync(path)!==path)throw Error('Expected a local ZIP archive')
  return path
}
const archives=[archive(older),archive(current)]
const {_electron}=await import(pathToFileURL(resolve(process.argv[4]||join(root,'../server/web/node_modules/playwright/index.mjs'))))
const temp=realpathSync(mkdtempSync(join(tmpdir(),'td-package-')))
const profile=mkdtempSync(join(temp,'profile-'))
const apps=mkdtempSync(join(temp,'apps-'))
const appPath=join(apps,'TermDesk.app')
const executable=join(appPath,'Contents/MacOS/TermDesk')
const env={...process.env,HOME:profile,CFFIXED_USER_HOME:profile}
for(const name of Object.keys(env))if(/^(OPSDESK_|TERMDESK_|ELECTRON_)/.test(name))delete env[name]
delete env.TEST_DATABASE_URL
const pass=randomUUID()
let app,stage='initial',before
async function launch(initial=false){
  app=await _electron.launch({executablePath:executable,env,args:['--user-data-dir='+profile,'--use-mock-keychain']})
  assert.equal(await app.evaluate(({app})=>app.isPackaged),true)
  assert.equal(await app.evaluate(({app})=>app.getPath('userData')),profile)
  const page=await app.firstWindow()
  page.setDefaultTimeout(12000)
  const button=name=>page.getByRole('button',{name,exact:true})
  const field=name=>page.getByLabel(name,{exact:true})
  if(initial){
    await button('使用主密码创建').click()
    await field('主密码').fill(pass)
    await field('确认主密码').fill(pass)
    await button('设置并进入').click()
  }else{
    await page.locator('.security-gate').waitFor()
    await field('主密码').fill(pass)
    await button('解锁').click()
  }
  await page.getByRole('tab',{name:'主机库',exact:true}).waitFor()
  const state=await page.evaluate(()=>window.termdesk.snapshot())
  if(initial)before=state.data
  else assert.deepEqual(state.data,before)
  await button('团队工作区').click()
  await button(initial?'继续登录':'添加工作区').waitFor()
  if(!initial)assert.equal(await button('离线应急签署与 9C 登记').count(),0)
  await app.close()
  app=undefined
}
function install(path){
  assert(!existsSync(appPath))
  execFileSync('ditto',['-x','-k',path,apps])
  execFileSync('codesign',['--verify','--deep','--strict',appPath])
}
try{
  stage='first install'
  install(archives[0])
  await launch(true)
  console.log('PASS first local app extraction and temporary password-protected workspace setup')
  stage='local app replacement'
  renameSync(appPath,join(temp,'previous.app'))
  install(archives[1])
  await launch()
  console.log('PASS local app replacement retains encrypted profile, unlock and signed component integrity')
  stage='uninstall followed by reinstall'
  renameSync(appPath,join(temp,'uninstalled.app'))
  assert(!existsSync(appPath)&&existsSync(profile))
  install(archives[1])
  await launch()
  console.log('PASS removing and reinstalling the local app retains test workspace, no team login restored')
  stage='packaged SSH test'
  execFileSync(executable,[join(root,'scripts/check-packaged-ssh.cjs'),join(appPath,'Contents/Resources/app.asar')],
    {env:{...env,ELECTRON_RUN_AS_NODE:'1'},timeout:60000,stdio:'ignore'})
  console.log('PASS packaged SSH in-memory regression')
}catch(error){
  console.error('FAIL '+stage+' '+error.name+' '+(error.code||'')+' '+(error.stack?.split('\n').find(line=>line.includes('team-package-upgrade.mjs:'))||''))
  process.exitCode=1
}finally{
  if(app)await app.close()
  rmSync(temp,{recursive:true,force:true,maxRetries:5})
}
