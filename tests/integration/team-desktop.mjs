// Real desktop (built main, sandboxed preload, Vue and xterm) with a disposable
// profile and the isolated Go lab. Only the authenticators are software fixtures.
import assert from 'node:assert/strict'
import {armTeamKey} from './team-login-modules.mjs'
import {createHash,randomUUID,X509Certificate} from 'node:crypto'
import {once} from 'node:events'
import ssh2 from 'ssh2'
import {mkdtempSync,rmSync,writeFileSync,readFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {setTimeout as delay} from 'node:timers/promises'
import electron from 'electron'

async function until(check,label){
  for(let i=0;i<100;i++){if(await check())return;await delay(100)}
  throw Error('timeout: '+label)
}

// After shutting down the team gateway, exercise the ordinary SSH IPC on a
// different, ephemeral loopback endpoint. Never read a saved host or account.
async function personalSession(app,page){
  const {Server,utils}=ssh2
  const privateKey=utils.generateKeyPairSync('ed25519').private
  const pin='SHA256:'+createHash('sha256').update(utils.parseKey(privateKey).getPublicSSH()).digest('base64').replace(/=+$/,'')
  const password=randomUUID()
  const clients=new Set()
  let input='',ready=false
  const server=new Server({hostKeys:[privateKey]},client=>{
    clients.add(client)
    client.on('close',()=>clients.delete(client))
    client.on('error',()=>{})
    client.on('authentication',ctx=>{
      if(ctx.method==='password'&&ctx.username==='personal'&&ctx.password===password)ctx.accept()
      else ctx.reject()
    })
    client.on('ready',()=>client.on('session',accept=>{
      const session=accept()
      session.on('pty',allow=>allow?.())
      session.on('shell',allow=>{
        const channel=allow()
        channel.on('data',data=>{input+=data.toString()})
        ready=true
      })
    }))
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  try{
    const host={id:'personal',name:'personal',protocol:'ssh',username:'personal',auth:'password',
      port:server.address().port,address:'127.0.0.1',tags:[],group:'',favorite:false,note:''}
    await app.evaluate(({dialog},pin)=>{
      dialog.showMessageBox=async(_window,options)=>{
        if(options.title!=='确认服务器身份'||!options.detail.includes(pin))throw Error('unexpected personal endpoint')
        return {response:1,checkboxChecked:false}
      }
    },pin)
    const id=await page.evaluate(host=>window.termdesk.ssh.create(host),host)
    await page.evaluate(({id,password})=>window.termdesk.ssh.connect(id,{password}),{id,password})
    await until(()=>ready,'personal session')
    await page.evaluate(id=>window.termdesk.ssh.write(id,'personal-test'),id)
    await until(()=>input.includes('personal-test'),'personal input')
    await page.evaluate(id=>window.termdesk.ssh.close(id),id)
    console.log('PASS personal IPC and independent SSH transport with the team gateway stopped')
  }finally{
    for(const client of clients)client.end()
    server.close()
  }
}

export async function desktop(lab,admin,review,audit,asset,account,authenticator,plans){
  assert(/^https:\/\/localhost:\d+\/[0-9a-f]{32}$/.test(lab.address))
  assert.equal(lab.gateway.target.address,'127.0.0.1')
  const {_electron}=await import(pathToFileURL(resolve(process.argv[4])))
  const profile=mkdtempSync(join(tmpdir(),'termdesk-team-'))
  const root=resolve(import.meta.dirname,'../..')
  let app
  try{
    const launcher=join(profile,'launch.cjs')
    // Track TCP destination ports only. Do not alter the SSH protocol or connect result.
    writeFileSync(launcher,`
      const {app}=require('electron')
      app.setPath('userData',${JSON.stringify(profile)})
      app.setAppPath(${JSON.stringify(root)})
      const socket=require('node:net').Socket.prototype,connect=socket.connect
      global.testPorts=[]
      socket.connect=function(...args){
        const opt=Array.isArray(args[0])?args[0][0]:args[0]
        const port=Number(opt?.port||opt)
        if(port>0)global.testPorts.push(port)
        return connect.apply(this,args)
      }
      import(${JSON.stringify(pathToFileURL(join(root,'out/main/index.js')).href)})
    `)
    const env={...process.env,HOME:profile,CFFIXED_USER_HOME:profile}
    for(const name of Object.keys(env))if(name.startsWith('OPSDESK_'))delete env[name]
    delete env.ELECTRON_RENDERER_URL
    delete env.ELECTRON_RUN_AS_NODE
    app=await _electron.launch({executablePath:electron,env,args:['--user-data-dir='+profile,
      '--use-mock-keychain',launcher]})
    const page=await app.firstWindow()
    page.setDefaultTimeout(12000)
    const errors=[]
    page.on('pageerror',e=>errors.push(e.name))
    const button=name=>page.getByRole('button',{name,exact:true})
    const fill=(label,value)=>page.getByLabel(label,{exact:true}).fill(value)
    assert.equal(await app.evaluate(({app})=>app.getPath('userData')),profile)
    await button('使用主密码创建').click()
    const pass=randomUUID()
    await fill('主密码',pass)
    await fill('确认主密码',pass)
    await button('设置并进入').click()
    await page.getByRole('tab',{name:'主机库',exact:true}).waitFor()
    const before=await page.evaluate(()=>window.termdesk.snapshot())
    await button('团队工作区').click()
    await button('添加工作区').click()
    await app.evaluate(({dialog},fingerprint)=>{
      dialog.showMessageBox=async(_window,options)=>{
        if(!options.detail.includes(fingerprint))throw Error('unexpected HTTPS certificate')
        return {response:1,checkboxChecked:false}
      }
    },new X509Certificate(readFileSync(lab.cert)).fingerprint256)
    await fill('OpsDesk Server',lab.address)
    await button('继续登录').click()
    await app.evaluate(armTeamKey,lab.keys.ssh.credential)
    await button('使用 YubiKey 登录').click()
    await page.locator('.asset').filter({hasText:'web-01'}).waitFor()
    assert.equal(await page.getByRole('navigation',{name:'主机分组'}).count(),0)
    assert.equal(await page.getByLabel('切换组织').count(),0)
    assert.equal(await page.locator('.team-head [role=combobox]').count(),0)
    const pin=await lab.gateway.start({api:admin},asset,account)
    await button('刷新团队数据').click()
    await button('连接').waitFor()
    assert.equal(await page.getByLabel('网关地址').count(),0)
    assert.equal(await button('申请复核').count(),0)
    if(process.env.TERMDESK_TEAM_PREVIEW)await page.screenshot({path:process.env.TERMDESK_TEAM_PREVIEW,scale:'css'})
    await button('连接').click()
    await page.locator('.team-console .xterm').waitFor()
    await page.locator('.team-state').waitFor({state:'hidden'})
    const sessions=async()=> (await audit('/sessions?asset_id='+asset.asset_id)).items
    await until(async()=>(await sessions()).some(s=>s.state==='active'),'active session')
    const session=(await sessions()).find(s=>s.state==='active')
    const teamTab=page.getByRole('tab',{name:/团队 · .*web-01/})
    assert.equal(await teamTab.getAttribute('aria-selected'),'true')
    assert.equal(await page.locator('.top-tabs .team-source').textContent(),'团队')
    await page.getByRole('tab',{name:'主机库',exact:true}).click()
    await button('授权主机').waitFor()
    await teamTab.click()
    assert.equal((await sessions()).filter(s=>s.state==='active')[0]?.session_id,session.session_id)
    const screen=page.locator('.team-console .xterm-helper-textarea')
    await screen.focus()
    await page.keyboard.type('opsdesk-test')
    await page.keyboard.press('Control+j')
    await page.keyboard.press('Escape')
    await page.locator('.team-console .xterm-rows').filter({hasText:'echo:opsdesk-test'}).waitFor()
    await button('关闭团队终端').click()
    await until(async()=>(await sessions()).some(s=>s.session_id===session.session_id&&s.state==='closed'),'session closed')
    const replay=await audit('/sessions/'+session.session_id+'/replay')
    assert(replay.complete)
    assert(Buffer.concat(replay.frames.map(f=>Buffer.from(f.data,'base64'))).includes('echo:opsdesk-test'))
    await lab.gateway.offline()
    await button('连接').click()
    await button('重新连接').waitFor()
    await button('重新连接').click()
    await button('重新连接').waitFor()
    const ports=await app.evaluate(()=>global.testPorts)
    assert(ports.includes(pin.port))
    assert(!ports.includes(lab.gateway.target.port))
    await page.getByRole('tab',{name:'主机库',exact:true}).click()
    await button('退出团队').click()
    await teamTab.waitFor({state:'detached'})
    await button('继续登录').waitFor()
    assert.equal(await page.locator('.team-console').count(),0)
    assert(await page.evaluate(()=>window.termdesk.team.refresh().then(()=>false,()=>true)))
    await page.getByRole('tab',{name:'主机库',exact:true}).click()
    assert.deepEqual(await page.evaluate(()=>window.termdesk.snapshot()),before)
    await button('锁定工作区').click()
    await page.locator('.security-gate').waitFor()
    assert(await page.evaluate(()=>window.termdesk.team.login('https://localhost').then(()=>false,()=>true)))
    await page.getByLabel('主密码',{exact:true}).fill(pass)
    await button('解锁').click()
    await page.locator('.security-gate').waitFor({state:'hidden'})
    await button('团队工作区').click()
    await button('进入工作区').waitFor()
    assert.deepEqual((await page.evaluate(()=>window.termdesk.snapshot())).data,before.data)
    await page.getByRole('tab',{name:'主机库',exact:true}).click()
    await personalSession(app,page)
    if(plans)await plans({page,app,audit})
    assert.deepEqual(errors,[])
    console.log('PASS built TermDesk: WebAuthn, grant, direct ticket, session key proof, SSH terminal echo, replay, gateway outage with no direct TCP, logout, personal isolation')
  }finally{
    await app?.close()
    rmSync(profile,{recursive:true,force:true,maxRetries:5})
  }
}
