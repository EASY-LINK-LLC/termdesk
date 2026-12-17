// Launch the actual Electron main, preload and renderer with an empty profile.
// UI automation is restricted to this window and the fixed test journey.
const {app}=require('electron')
const {readFileSync,mkdtempSync,rmSync}=require('node:fs')
const {tmpdir}=require('node:os')
const {join,resolve}=require('node:path')
const {pathToFileURL}=require('node:url')
const root=resolve(__dirname,'../../..')
const profile=mkdtempSync(join(tmpdir(),'term-ui-electron-'))
// Both desktops list only this private directory in the local SFTP pane.
const home=join(profile,'Local')
require('node:fs').mkdirSync(home)
const os=require('node:os')
const userInfo=os.userInfo
os.userInfo=options=>({...userInfo(options),homedir:home})
require('node:module').syncBuiltinESMExports()
app.setPath('home',home)
app.setPath('userData',profile)
app.setPath('sessionData',profile)
app.setAppPath(root)
if(app.getPath('userData')!==profile)throw Error('Unexpected profile')
delete process.env.ELECTRON_RENDERER_URL
app.once('quit',()=>rmSync(profile,{recursive:true,force:true}))
app.once('browser-window-created',(_,w)=>{
 if(process.env.TERMDESK_CHECK_COMPACT==='1')w.setSize(900,640)
 w.webContents.once('did-finish-load',async()=>{
  const url=pathToFileURL(join(root,'out/renderer/index.html')).href
  if(w.webContents.getURL()!==url)return app.exit(2)
  const code=readFileSync(join(__dirname,'../ui-flows.js'),'utf8').replace('export async function exerciseUI','async function exerciseUI')
  const result=await w.webContents.executeJavaScript('('+code+'\n)()').catch(()=>[0])
  if(!Array.isArray(result)||!result.every(Number.isSafeInteger))return app.exit(3)
  console.log('TermDesk UI '+JSON.stringify(result))
  app.exit(result[0]===100?0:1)
 })
})
setTimeout(()=>app.exit(4),90000)
import(pathToFileURL(join(root,'out/main/index.js')).href).catch(()=>app.exit(5))
