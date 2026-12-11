// Isolated macOS production-app regression. No existing workspace, keychain or clipboard is read.
import assert from 'node:assert/strict'
import {spawn,execFile} from 'node:child_process'
import {createRequire} from 'node:module'
import {mkdtemp,writeFile,readFile,rm,mkdir} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {pathToFileURL,fileURLToPath} from 'node:url'
import {promisify} from 'node:util'
import {createInterface} from 'node:readline'
import net from 'node:net'
import {randomBytes,X509Certificate,createHash} from 'node:crypto'
const root=fileURLToPath(new URL('../../',import.meta.url)),require=createRequire(join(root,'package.json'))
const {Server,utils}=require('ssh2')
const {_electron}=await import(pathToFileURL(process.env.TERMDESK_PLAYWRIGHT_MODULE||join(root,'node_modules/playwright/index.mjs')).href)
const dir=await mkdtemp(join(tmpdir(),'termdesk-formal-rdp-')),secret=randomBytes(24).toString('base64url'),master=randomBytes(24).toString('base64url')
const events=[],errors=[]
let peer,application,lines,ssh,proxy,fixturePort
const sockets=new Set(),clients=new Set()
const delay=ms=>new Promise(r=>setTimeout(r,ms))
async function until(fn,label){const limit=Date.now()+20000;while(Date.now()<limit){const x=await fn();if(x)return x;await delay(30)}throw new Error('Timeout: '+label)}
try{
 assert.equal(process.platform,'darwin')
 const cert=join(dir,'cert.pem'),key=join(dir,'key.pem'),config=join(dir,'fixture.json')
 await promisify(execFile)('/opt/homebrew/opt/openssl@3/bin/openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',key,'-out',cert,'-days','1','-subj','/CN=localhost'],{maxBuffer:8192})
 const fingerprint=new X509Certificate(await readFile(cert)).fingerprint256.replace(/:/g,'').toLowerCase()
 await writeFile(config,JSON.stringify({directory:dir,key,cert,password:secret,timeoutSeconds:180}),{mode:0o600})
 peer=spawn(join(root,'prototypes/rdp/native/macos/.cache/fixture-server'),[config],{stdio:['pipe','pipe','pipe']})
 peer.stderr.on('data',()=>{})
 lines=createInterface({input:peer.stdout});lines.on('line',line=>{try{events.push(JSON.parse(line))}catch{}})
 console.log('Checking loopback backends')
 const listening=await until(()=>events.find(e=>e.type==='listening'),'RDP fixture');fixturePort=listening.port
 proxy=net.createServer(local=>{const remote=net.connect(fixturePort,'127.0.0.1');for(const socket of [local,remote]){sockets.add(socket);socket.on('error',()=>socket.destroy());socket.on('close',()=>sockets.delete(socket))};local.pipe(remote);remote.pipe(local);local.on('close',()=>remote.destroy());remote.on('close',()=>local.destroy())})
 await new Promise(resolve=>proxy.listen(0,'127.0.0.1',resolve))
 const sshKey=utils.generateKeyPairSync('ed25519').private,sshFingerprint='SHA256:'+createHash('sha256').update(utils.parseKey(sshKey).getPublicSSH()).digest('base64').replace(/=+$/,'')
 ssh=new Server({hostKeys:[sshKey]},client=>{
  clients.add(client);client.on('close',()=>clients.delete(client));client.on('error',()=>{})
  client.on('authentication',ctx=>ctx.method==='password'&&ctx.password===secret?ctx.accept():ctx.reject())
  client.on('ready',()=>client.on('session',accept=>{const session=accept();session.on('pty',accept=>accept?.());session.on('shell',accept=>{const stream=accept();stream.write('fixture-shell-ready\r\n');stream.on('data',data=>stream.write(data))});session.on('exec',(accept,_reject,info)=>{const channel=accept();channel.write(info.command.includes('uname')?'Linux\n':'');channel.exit(0);channel.end()})}))
 })
 await new Promise(resolve=>ssh.listen(0,'127.0.0.1',resolve))
 const base={group:'',tags:[],favorite:false,note:'',auth:'password',username:'fixture',address:'127.0.0.1'}
 const rdp={...base,id:'fixture-rdp',name:'RDP fixture',port:proxy.address().port,protocol:'rdp',domain:'fixture'}
 const sshHost={...base,id:'fixture-ssh',name:'SSH fixture',port:ssh.address().port}
 const launcher=join(dir,'launch.cjs')
 // Test-only OS protector avoids touching the real keychain. Master encryption remains production code.
 // Electron's module must be resolved by its built-in name inside the child process.
 await writeFile(launcher,`const {app,safeStorage}=require('electron');app.setPath('userData',${JSON.stringify(dir)});app.setAppPath(${JSON.stringify(root)});safeStorage.isAsyncEncryptionAvailable=async()=>true;safeStorage.encryptStringAsync=async value=>Buffer.from(value);safeStorage.decryptStringAsync=async value=>({result:value.toString()});import(${JSON.stringify(pathToFileURL(join(root,'out/main/index.js')).href)}).catch(error=>{console.error(error);app.exit(1)});`)
 const env={...process.env};delete env.ELECTRON_RUN_AS_NODE;delete env.ELECTRON_RENDERER_URL
 application=await _electron.launch({executablePath:require('electron'),args:[launcher],env,timeout:30000})
 console.log('Checking isolated production window')
 const page=await application.firstWindow({timeout:12000});page.on('pageerror',e=>errors.push(e.message))
 await page.waitForSelector('.security-form')
 await page.evaluate(password=>window.termdesk.security.setup(password,5),master)
 await page.evaluate(async hosts=>{
  const base={version:1,hosts:[],groups:[],theme:'dark',demo:false}
  await window.termdesk.save({...base,hosts},base)
 },[sshHost,rdp])
 await page.locator('.host-library-card').first().waitFor()
 assert.equal(await application.evaluate(({app})=>app.getPath('userData')),dir)
 await application.evaluate(({dialog},expected)=>{dialog.showMessageBox=async(_window,options)=>{const actual=String(options.detail||'').match(/SHA256:\s*([a-f0-9:]+)/i)?.[1].replace(/:/g,'').toLowerCase();if(actual!==expected.fingerprint&&!(options.title==='确认服务器身份'&&String(options.detail).includes(expected.sshFingerprint)))throw new Error('Unexpected certificate or dialog');return{response:1,checkboxChecked:false}}},{fingerprint,sshFingerprint})
 console.log('Checking protocol form')
 await application.evaluate(({BrowserWindow})=>{globalThis.__fixtureRdp=[];for(const window of BrowserWindow.getAllWindows()){const original=window.webContents.send.bind(window.webContents);window.webContents.send=(channel,event,...args)=>{if(channel==='rdp:event'&&event.type==='state')globalThis.__fixtureRdp.push({id:event.id,state:event.state});return original(channel,event,...args)}}})
 // Protocol defaults, isolated drafts, password-only identities and domain persistence.
 await page.getByRole('button',{name:'新增 Windows RDP',exact:true}).click()
 await page.getByRole('dialog',{name:'新增 Windows RDP',exact:true}).waitFor()
 assert.equal(await page.getByLabel('连接协议',{exact:true}).count(),0)
 assert.equal(await page.getByLabel('端口',{exact:true}).inputValue(),'3389')
 assert.equal(await page.getByLabel('用户名',{exact:true}).inputValue(),'administrator')
 assert.equal(await page.getByRole('combobox',{name:'认证方式',exact:true}).count(),0)
 assert.equal(await page.getByLabel('RDP 域',{exact:true}).getAttribute('placeholder'),'默认域')
 const usernameBounds=await page.getByLabel('用户名',{exact:true}).boundingBox(),domainBounds=await page.getByLabel('RDP 域',{exact:true}).boundingBox();assert.equal(Math.round(usernameBounds.y),Math.round(domainBounds.y));assert(domainBounds.x>usernameBounds.x)
 await page.getByLabel('端口',{exact:true}).fill('3399')
 await page.getByRole('button',{name:'取消',exact:true}).click()
 await page.getByRole('button',{name:'新增 Linux SSH',exact:true}).click()
 await page.getByRole('dialog',{name:'新增 Linux SSH',exact:true}).waitFor()
 assert.equal(await page.getByLabel('RDP 域',{exact:true}).count(),0)
 assert.equal(await page.getByLabel('端口',{exact:true}).inputValue(),'22')
 await page.getByRole('button',{name:'取消',exact:true}).click()
 console.log('Checking quick connection protocol selection')
 await page.locator('.host-library-card').filter({hasText:'SSH fixture'}).dblclick()
 await page.getByRole('button',{name:'选择 RDP 协议',exact:true}).waitFor()
 assert.equal(await page.getByLabel('RDP 端口',{exact:true}).isDisabled(),true)
 await page.getByRole('button',{name:'选择 RDP 协议',exact:true}).click()
 await page.getByLabel('RDP 端口',{exact:true}).fill(String(rdp.port))
 await page.getByLabel('RDP 域',{exact:true}).fill('fixture')
 const protocolScreens=join(root,'tests/integration/.generated');await mkdir(protocolScreens,{recursive:true})
 // Keep device emulation disabled until all native-window geometry checks finish.
 await page.screenshot({path:join(protocolScreens,'rdp-protocol-native.png')})
 await page.getByRole('button',{name:'继续',exact:true}).click()
 await page.locator('.rdp-connection-form').waitFor()
 assert((await page.locator('.rdp-connection-form').innerText()).includes('fixture\\fixture@127.0.0.1:'+rdp.port))
 const persisted=await page.evaluate(()=>window.termdesk.load())
 assert.equal(persisted.hosts.find(host=>host.id==='fixture-ssh').protocol,undefined)
 await page.getByRole('button',{name:'取消',exact:true}).click()
 console.log('Connecting production RDP')
 await page.locator('.host-library-card').filter({hasText:'RDP fixture'}).dblclick()
 await page.getByLabel('RDP 密码',{exact:true}).fill(secret)
 await page.getByLabel('保存密码',{exact:true}).check()
 await page.getByRole('button',{name:'连接',exact:true}).click()
 await page.waitForSelector('.top-session-tab.online',{timeout:25000})
 const pixel=()=>page.locator('.rdp-frame-canvas:visible').evaluate(c=>Array.from(c.getContext('2d').getImageData(4,5,1,1).data).join(','))
 await until(async()=>await pixel()==='33,66,99,255','production RDP canvas')
 const viewport = page.locator('.rdp-native-viewport:visible')
 const desktopBefore = await viewport.boundingBox()
 const toolbarToggle = page.getByRole('button',{name:'显示或隐藏远程桌面工具栏'})
 const diagnosticsToggle = page.locator('.rdp-session-toolbar').getByRole('button',{name:'诊断',exact:true})
 async function checkOverlay(selector){
  const panel=page.locator(selector+':visible')
  await panel.waitFor()
  assert.deepEqual(await viewport.boundingBox(),desktopBefore)
  assert.equal(await panel.evaluate(el=>{
   const box=el.getBoundingClientRect()
   return el.contains(document.elementFromPoint(box.left+box.width/2,box.top+12))
  }),true)
 }
 assert.equal(await toolbarToggle.getAttribute('aria-expanded'),'true')
 assert.equal(await page.locator('#terminal-title-actions').getByRole('button',{name:/诊断/}).count(),0)
 await checkOverlay('.rdp-session-toolbar')
 await diagnosticsToggle.click()
 await checkOverlay('.rdp-diagnostics')
 await page.getByRole('button',{name:'关闭诊断'}).click()
 assert.equal(await page.locator('.rdp-diagnostics').count(),0)
 await checkOverlay('.rdp-session-toolbar')
 async function checkRdpFullscreen() {
  await page.getByRole('button',{name:'退出全屏',exact:true}).waitFor()
  await until(async()=>await page.evaluate(()=>{
   const desktop=document.querySelector('.rdp-native-viewport').getBoundingClientRect()
   const bar=document.querySelector('.rdp-session-toolbar').getBoundingClientRect()
   return document.querySelector('.unified-titlebar').getClientRects().length===0 &&
    desktop.x===0 && desktop.y===0 && desktop.width===innerWidth && desktop.height===innerHeight &&
    Math.abs(bar.x+bar.width/2-innerWidth/2)<=1 && bar.y<=8
  }),'edge-to-edge RDP and centered toolbar')
  assert.equal(await pixel(),'33,66,99,255')
  assert.equal(await page.getByRole('button',{name:'取消固定工具栏'}).getAttribute('aria-pressed'),'true')
 }
 console.log('Checking embedded fullscreen using session and native window controls')
 await application.evaluate(({app,BrowserWindow})=>{app.focus({steal:true});BrowserWindow.getAllWindows()[0].focus()})
 await until(()=>application.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].isFocused()),'focus isolated Electron window')
 await page.getByRole('button',{name:'全屏',exact:true}).click()
 await checkRdpFullscreen()
 await page.getByRole('button',{name:'退出全屏',exact:true}).click()
 await until(async()=>await page.locator('.unified-titlebar').isVisible() && !await application.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].isFullScreen()),'restore application tabs')
 await application.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setFullScreen(true))
 await checkRdpFullscreen()
 await application.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setFullScreen(false))
 await until(async()=>await page.locator('.unified-titlebar').isVisible(),'restore from system fullscreen')
 await toolbarToggle.click()
 await until(async()=>{const b=await viewport.boundingBox();return b?.width===desktopBefore.width && b?.height===desktopBefore.height},'restore windowed viewport')
 async function viewportFits(){
  const rect=await page.locator('.rdp-native-viewport:visible').boundingBox()
  const size=await page.evaluate(()=>({width:innerWidth,height:innerHeight}))
  const native=await application.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].getContentSize())
  return size.width===native[0]&&size.height===native[1]&&rect&&rect.width>0&&rect.height>0&&Math.abs(rect.width-(size.width-20))<=1&&rect.x>=0&&rect.y>=0&&rect.x+rect.width<=size.width+1&&rect.y+rect.height<=size.height+1
 }
 console.log('Checking live resize, maximize and restore')
 for(const [width,height] of [[1100,760],[1300,860],[1000,720]]){
  await application.evaluate(({BrowserWindow},size)=>BrowserWindow.getAllWindows()[0].setSize(size[0],size[1]),[width,height])
  await until(viewportFits,'viewport fills resized window')
  await until(async()=>await pixel()==='33,66,99,255','frame preserved during resize')
 }
 await application.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].maximize())
 await until(async()=>await application.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].isMaximized()),'maximized window')
 await until(viewportFits,'maximized viewport')
 await application.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].unmaximize())
 await until(async()=>!await application.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].isMaximized()),'restored window')
 await until(viewportFits,'restored viewport')
 console.log('Checking lock and SSH coexistence')
 // Main guard rejects RDP via SSH, and lock cannot be undone by renderer obstruction/bounds.
 assert.equal(await page.evaluate(async host=>{try{await window.termdesk.ssh.create(host);return false}catch{return true}},rdp),true)
 await page.evaluate(()=>window.termdesk.security.lock())
 await page.locator('.security-gate').waitFor()
 await application.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setSize(1200,800))
 assert.equal(await page.evaluate(async host=>{try{await window.termdesk.rdp.connect({host,password:'',width:800,height:600});return false}catch{return true}},rdp),true)
 await page.evaluate(password=>window.termdesk.security.unlock(password),master)
 await page.locator('.security-gate').waitFor({state:'hidden'})
 await until(async()=>await pixel()==='33,66,99,255','RDP after unlock')
 await until(viewportFits,'resized viewport after unlock')
 await page.evaluate(async({host,password})=>{const entry=await window.termdesk.vault.save({name:'fixture',username:host.username,kind:'password',password});await window.termdesk.vault.bind(host,entry.id)},{host:sshHost,password:secret})
 // Open SSH without closing RDP; returning preserves the original RDP desktop.
 await page.getByRole('tab',{name:'主机库',exact:true}).click()
 await page.locator('.host-library-card').filter({hasText:'SSH fixture'}).dblclick()
 await until(async()=>await page.locator('.top-session-tab.online').count()===2,'SSH/RDP connected together')
 await until(async()=>(await page.locator('.xterm-screen').textContent()).includes('fixture-shell-ready'),'SSH terminal output')
 // Both real protocol sessions coexist; reconnect uses the same saved RDP binding.
 const stored=await page.evaluate(host=>window.termdesk.vault.forHost(host),rdp)
 assert.equal(stored.kind,'password')
 await application.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setSize(1250,820))
 await page.getByRole('tab',{name:/RDP fixture/}).click()
 await until(async()=>await pixel()==='33,66,99,255','RDP after SSH tab switch')
 await until(viewportFits,'fresh geometry after background resize')
 for(let cycle=0;cycle<12;cycle++){
  await page.getByRole('tab',{name:/SSH fixture/}).click()
  await page.getByRole('tab',{name:/RDP fixture/}).click()
  await until(async()=>await pixel()==='33,66,99,255','RDP repeated switch '+cycle)
 }
 await delay(8500)
 assert.equal(await page.locator('.top-session-tab.online').count(),2,'both sessions survive frame acknowledgement deadline')
 await page.getByRole('button',{name:'关闭 RDP fixture 标签',exact:true}).click()
 lines.close();peer.kill('SIGKILL');events.length=0
 const replay=join(dir,'replay');await mkdir(replay);await writeFile(config,JSON.stringify({directory:replay,key,cert,password:secret,timeoutSeconds:180}),{mode:0o600})
 peer=spawn(join(root,'prototypes/rdp/native/macos/.cache/fixture-server'),[config],{stdio:['pipe','pipe','pipe']});peer.stderr.on('data',()=>{});lines=createInterface({input:peer.stdout});lines.on('line',line=>{try{events.push(JSON.parse(line))}catch{}})
 fixturePort=(await until(()=>events.find(e=>e.type==='listening'),'reconnect fixture')).port
 await page.getByRole('tab',{name:'主机库',exact:true}).click()
 await page.locator('.host-library-card').filter({hasText:'RDP fixture'}).dblclick()
 await until(async()=>await page.locator('.top-session-tab.selected.online').count()===1,'saved RDP reconnect state')
 await until(async()=>await pixel()==='33,66,99,255','saved password reconnect')
 console.log('Checking window ownership')
 const sid=await application.evaluate(()=>globalThis.__fixtureRdp.filter(e=>e.state==='connected').at(-1).id)
 const secondWindow=application.waitForEvent('window')
 await page.evaluate(host=>window.termdesk.window.duplicate({...host,id:'unbound-copy'}),rdp)
 const secondary=await secondWindow;await secondary.locator('.rdp-connection-form').waitFor()
 assert.equal(await secondary.evaluate(async id=>{try{await window.termdesk.rdp.input({id,kind:'text',text:'isolated'});return false}catch{return true}},sid),true)
 await secondary.evaluate(id=>window.termdesk.rdp.close(id),sid)
 await until(async()=>await pixel()==='33,66,99,255','original survives foreign close')
 await secondary.close()
 console.log('Checking light/dark responsive form')
 const screenshots=join(root,'tests/integration/.generated');await mkdir(screenshots,{recursive:true})
 await page.getByRole('tab',{name:'主机库',exact:true}).click()
 for(const skin of ['Dark','Light']){
  await page.locator('.sidebar-bottom button').click()
  await page.getByRole('combobox',{name:'外观主题',exact:true}).click();await page.getByRole('option',{name:skin,exact:true}).click()
  await page.getByRole('tab',{name:'主机库',exact:true}).click()
  await page.getByRole('button',{name:'新增 Windows RDP',exact:true}).click()
  await page.getByRole('dialog',{name:'新增 Windows RDP',exact:true}).waitFor()
  assert.equal(await page.getByLabel('连接协议',{exact:true}).count(),0)
  for(const width of [375,768,1024,1440]){
   await page.setViewportSize({width,height:900})
   assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'page horizontal overflow')
   const formBox=await page.locator('#host-form-rdp').boundingBox();assert(formBox.width<width)
   await page.screenshot({path:join(screenshots,`rdp-${skin.endsWith('Light')?'light':'dark'}-${width}.png`)})
  }
  await page.getByRole('button',{name:'取消',exact:true}).click()
 }
 assert.deepEqual(errors,[])
 console.log('PASS: production protocol form, RDP/NLA/frame, encrypted password, lock/unlock, SSH tab coexistence and saved reconnect')
}catch(error){if(application){const page=await application.firstWindow().catch(()=>null);if(page){console.error('Fixture UI state:',(await page.locator('body').innerText()).slice(0,2000));console.error('Fixture geometry:',await page.evaluate(()=>({inner:[innerWidth,innerHeight],outer:[outerWidth,outerHeight],viewport:(()=>{const r=document.querySelector('.rdp-native-viewport')?.getBoundingClientRect();return r?{x:r.x,y:r.y,width:r.width,height:r.height}:null})()})),await application.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows().map(w=>({bounds:w.getBounds(),content:w.getContentSize()}))))}}console.error(error);throw error}finally{
 if(application)await Promise.race([application.close().catch(()=>{}),delay(4000).then(()=>{if(application.process().exitCode===null)application.process().kill('SIGKILL')})])
 lines?.close();peer?.kill('SIGKILL')
 for(const client of clients)client.end();ssh?.close();for(const socket of sockets)socket.destroy();proxy?.close()
 await rm(dir,{recursive:true,force:true})
}
