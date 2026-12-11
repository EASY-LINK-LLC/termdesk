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
const received=[];const events=[],errors=[]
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
  client.on('authentication',ctx=>{
   if(ctx.method!=='password'||ctx.password!==secret)return ctx.reject()
   // Keep the terminal behind the setup form long enough for xterm to pause rendering.
   setTimeout(()=>ctx.accept(),200)
  })
  client.on('ready',()=>client.on('session',accept=>{const session=accept();session.on('pty',accept=>accept?.());session.on('shell',accept=>{const stream=accept();stream.write('fixture-shell-ready\r\n');stream.on('data',data=>{received.push(data.toString());stream.write(data)})});session.on('exec',(accept,_reject,info)=>{const channel=accept();channel.write(info.command.includes('uname')?'Linux\n':'');channel.exit(0);channel.end()})}))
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

 await page.evaluate(async({host,password})=>{const e=await window.termdesk.vault.save({name:'fixture',username:host.username,kind:'password',password});await window.termdesk.vault.bind(host,e.id)},{host:sshHost,password:secret})
 for(let i=0;i<2;i++){
  await page.getByRole('tab',{name:'主机库',exact:true}).click()
  await page.locator('.host-library-card').filter({hasText:'SSH fixture'}).dblclick()
  await until(async()=>await page.locator('.top-session-tab.online').count()===i+1,'SSH sessions')
  const terminal=page.locator('.xterm:visible')
  await terminal.hover()
  await until(()=>terminal.evaluate(element=>{
   const screen=element.querySelector('.xterm-screen'),bar=element.querySelector('.scrollbar.vertical')
   return screen?.clientHeight>0&&bar?.clientHeight===screen.clientHeight&&bar.classList.contains('invisible')
  }),'short login output fits without a scrollbar')
 }
 const tabs=page.locator('.top-session-name')
 for(let i=0;i<12;i++){
  await tabs.nth(i%2).click()
  const focus=await page.evaluate(()=>document.activeElement?.className)
  const n=received.length
  await page.keyboard.type('q')
  await delay(100)
  assert.equal(received.slice(n).join(''),'q','first character '+i+' focus='+focus)
 }
 for(let i=0;i<12;i++){
  await tabs.nth(0).click()
  await page.keyboard.press('Control+Tab')
  const n=received.length
  await page.keyboard.type('x')
  await delay(100)
  assert.equal(received.slice(n).join(''),'x','first character after keyboard switch '+i)
 }
 console.log('PASS SSH first characters: 12 mouse and 12 keyboard switches')
}catch(error){if(application){const page=await application.firstWindow().catch(()=>null);if(page){console.error('Fixture UI state:',(await page.locator('body').innerText()).slice(0,2000));console.error('Fixture geometry:',await page.evaluate(()=>({inner:[innerWidth,innerHeight],outer:[outerWidth,outerHeight],viewport:(()=>{const r=document.querySelector('.rdp-native-viewport')?.getBoundingClientRect();return r?{x:r.x,y:r.y,width:r.width,height:r.height}:null})()})),await application.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows().map(w=>({bounds:w.getBounds(),content:w.getContentSize()}))))}}console.error(error);throw error}finally{
 if(application)await Promise.race([application.close().catch(()=>{}),delay(4000).then(()=>{if(application.process().exitCode===null)application.process().kill('SIGKILL')})])
 lines?.close();peer?.kill('SIGKILL')
 for(const client of clients)client.end();ssh?.close();for(const socket of sockets)socket.destroy();proxy?.close()
 await rm(dir,{recursive:true,force:true})
}
