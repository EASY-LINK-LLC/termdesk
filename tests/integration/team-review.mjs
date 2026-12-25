// Render the production consent script and page in isolated Electron. This
// never starts the signer, submits a request or creates a hardware identity.
import assert from 'node:assert/strict'
import {mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import electron from 'electron'
import {build} from 'esbuild'

const root=resolve(import.meta.dirname,'../..')
const {_electron}=await import(pathToFileURL(resolve(process.argv[2]||join(root,'../server/web/node_modules/playwright/index.mjs'))))
const profile=realpathSync(mkdtempSync(join(tmpdir(),'td-review-')))
let app
try{
  const out=join(profile,'consent.mjs')
  await build({entryPoints:[join(root,'src/main/team/review.ts')],bundle:true,format:'esm',platform:'node',outfile:out})
  const {consentScript}=await import(pathToFileURL(out))
  const html=join(root,'src/main/team/review.html')
  const launcher=join(profile,'launch.cjs')
  writeFileSync(launcher,[
    "const {app,BrowserWindow}=require('electron')",
    "app.setPath('userData',"+JSON.stringify(profile)+")",
    "app.whenReady().then(()=>{",
    "  global.window=new BrowserWindow({width:660,height:760,minWidth:480,minHeight:400,autoHideMenuBar:true,",
    "    webPreferences:{sandbox:true,nodeIntegration:false,contextIsolation:true,devTools:false}})",
    "  global.window.loadFile("+JSON.stringify(html)+")",
    "})"
  ].join('\n'),{flag:'wx',mode:0o600})
  const env={HOME:profile,CFFIXED_USER_HOME:profile,PATH:process.env.PATH,TMPDIR:profile}
  if(process.platform==='win32')env.SystemRoot=process.env.SystemRoot
  app=await _electron.launch({executablePath:electron,env,args:['--user-data-dir='+profile,'--use-mock-keychain',launcher]})
  const page=await app.firstWindow()
  page.setDefaultTimeout(5000)
  await page.locator('dl').waitFor({state:'attached'})
  assert.equal(await app.evaluate(({app})=>app.getPath('userData')),profile)
  const approve=page.locator('#approve'),keep=page.locator('#keep'),list=page.locator('dl')
  const rows=[
    ['签署用途','operation.execute'],['协议范围','lab'],['计划编号','a'.repeat(32)],
    ['允许操作','内核升级 · kernel.upgrade'],
    ...Array.from({length:6},(_,i)=>[['目标序号',String(i+1)],['实际目标','node-'+(i+1)+'.example.test'],
      ['目标版本','6.1 → 6.2'],['影响','维护窗口内升级，需另外签署重启计划']]).flat(),
    ['签署原文 SHA-256','b'.repeat(64)]
  ]
  for(const mode of ['copy','default','hidden']){
    const copy=mode==='copy',allowed=mode!=='hidden'
    await app.evaluate(async({BrowserWindow},input)=>{
      const [win]=BrowserWindow.getAllWindows()
      win.setSize(...input.size)
      await win.loadFile(input.html)
      global.choice=win.webContents.executeJavaScriptInIsolatedWorld(101,[{code:input.code}])
    },{size:copy?[660,760]:[480,400],html,code:consentScript('签署运维任务',rows,allowed)})
    await page.locator('dd').last().waitFor()
    assert.equal(await keep.isVisible(),allowed)
    assert.equal(await keep.isChecked(),false)
    assert.equal(await keep.isDisabled(),true)
    assert.equal(await approve.isDisabled(),true)
    assert.equal(await page.evaluate(()=>{
      const box=document.querySelector('dl')
      return box.clientHeight>45&&box.scrollHeight>box.clientHeight&&box.scrollWidth<=box.clientWidth&&
        document.body.scrollHeight<=innerHeight&&document.body.scrollWidth<=innerWidth
    }),true,'confirmation layout must fit')
    if(allowed){
      assert.match(await page.locator('#original').innerText(),/保存核验原文/)
      assert.match(await page.locator('#original').innerText(),/追加换行/)
      assert.match(await page.locator('#original p').innerText(),/Web「主机运维」/)
    }
    await list.focus()
    await page.keyboard.press('End')
    await page.waitForFunction(()=>!document.getElementById('approve').disabled)
    assert.equal(await keep.isDisabled(),!allowed)
    await page.evaluate(()=>{document.getElementById('keep').click();document.getElementById('approve').click()})
    assert.equal(await keep.isChecked(),false)
    assert.equal(await approve.isDisabled(),false)
    if(copy)await keep.check()
    if(process.env.TERMDESK_TEAM_SCREENS&&allowed){
      await page.screenshot({path:join(process.env.TERMDESK_TEAM_SCREENS,'original-'+mode+'.png'),scale:'css'})
    }
    await approve.click()
    assert.equal(await app.evaluate(()=>global.choice),copy?'original':true)
    console.log('PASS trusted review layout, scroll, opt-in and untrusted input rejection ('+mode+')')
  }
}finally{
  if(app)await app.close()
  rmSync(profile,{recursive:true,force:true})
}
