// Run against the built app and the native loopback peer with a synthetic Windows file provider.
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { createHash, randomBytes, X509Certificate } from 'node:crypto'
import { createRequire } from 'node:module'
import { mkdtemp, writeFile, readFile, mkdir, rm, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createInterface } from 'node:readline'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root=fileURLToPath(new URL('../../',import.meta.url)), require=createRequire(import.meta.url)
const { _electron }=await import(pathToFileURL(process.env.TERMDESK_PLAYWRIGHT_MODULE||join(root,'node_modules/playwright/index.mjs')).href)
const dir=await realpath(await mkdtemp(join(tmpdir(),'termdesk-file-pane-')))
const local=join(dir,'local'), secret=randomBytes(24).toString('hex')
const testOut=process.env.TERMDESK_TEST_OUT||join(root,'out')
const input=randomBytes(150005), events=[], errors=[]
const pluginUpload=process.argv.includes('--plugin-upload')
const connectionRecovery=process.argv.includes('--connection-recovery')
const libraryFirst=process.argv.includes('--library-first')
let app,peer,page
async function until(check,label){
 const deadline=Date.now()+12000
 while(Date.now()<deadline){const value=await check();if(value)return value;await new Promise(resolve=>setTimeout(resolve,40))}
 throw new Error('Timed out: '+label)
}
async function focusTestWindow(){
 await app.evaluate(({app,BrowserWindow})=>{
  const window=BrowserWindow.getAllWindows()[0]
  if(!window.isFocused()){app.focus({steal:true});window.focus()}
 })
}
async function exercise(){
 await mkdir(local)
 await writeFile(join(local,'upload.txt'),input)
 await mkdir(join(local,'tree','empty'),{recursive:true})
 await writeFile(join(local,'tree','中文.txt'),'目录传输')
 await writeFile(join(local,'tree','empty.bin'),Buffer.alloc(0))
 const key=join(dir,'key.pem'),cert=join(dir,'cert.pem'),config=join(dir,'peer.json')
 execFileSync('/usr/bin/openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',key,'-out',cert,'-days','1','-subj','/CN=localhost'],{stdio:'ignore'})
 const pin=new X509Certificate(await readFile(cert)).fingerprint256.replace(/:/g,'').toLowerCase()
 await writeFile(config,JSON.stringify({key,cert,password:secret,directory:dir,files:true,timeoutSeconds:90}),{mode:0o600})
 peer=spawn(join(root,'prototypes/rdp/native/macos/.cache',pluginUpload?'clipboard-fixture':'fixture-server'),[config],{stdio:['pipe','pipe','ignore']})
 const remoteFiles=new Map([['/folder',null],['/folder/from-windows.bin',randomBytes(20003)]])
 remoteFiles.set('/Desktop',null)
 remoteFiles.set('/Downloads',null)
 for(let i=0;i<35;i++)remoteFiles.set('/Downloads/file-'+i,Buffer.from('fixture'))
 let fileEdits=false
 let downloadsRequests=0,finishDownloads
 let holdUpload=true
 const uploadAcknowledgements=[]

 for(let i=0;i<26;i++)remoteFiles.set('/profile-'+i,null)
 let holdRoot=false,releaseRoot
 let pluginRunning=false,stream,share="9c95d93a-ef20-4854-9ab9-8e6258c16568"
 createInterface({input:peer.stdout}).on('line',line=>{
  const event=JSON.parse(line);events.push(event)
  if(event.type!=='file-request'||!pluginRunning)return
  const req=JSON.parse(Buffer.from(event.packet,'base64'))
  if(req.op==='list'&&req.path==='/Downloads'&&++downloadsRequests===1)return
  let value
  if((req.op!=='list'||req.share)&&req.share!==share)value={error:'共享目录已更换，请刷新文件栏'}
  else switch(req.op){
   case 'list':{const base=req.path==='/'?'/':req.path+'/';value=[...remoteFiles].filter(([path])=>path.startsWith(base)&&!path.slice(base.length).includes('/')).map(([path,data])=>({name:path.slice(base.length),kind:data?'file':'directory',modified:0,size:data?.length||0}));break}
   case 'mkdir':assert.ok(!remoteFiles.has(req.path));remoteFiles.set(req.path,null);value=true;break
   case 'rename':{
    const target=req.path.slice(0,req.path.lastIndexOf('/')+1)+req.name
    if(remoteFiles.has(target)){value={error:'目标名称已存在'};break}
    assert.ok(remoteFiles.has(req.path));remoteFiles.set(target,remoteFiles.get(req.path));remoteFiles.delete(req.path);value=true;break
   }
   case 'delete':assert.equal(req.path,'/folder/renamed');value=remoteFiles.delete(req.path);break
   case 'write':if(remoteFiles.has(req.path)){value={error:'目标已存在同名项目'};break}stream={path:req.path,data:[],id:req.id};value=0;break
   case 'append':assert.equal(req.token,stream.id);stream.data.push(Buffer.from(req.data,'base64'));value=true;break
   case 'cancel':assert.equal(req.token,stream.id);stream=null;value=true;break
   case 'read':stream={read:remoteFiles.get(req.path),offset:0,id:req.id};value=stream.read.length;break
   case 'next':assert.equal(req.token,stream.id);value=stream.read.subarray(stream.offset,stream.offset+8192).toString('base64');stream.offset+=8192;break
   case 'finish':assert.equal(req.token,stream.id);if(stream.data)remoteFiles.set(stream.path,Buffer.concat(stream.data));stream=null;value=true;break
   default:throw Error('Unexpected file operation: '+req.op)
  }
  function reply(batch,more){
   const packet=Buffer.from(JSON.stringify({id:req.id,value:batch,more,share,fileEdits,rootLabel:'C:\\Users\\Administrator'})).toString('base64')
   peer.stdin.write(JSON.stringify({type:'file-response',packet})+'\n')
  }
  if(holdUpload&&(req.op==='append'||req.op==='cancel')){uploadAcknowledgements.push(()=>reply(value,false));return}
  if(req.op==='list'&&Array.isArray(value)){
   if(req.path==='/Downloads'&&downloadsRequests===2){
    reply(value.splice(0,16),true)
    finishDownloads=()=>{while(value.length>=16)reply(value.splice(0,16),true);reply(value,false)}
    return
   }
   while(value.length>=16)reply(value.splice(0,16),true)
   if(req.path==='/'&&holdRoot){holdRoot=false;releaseRoot=()=>reply(value,false);return}
  }
  reply(value,false)
 })
 const port=(await until(()=>events.find(e=>e.type==='listening'),'peer ready')).port
 const launcher=join(dir,'launch.cjs')
 await writeFile(launcher,`const {app,dialog,clipboard}=require('electron')
 app.setPath('userData',${JSON.stringify(dir)});app.setAppPath(${JSON.stringify(root)})
 const os=require('node:os'),user=os.userInfo();os.userInfo=()=>({...user,homedir:${JSON.stringify(local)}})
 require('node:module').syncBuiltinESMExports()
 clipboard.readText=()=>'';clipboard.writeText=()=>{};clipboard.availableFormats=()=>[]
 const addon=${JSON.stringify(join(root,'prototypes/rdp/native/macos/out/pasteboard.node'))}
 require.cache[addon]={exports:{readFiles:()=>[],writeFiles:()=>{},changeCount:()=>0}}
 let deleteAttempts=0
 dialog.showMessageBox=async(_window,options)=>({response:options.message==='删除远程项目？'&&options.detail.startsWith('/folder/renamed')?Math.min(deleteAttempts++,1):options.detail?.replace(/:/g,'').toLowerCase().includes(${JSON.stringify(pin)})?1:0})
 import(${JSON.stringify(pathToFileURL(join(testOut,'main/index.js')).href)})`)
 const env={...process.env};delete env.ELECTRON_RUN_AS_NODE;delete env.ELECTRON_RENDERER_URL
 app=await _electron.launch({executablePath:require('electron'),args:[launcher],env})
 page=await app.firstWindow();page.setDefaultTimeout(10000)
 await app.evaluate(({app,BrowserWindow})=>{const window=BrowserWindow.getAllWindows()[0];window.show();app.focus({steal:true});window.focus()})
 page.on('pageerror',e=>errors.push(e.message))
 await page.getByRole('button',{name:'使用主密码创建'}).click()
 await page.getByRole('heading',{name:'设置主密码',exact:true}).waitFor()
 const passwords=page.locator('.security-form input')
 await passwords.nth(0).fill(secret);await passwords.nth(1).fill(secret)
 await page.getByRole('button',{name:'设置并进入'}).click()
 await page.getByRole('tab',{name:'主机库',exact:true}).waitFor()
 await focusTestWindow()
 await page.evaluate(async({port})=>{
  const api=window.termdesk,base=(await api.snapshot()).data||{version:1,hosts:[],groups:[],theme:'dark',demo:false}
  await api.save({...base,hosts:[{id:'rdp-test',protocol:'rdp',address:'127.0.0.1',port,username:'fixture',domain:'fixture',name:'Windows fixture',group:'',tags:[],favorite:false,note:'',auth:'password'}]},base)
  window.fixtureEvents=[]
  window.fixtureDesktopInFiles=false
  const desktopSelector='.rdp-native-viewport, .rdp-frame-canvas, .rdp-session-panel'
  new MutationObserver(records=>{
   for(const record of records){
    if(!record.target.closest?.('[data-side]'))continue
    for(const node of record.addedNodes)if(node.matches?.(desktopSelector)||node.querySelector?.(desktopSelector))window.fixtureDesktopInFiles=true
   }
  }).observe(document.body,{childList:true,subtree:true})
  window.fixtureTips=new Set()
  new MutationObserver(()=>document.querySelectorAll('.tip-message').forEach(el=>window.fixtureTips.add(el.textContent))).observe(document.body,{childList:true,subtree:true})
  api.rdp.onEvent(e=>{if(['state','clipboard-files','clipboard-error','clipboard-status'].includes(e.type))window.fixtureEvents.push(e)})
 },{port})
 const files=page.getByRole('tab',{name:'SFTP',exact:true})
 const right=page.locator('[data-side=right]'),left=page.locator('[data-side=left]')
 if(libraryFirst){
  pluginRunning=true
  await page.locator('.host-library-card').filter({hasText:'Windows fixture'}).dblclick()
  await page.getByLabel('RDP 密码',{exact:true}).fill(secret)
  await page.getByRole('button',{name:'连接',exact:true}).click()
  await until(async()=>{await focusTestWindow();return page.locator('.top-session-tab.online').count()},'connected library desktop')
  await page.locator('.rdp-frame-canvas:visible').waitFor()
  await files.click()
  await right.getByRole('button',{name:'选择主机'}).click()
  await right.locator('.picker-row').filter({hasText:'Windows fixture'}).dblclick()
  await right.getByRole('row',{name:'远程 folder',exact:true}).waitFor()
  assert.equal(events.filter(e=>e.type==='authenticated').length,1)
  assert.equal(await page.getByRole('tab',{name:'Windows fixture',exact:true}).count(),1)
  assert.equal(await page.evaluate(()=>window.fixtureDesktopInFiles),false)
  assert.deepEqual(errors,[])
  console.log('PASS existing library desktop reused by SFTP without another tab switch or login')
  return
 }
 await files.click()
 await right.getByRole('button',{name:'选择主机'}).click()
 await right.locator('.picker-row').filter({hasText:'Windows fixture'}).dblclick()
 await right.locator('input[type=password]').fill(secret)
 await right.getByRole('button',{name:'连接',exact:true}).click()
 const connected=()=>page.evaluate(()=>window.fixtureEvents.filter(e=>e.type==='state'&&e.state==='connected'))
 await until(async()=>{await focusTestWindow();return (await connected()).length},'RDP connection in pane')
 const id=(await connected())[0].id
 if(connectionRecovery){
  const back=right.getByRole('button',{name:'返回选择主机'})
  const prepare=right.getByRole('button',{name:'准备 Windows 插件'})
  const folder=right.getByRole('row',{name:'远程 folder',exact:true})
  await prepare.waitFor({timeout:12000})
  pluginRunning=true
  await folder.waitFor({timeout:12000})
  console.log('PASS late file service opens the directory without switching tabs')
  pluginRunning=false
  await right.locator('.remote-actions').click()
  await page.getByText('关闭文件连接',{exact:true}).last().click()
  await right.getByRole('button',{name:'选择主机'}).click()
  const select=()=>right.locator('.picker-row').filter({hasText:'Windows fixture'}).dblclick()
  await select()
  await back.click()
  await select()
  await prepare.waitFor({timeout:12000})
  pluginRunning=true
  await folder.waitFor({timeout:12000})
  assert.deepEqual((await connected()).map(e=>e.id),[id])
  assert.deepEqual(errors,[])
  console.log('PASS reselecting the same connected host recovers in the original file pane')
  return
 }
 if(!pluginUpload){
  await page.getByRole('tab',{name:'Windows fixture',exact:true}).click()
  await page.locator('.terminal-pane .rdp-native-viewport:visible').waitFor()
  await files.click()
 }
 await right.getByRole('button',{name:'准备 Windows 插件'}).waitFor()
 await right.getByRole('button',{name:'返回选择主机'}).click()
 await right.locator('.picker-row').filter({hasText:'Windows fixture'}).dblclick()
 await right.locator('.rdp-file-pane').getByRole('status').filter({hasText:/^正在连接$/}).waitFor()
 assert.equal(await right.getByRole('button',{name:'准备 Windows 插件'}).count(),0)
 await right.getByRole('button',{name:'准备 Windows 插件'}).waitFor()
 assert.equal(await right.locator('.rdp-native-viewport:visible').count(),0)
 // Playwright can dispatch a click even while another app owns macOS focus.
 await focusTestWindow()
 await until(()=>app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].isFocused()),'foreground file pane')
 await right.getByRole('button',{name:'准备 Windows 插件'}).click()
 assert.equal(await page.locator('.rdp-native-viewport:visible').count(),0)
 if(pluginUpload){
  // Model Explorer requesting the offered bytes after the single automatic paste.
  const pastes=()=>events.filter(e=>e.type==='keyboard'&&e.code===0x2f&&(e.flags&0x8000)===0)
  await until(()=>pastes().length,'automatic paste')
  assert.ok(events.some(e=>e.type==='local-offer'&&e.files))
  peer.stdin.write(JSON.stringify({type:'request-local'})+'\n')
  const received=await until(()=>events.find(e=>e.type==='local-file-received'),'plugin file contents')
  assert.equal(events.find(e=>e.type==='local-file-descriptor')?.name,'TermDeskFiles.exe')
  const binary=await readFile(join(root,'prototypes/rdp/file-plugin/TermDeskFiles.exe'))
  assert.equal(received.sha256.toLowerCase(),createHash('sha256').update(binary).digest('hex'))
  assert.equal(pastes().length,1)
  assert.equal(await page.evaluate(()=>window.fixtureDesktopInFiles),false)
 assert.deepEqual(errors,[])
  console.log('PASS one Prepare click, one paste, bundled plugin bytes verified')
  return
 }
 pluginRunning=true
 const desktop=right.getByRole('row',{name:'远程 Desktop',exact:true})
 const up=right.getByRole('button',{name:'远程上级目录',exact:true})
 await right.getByRole('row',{name:'远程 Downloads',exact:true}).dblclick()
 await right.locator('.breadcrumb-segment[aria-current="location"]').filter({hasText:'Downloads'}).waitFor({timeout:1000})
 await right.getByRole('row',{name:'远程 file-0',exact:true}).waitFor({timeout:5000})
 assert.equal(downloadsRequests,2)
 assert.equal(await right.getByRole('row',{name:'远程 file-34',exact:true}).count(),0)
 finishDownloads()
 await right.getByRole('row',{name:'远程 file-34',exact:true}).waitFor()
 await up.dblclick()
 await desktop.dblclick()
 await up.waitFor()
 holdRoot=true
 await up.dblclick()
 await until(()=>releaseRoot,'parent request')
 await desktop.waitFor({timeout:1500})
 await desktop.dblclick({timeout:1500})
 await up.waitFor({timeout:1500})
 remoteFiles.set('/new-at-parent',null)
 releaseRoot()
 await up.dblclick()
 await right.getByRole('row',{name:'远程 new-at-parent',exact:true}).waitFor()
 await right.getByRole('row',{name:'远程 folder',exact:true}).dblclick()
 await right.getByRole('row',{name:'远程 from-windows.bin',exact:true}).waitFor()
 const menu=async label=>{await right.locator('.remote-actions').click();await page.getByText(label,{exact:true}).last().click()}
 await menu('新建文件夹')
 const form=page.getByRole('dialog')
 await form.getByRole('textbox').fill('new-folder');await form.getByRole('button',{name:'保存'}).click()
 const newFolder=right.getByRole('row',{name:'远程 new-folder',exact:true})
 await newFolder.click({button:'right'});await page.getByText('重命名',{exact:true}).last().click()
 await form.getByRole('textbox').fill('renamed');await form.getByRole('button',{name:'保存'}).click()
 await until(()=>page.evaluate(()=>[...window.fixtureTips].some(t=>t.includes('更新并重新打开 TermDeskFiles.exe'))),'older plugin upgrade message')
 await form.getByRole('button',{name:'取消'}).click()
 fileEdits=true
 await menu('刷新')
 await newFolder.click({button:'right'});await page.getByText('重命名',{exact:true}).last().click()
 await form.getByRole('textbox').fill('renamed');await form.getByRole('button',{name:'保存'}).click()
 const renamed=right.getByRole('row',{name:'远程 renamed',exact:true})
 await renamed.click({button:'right'});await page.getByText('删除',{exact:true}).last().click()
 await right.locator('.remote-grid[aria-busy="false"]').waitFor()
 assert.equal(remoteFiles.has('/folder/renamed'),true)
 await renamed.click({button:'right'});await page.getByText('删除',{exact:true}).last().click()
 await renamed.waitFor({state:'hidden'})
 assert.equal(remoteFiles.has('/folder/renamed'),false)
 await left.locator('.remote-row').filter({hasText:'upload.txt'}).dragTo(right.locator('.remote-grid'))
 const overlay=page.getByRole('region',{name:'正在传输'})
 const bar=overlay.getByRole('progressbar',{name:'upload.txt 传输进度'})
 await until(()=>uploadAcknowledgements.length>=2,'pipelined upload chunks')
 assert.equal(Number(await bar.getAttribute('value')),0)
 // Hold the first acknowledgement past the shared meter's sampling interval.
 await new Promise(resolve=>setTimeout(resolve,200))
 uploadAcknowledgements.shift()()
 await until(async()=>Math.abs(Number(await bar.getAttribute('value'))-8192/input.length*100)<0.001,'acknowledged upload bytes')
 await overlay.getByRole('button',{name:'取消 upload.txt 传输'}).click()
 await overlay.getByText('取消中…').waitFor()
 holdUpload=false
 for(const acknowledge of uploadAcknowledgements.splice(0))acknowledge()
 await overlay.waitFor({state:'hidden'})
 assert.equal(remoteFiles.has('/folder/upload.txt'),false)
 await left.getByRole('row',{name:'本地 upload.txt',exact:true}).dragTo(right.locator('.remote-grid'))
 await until(()=>remoteFiles.has('/folder/upload.txt'),'upload to displayed directory')
 assert.deepEqual(remoteFiles.get('/folder/upload.txt'),input)
 await right.getByRole('row',{name:'远程 upload.txt',exact:true}).waitFor()
 await right.getByRole('row',{name:'远程 from-windows.bin',exact:true}).click()
 await right.locator('.remote-actions').click()
 await page.getByRole('menuitem',{name:/复制 1 项到左栏/}).click()
 await left.getByRole('row',{name:'本地 from-windows.bin',exact:true}).waitFor()
 assert.deepEqual(await readFile(join(local,'from-windows.bin')),remoteFiles.get('/folder/from-windows.bin'))
 await left.getByRole('row',{name:'本地 upload.txt',exact:true}).dragTo(right.locator('.remote-grid'))
 await until(()=>page.evaluate(()=>[...window.fixtureTips].some(t=>t.includes('同名'))),'duplicate rejected')
 assert.deepEqual(remoteFiles.get('/folder/upload.txt'),input)
 await left.getByRole('row',{name:'本地 tree',exact:true}).dragTo(right.locator('.remote-grid'))
 await right.getByRole('row',{name:'远程 tree',exact:true}).waitFor()
 assert.equal(remoteFiles.get('/folder/tree/中文.txt').toString(),'目录传输')
 assert.equal(remoteFiles.get('/folder/tree/empty'),null)
 assert.equal(remoteFiles.get('/folder/tree/empty.bin').length,0)
 remoteFiles.set('/folder/from-remote',null)
 remoteFiles.set('/folder/from-remote/sub',null)
 remoteFiles.set('/folder/from-remote/sub/fixture.bin',input)
 await right.locator('.remote-actions').click()
 await page.getByText('刷新',{exact:true}).last().click()
 await right.getByRole('row',{name:'远程 from-remote',exact:true}).dragTo(left.locator('.remote-grid'))
 await left.getByRole('row',{name:'本地 from-remote',exact:true}).waitFor()
 assert.deepEqual(await readFile(join(local,'from-remote','sub','fixture.bin')),input)
 share="660ce28a-5d5e-49b1-9ff5-575ecfea3052"
 await left.getByRole('row',{name:'本地 upload.txt',exact:true}).dragTo(right.locator('.remote-grid'))
 await until(()=>page.evaluate(()=>[...window.fixtureTips].some(t=>t.includes('共享目录已更换'))),'stale share rejected')
 assert.deepEqual((await connected()).map(e=>e.id),[id])
 assert.equal(await page.evaluate(()=>window.fixtureDesktopInFiles),false)
 assert.deepEqual(errors,[])
 console.log('PASS single RDP session, silent directory retry, first directory batch, parent navigation, upload/download, no overwrite')
}
try{await exercise()}catch(error){
 console.error('Peer events:',events.map(e=>e.type).slice(-14),'focused',await app?.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0]?.isFocused()).catch(()=>false))
 if(page)console.error('Transfer status:',await page.evaluate(()=>({tips:[...window.fixtureTips],events:window.fixtureEvents})).catch(()=>null))
 if(page)console.error('Test UI:',(await page.locator('body').innerText().catch(()=>'' )).slice(-650))
 throw error
}finally{
 await app?.close().catch(()=>{});peer?.kill();await rm(dir,{recursive:true,force:true})
}
