// Desktop UI integration. Temporary HTTPS identity and ticket responses feed
// the actual packaged code path. A Go gateway and independent issuer perform
// ephemeral-key proof, SSH commands, filesystem actions and adapter traffic.
// Brokered mode uses a disposable local PostgreSQL schema and the Go server's
// actual grant and ticket rows, tied to this UI login's public key.
// No production mode, real profile, YubiKey, user credential, DB or host.
import assert from 'node:assert/strict'
import {execFileSync,spawn} from 'node:child_process'
import {randomBytes,randomUUID,X509Certificate} from 'node:crypto'
import {once} from 'node:events'
import {chmodSync,existsSync,mkdtempSync,readdirSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs'
import {request} from 'node:http'
import {createServer} from 'node:https'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {setTimeout as delay} from 'node:timers/promises'
import electron from 'electron'

const root=resolve(import.meta.dirname,'../..')
const local=process.env.TERMDESK_TEAM_LOCAL_BUILD
if(local&&!/^\d+\.\d+\.\d+-local-\d+$/.test(local))throw Error('Expected local build directory name')
const bundled=local?join(root,process.platform==='darwin'?'release/mac':'release/win',local,
  process.platform==='darwin'?'mac-arm64/TermDesk.app/Contents/MacOS/TermDesk':'win-unpacked/TermDesk.exe'):undefined
if(bundled&&(!existsSync(bundled)||realpathSync(bundled)!==bundled))throw Error('Expected local installed image')
const loginOnly=process.argv.includes('--login-only')
const teamPassword=randomUUID()
let webPages=0,cancelledBindings=0
let passwordRequests=0,assetRequests=0,expireSession=false
const live=process.env.OPSDESK_DESKTOP_LIVE_RDP==='1'
const brokered=process.env.OPSDESK_DESKTOP_BROKERED==='1'
const orgID=brokered?'org1':'lab',userID=brokered?'ops1':'operator',deviceID=brokered?'device1':'ephemeral-device'
function brokerEnv(){
  const suite=process.env.OPSDESK_QA_SUITE
  assert(/^desktop-mvp-[a-z0-9-]{1,20}$/.test(suite),'dedicated desktop test suite required')
  const file=resolve(root,'../.codex/dev/test-db',suite,'env.sh')
  assert.equal(realpathSync(file),file)
  const source=readFileSync(file,'utf8').trim()
  assert(/^export TEST_DATABASE_URL=postgres:\/\/opsdesk_test:[0-9a-f]{64}@127\.0\.0\.1:\d+\/opsdesk_test\?sslmode=disable$/.test(source),'invalid loopback desktop test database')
  return {OPSDESK_DEPLOYMENT_LAB:'1',OPSDESK_DESKTOP_BRIDGE:'1',TEST_DATABASE_URL:source.split('TEST_DATABASE_URL=')[1]}
}
const redirects=process.env.OPSDESK_DESKTOP_REDIRECTS==='1'
const drive=live&&redirects?join(process.env.OPSDESK_LAB_RDP_DIR,'drive'):undefined
if(drive)assert.equal(readdirSync(drive).length,0,'use only an empty, isolated drive fixture')
const {_electron}=await import(pathToFileURL(resolve(!loginOnly&&process.argv[2]||join(root,'../server/web/node_modules/playwright/index.mjs'))))
const temp=realpathSync(mkdtempSync(join(tmpdir(),'td-actions-')))
const profile=mkdtempSync(join(temp,'desktop-')),lab=mkdtempSync(join(temp,'gateway-'))
chmodSync(lab,0o700)
const uploadName='isolated-'+randomUUID()+'.bin'
const source=join(temp,uploadName),destination=join(temp,'download.bin')
const gateway=join(temp,process.platform==='win32'?'gateway.test.exe':'gateway.test')
const file=join(lab,'fixture.json')
const actions=['sftp.upload','sftp.list','sftp.download','sftp.rename','sftp.delete','ssh.exec','rdp.connect']
const utc=at=>new Date(at).toISOString().split('.')[0]+'Z'
const now=()=>utc(Date.now()+600000)
const entry='/'+randomBytes(16).toString('hex')
const cookie=randomUUID(),instance=randomBytes(16).toString('hex')
const serverInfo={instance,enabled:false,protocol:'Noise_NK_25519_ChaChaPoly_SHA256'}
const content=randomBytes(102487)
writeFileSync(source,content,{flag:'wx',mode:0o600})
let app,processHandle,finished,sessions,publicKey,server,management,broker
let managementRequests=0,role='member',issued=0,action='',stage='initialize',consoleErrors=[]
const id=randomBytes(16).toString('hex')
const plan={plan_id:id,org_id:orgID,user_id:userID,state:'awaiting_operator',action:'mode.open',purpose:'mode.open',mode:'full',dual:true,
  stop_on_failure:true,operator_key:'',reviewer_key:'',reviewer_id:'',sign_before:now(),not_before:utc(Date.now()),
  expires_at:now(),batch_size:1,reason:'隔离演练',targets:[{task_id:id,asset_id:'isolated',authorization_id:id,batch:0,
  target:'临时测试机',impact:'',state:'challenged',reason_code:'',asset_revision:1,policy_version:1,resource_id:'',version:'',base_revision:'',digest:'',preflight:''}]}

function certificate(name,purpose){
  const key=join(temp,name+'.key'),cert=join(temp,name+'.pem')
  execFileSync('openssl',['req','-x509','-nodes','-newkey','ec','-pkeyopt','ec_paramgen_curve:prime256v1',
    '-days','1','-subj','/CN='+name,'-addext','basicConstraints=critical,CA:FALSE','-addext','subjectAltName=IP:127.0.0.1',
    '-addext','keyUsage=critical,digitalSignature','-addext','extendedKeyUsage='+purpose,'-keyout',key,'-out',cert],{stdio:'ignore'})
  chmodSync(key,0o600)
  return {key:readFileSync(key),cert:readFileSync(cert)}
}
async function startGateway(sshKey){
  if(!brokered){
    assert.equal(Buffer.from(sshKey,'base64').length,32)
    publicKey=sshKey
  }
  const test=brokered?'TestDesktopBrokeredFixture':'TestDesktopProtocolFixture'
  const options=brokered?brokerEnv():{OPSDESK_DESKTOP_PUBLIC:publicKey}
  const env={...process.env}
  for(const name of Object.keys(env))if(name.startsWith('OPSDESK_')||name==='TEST_DATABASE_URL')delete env[name]
  if(live)for(const name of ['OPSDESK_DESKTOP_LIVE_RDP','OPSDESK_LAB_GUACD','OPSDESK_LAB_RDP_DIR'])env[name]=process.env[name]
  if(redirects)env.OPSDESK_DESKTOP_REDIRECTS='1'
  processHandle=spawn(gateway,['-test.run=^'+test+'$','-test.timeout=170s'],{
    stdio:'inherit',cwd:brokered?resolve(root,'../server/internal/gateway'):lab,
    env:{...env,...options,OPSDESK_FIXTURE:file}})
  finished=once(processHandle,'exit')
  for(let i=0;i<(brokered?1125:200)&&!existsSync(file)&&processHandle.exitCode===null;i++)await delay(40)
  assert(existsSync(file),'isolated gateway not ready')
  const bundle=JSON.parse(readFileSync(file,'utf8'))
  if(brokered){
    assert(/^http:\/\/127\.0\.0\.1:\d{1,5}\/[0-9a-f]{32}$/.test(bundle.bridge))
    assert.equal(bundle.gateway_host,'127.0.0.1')
    broker=bundle
    return
  }
  sessions=bundle.sessions
  for(const a of actions){
    assert.equal(sessions[a].gateway_host,'127.0.0.1')
    assert.equal(sessions[a].credential_proof,true)
    assert(!sessions[a].private_key)
  }
}
// Only these two routes can reach the isolated authenticated test actor.
// Never relay login cookies, other headers, redirects or any non-loopback URL.
async function exchange(path,data){
  const method=data===undefined?'GET':'POST'
  assert((method==='GET'?['/assets']:['/session-tickets']).includes(path))
  const response=await new Promise((resolve,reject)=>{
    const r=request(broker.bridge+path,{method,agent:false,headers:{'Content-Type':'application/json'},
      signal:AbortSignal.timeout(12000)},resolve)
    r.on('error',reject)
    r.end(data)
  })
  let text=''
  response.setEncoding('utf8')
  for await(const c of response)text+=c
  assert.equal(response.statusCode,200)
  const value=JSON.parse(text)
  if(path==='/session-tickets'){
    assert(value.credential_proof===true&&value.action===action)
    issued++
  }
  return value
}
async function reply(req,res){
  const send=(body,status=200)=>{
    res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'})
    res.end(JSON.stringify(body))
  }
  const path=req.url.slice((entry+'/api/v1').length)
  if(req.url===entry+'/')webPages++
  if(!req.url.startsWith(entry+'/api/v1/'))return send({},404)
  if(path==='/desktop/info')return send(serverInfo)
  if(path==='/auth/policy')return send({initialized:true,mode:'account',piv_ready:true})
  if(path==='/auth/piv/cancel-upgrade'){cancelledBindings++;return send({cancelled:true})}
  if(path==='/auth/password'){
    passwordRequests++
    let body=''
    for await(const chunk of req)body+=chunk
    const {user_id,password}=JSON.parse(body)
    if(user_id!==(role==='member'?userID:'reviewer')||req.headers['x-opsdesk-client']!=='desktop')return send({},403)
    if(password==='enroll')return send({binding_required:true},202)
    if(password!==teamPassword)return send({},403)
    res.setHeader('Set-Cookie','__Host-opsdesk='+cookie+'; Path=/; Secure; HttpOnly; SameSite=Strict')
    return send({})
  }
  if(req.headers.cookie!=='__Host-opsdesk='+cookie)return send({},401)
  if(req.headers['x-organization-id']!==undefined)return send({},403)
  if(path==='/me'&&expireSession)return send({},401)
  if(path==='/me')return send({user_id:role==='member'?userID:'reviewer',device_id:deviceID,role,can_sign:true,auth_mode:'password',
    instance_id:instance,org_id:orgID,name:role==='member'?'临时运维':'临时复核',expires_at:now()})
  if(path==='/auth/logout')return send({})
  if(path==='/assets')assetRequests++
  if(broker&&['/assets'].includes(path))return send(await exchange(path))
  if(path==='/assets')return send({items:[{asset_id:'isolated',name:'临时测试机',gateway_id:'gw1',gateway_status:'online',
    enabled:true,access_grant_id:'g1',access_until:now(),accounts:[{protocol:'ssh',supports_commands:true,account_id:'deployer',username:'deployer'},{protocol:'rdp',account_id:'viewer',username:'viewer'}]}]})
  if(path==='/operations/plans')return send({items:[plan]})
  if(path==='/operations/plans/'+id)return send({...plan,payload:'e30='})
  if(path==='/operations/plans/'+id+'/close'){
    plan.state='cancelled'
    return send(plan)
  }
  let data=''
  for await(const chunk of req)data+=chunk
  const v=data?JSON.parse(data):{}
  if(path==='/session-tickets'){
    assert(!('approval_id' in v||'purpose' in v))
    if(broker)return send(await exchange(path,data))
    if(v.grant_id!=='g1'||v.asset_id!=='isolated'||v.account_id!==(action==='rdp.connect'?'viewer':'deployer')||
      v.action!==action||v.device_id!==deviceID)return send({},403)
    if(!sessions)await startGateway(v.ssh_key)
    if(publicKey!==v.ssh_key)return send({},403)
    issued++
    return send(sessions[action])
  }
  return send({},404)
}

desktopChecks:try{
  const leaf=certificate('local-team','serverAuth')
  const client=certificate('management-device','clientAuth')
  const pin=new X509Certificate(leaf.cert).fingerprint256
  const clientPin=new X509Certificate(client.cert).fingerprint256
  management=createServer({...leaf,ca:client.cert,requestCert:true,rejectUnauthorized:true,minVersion:'TLSv1.3'},(req,res)=>{
    if(req.socket.authorized&&req.socket.getPeerCertificate().fingerprint256===clientPin&&req.url===entry+'/api/v1/desktop/info')managementRequests++
    res.end(JSON.stringify(serverInfo))
  })
  server=createServer(leaf,(req,res)=>void reply(req,res).catch(()=>{res.writeHead(500);res.end()}))
  for(const srv of [management,server]){srv.listen(0,'127.0.0.1');await once(srv,'listening')}
  const url=srv=>'https://127.0.0.1:'+srv.address().port+entry
  const launcher=join(profile,'launch.cjs')
  writeFileSync(launcher,[
    "const {app}=require('electron')",
    "app.setPath('userData',"+JSON.stringify(profile)+")",
    "app.setAppPath("+JSON.stringify(root)+")",
    "import("+JSON.stringify(pathToFileURL(join(root,'out/main/index.js')).href)+")"
  ].join('\n'))
  const env={...process.env,HOME:profile,CFFIXED_USER_HOME:profile}
  for(const name of Object.keys(env))if(name.startsWith('OPSDESK_')||name.startsWith('TERMDESK_TEAM_'))delete env[name]
  delete env.ELECTRON_RENDERER_URL
  delete env.ELECTRON_RUN_AS_NODE
  delete env.TEST_DATABASE_URL
  const launched=performance.now()
  app=await _electron.launch({executablePath:bundled||electron,env,args:['--user-data-dir='+profile,'--use-mock-keychain',...(bundled?[]:[launcher])]})
  assert.equal(await app.evaluate(({app})=>app.getPath('userData')),profile)
  if(bundled){
    assert.equal(await app.evaluate(({app})=>app.isPackaged),true)
    console.log('PASS launched local package with temporary user data')
  }
  const page=await app.firstWindow()
  page.setDefaultTimeout(8500)
  page.on('pageerror',e=>consoleErrors.push(e.name))
  const button=name=>page.getByRole('button',{name,exact:true})
  const metrics=async label=>{
    if(process.env.TERMDESK_TEAM_METRICS!=='1')return
    const sample=await app.evaluate(async({app})=>{
      const cpu=process.cpuUsage(),start=Date.now()
      await new Promise(resolve=>setTimeout(resolve,1000))
      const used=process.cpuUsage(cpu)
      return {processes:app.getAppMetrics().length,mainRSS_MiB:Math.round(process.memoryUsage().rss/1048576),
        mainCPU_ms:Math.round((used.user+used.system)/1000),sample_ms:Date.now()-start}
    })
    console.log('METRIC '+label+' '+JSON.stringify(sample))
  }
  const fill=(label,value)=>page.getByLabel(label,{exact:true}).fill(value)
  const snap=async name=>{
    if(process.env.TERMDESK_TEAM_SCREENS)await page.screenshot({path:join(process.env.TERMDESK_TEAM_SCREENS,name+'.png'),scale:'css'})
  }
  const width=async()=>{
    const ok=await page.locator('.team-page').evaluate(el=>el.scrollWidth<=el.clientWidth+1&&[...el.querySelectorAll('.team-body,.team-files,.team-signing,.authorizations,.team-rdp')].every(b=>b.scrollWidth<=b.clientWidth+1))
    assert(ok,'team page has horizontal overflow')
  }
  const tip=async text=>{
    const locator=page.locator('.operation-tip').filter({hasText:text})
    await locator.waitFor({timeout:live&&text==='已提交桌面文件'?35000:8500})
    const centered=await locator.evaluate(el=>{
      const r=el.closest('.tips-stack').getBoundingClientRect()
      return Math.abs(r.x+r.width/2-innerWidth/2)<2&&Math.abs(r.y+r.height/2-innerHeight/2)<2
    })
    assert(centered,'feedback must stay centered')
    await locator.click()
  }
  const login=async()=>{
    await fill('OpsDesk Server',url(server))
    await button('继续登录').click()
    await fill('登录账号',role==='member'?userID:'reviewer')
    await fill('密码',teamPassword)
    await button('登录').click()
    await tip('已登录团队工作区')
    assert.equal(webPages,0)
    assert.equal(app.windows().length,1)
    await button('高级授权中心').waitFor()
  }
  await button('使用主密码创建').waitFor()
  if(process.env.TERMDESK_TEAM_METRICS==='1')console.log('METRIC startup_to_setup_ms '+Math.round(performance.now()-launched))
  await button('使用主密码创建').click()
  const pass=randomUUID()
  await fill('主密码',pass)
  await fill('确认主密码',pass)
  await button('设置并进入').click()
  await page.getByRole('tab',{name:'主机库'}).waitFor()
  const before=await page.evaluate(()=>window.termdesk.snapshot())
  await button('团队工作区').click()
  await page.getByRole('navigation',{name:'主导航'}).waitFor()
  await page.locator('.team-page .library-toolbar').getByRole('button',{name:'添加工作区'}).click()
  await app.evaluate(({dialog},v)=>{
    dialog.showMessageBox=async(_parent,opt)=>{
      if((opt.detail||'').includes(v.pin))return {response:1}
      if(opt.message.includes('远端文件')&&opt.detail.includes('/desktop-'))return {response:1}
      return {response:0}
    }
    dialog.showOpenDialog=async(_parent,opt)=>{
      if(opt.title.includes('证书'))return {canceled:false,filePaths:[v.cert]}
      if(opt.title.includes('私钥'))return {canceled:false,filePaths:[v.key]}
      if(opt.title.includes('/desktop-upload.bin'))return {canceled:false,filePaths:[v.source]}
      return {canceled:true,filePaths:[]}
    }
    dialog.showSaveDialog=async(_parent,opt)=>{
      if(opt.defaultPath==='desktop-upload.bin')return {canceled:false,filePath:v.destination}
      if(opt.defaultPath==='fixture-file.txt')return {canceled:false,filePath:v.text}
      if(opt.defaultPath==='fixture-print.pdf')return {canceled:false,filePath:v.pdf}
      return {canceled:true}
    }
  },{pin,cert:join(temp,'management-device.pem'),key:join(temp,'management-device.key'),source,destination,text:join(temp,'sample.txt'),pdf:join(temp,'sample.pdf')})
  if(loginOnly){
    stage='add workspace dialog'
    await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setSize(900,610))
    const addDialog=page.getByRole('dialog',{name:'添加工作区'})
    const serverInput=addDialog.getByLabel('OpsDesk Server',{exact:true})
    await addDialog.waitFor()
    assert(await page.locator('.team-page .profiles').isVisible())
    assert(await button('继续登录').isDisabled())
    await snap('add-workspace')
    for(const dismiss of ['取消','Escape','关闭弹窗']){
      await serverInput.fill('https://example.invalid/')
      if(dismiss==='Escape')await page.keyboard.press('Escape')
      else await button(dismiss).click()
      await addDialog.waitFor({state:'hidden'})
      await button('添加工作区').click()
      assert.equal(await serverInput.inputValue(),'')
    }
    await serverInput.fill(url(server))
    await serverInput.press('Enter')
    await addDialog.getByLabel('登录账号',{exact:true}).waitFor()
    await button('关闭弹窗').click()
    await addDialog.waitFor({state:'hidden'})
    await button('添加工作区').click()
    assert.equal(await serverInput.inputValue(),'')
    await fill('OpsDesk Server',url(server))
    await button('继续登录').click()
    await addDialog.getByRole('button',{name:'使用 PIV 证书登录'}).waitFor()
    assert(await addDialog.evaluate(el=>el.scrollWidth<=el.clientWidth && el.getBoundingClientRect().bottom<=innerHeight))
    await width()
    await snap('login')
    await fill('登录账号',userID)
    await fill('密码','wrong')
    await button('登录').click()
    await tip('账号或密码错误')
    assert(await addDialog.isVisible())
    assert.equal(await page.getByLabel('密码',{exact:true}).inputValue(),'')
    await fill('密码','enroll')
    await button('登录').click()
    await button('绑定 9A 并停用密码').waitFor()
    assert.equal(await page.evaluate(()=>window.termdesk.team.refresh().then(()=>true,()=>false)),false)
    await button('更换服务器').click()
    await button('继续登录').click()
    assert.equal(await page.getByLabel('密码',{exact:true}).inputValue(),'')
    assert.equal(await page.getByLabel('登录账号',{exact:true}).inputValue(),'')
    await button('更换服务器').click()
    await login()
    assert.equal(await addDialog.count(),0)
    assert.equal(cancelledBindings,1)
    await button('刷新团队数据').click()
    await button('退出团队').click()
    await tip('已退出团队')
    await button('进入工作区').waitFor()
    const {items:saved,hasSession}=await page.evaluate(()=>window.termdesk.team.profiles())
    assert.equal(hasSession,false)
    assert.equal(saved.length,1)
    assert.equal(saved[0].hasPassword,true)
    assert(!JSON.stringify(saved).includes(teamPassword))
    await button('更新密码').click()
    const savedLogin=page.getByRole('dialog',{name:'登录团队工作区'})
    await savedLogin.waitFor()
    assert(await savedLogin.getByLabel('登录账号',{exact:true}).evaluate(el=>el.readOnly))
    await savedLogin.getByLabel('密码',{exact:true}).fill('temporary-draft')
    await page.keyboard.press('Escape')
    await savedLogin.waitFor({state:'hidden'})
    await button('更新密码').click()
    assert.equal(await savedLogin.getByLabel('密码',{exact:true}).inputValue(),'')
    await button('返回工作区列表').click()
    await savedLogin.waitFor({state:'hidden'})
    // Leave the renderer on the list with a live session owned by the main process.
    const enterInMain=()=>page.evaluate(id=>window.termdesk.team.enterProfile(id),saved[0].id)
    await enterInMain()
    await button('刷新工作区').click()
    await button('退出当前团队').waitFor()
    const previousPasswords=passwordRequests,previousAssets=assetRequests
    await button('进入工作区').click()
    await tip('已重新打开工作区')
    assert.equal(passwordRequests,previousPasswords)
    assert.equal(assetRequests,previousAssets+1)
    await button('切换工作区').click()
    await button('进入工作区').waitFor()
    await enterInMain()
    expireSession=true
    await button('进入工作区').click()
    await tip('团队登录已过期')
    expireSession=false
    assert.equal((await page.evaluate(()=>window.termdesk.team.profiles())).hasSession,false)
    await button('进入工作区').click()
    await tip('已登录团队工作区')
    await button('切换工作区').click()
    await button('添加工作区').click()
    assert.equal(await page.getByLabel('OpsDesk Server',{exact:true}).inputValue(),'')
    assert.deepEqual(consoleErrors,[])
    console.log('PASS workspace dialog, cancel, retry, binding, server change, centered feedback, no web login, refresh and logout')
    break desktopChecks
  }
  stage='workspace login'
  assert.equal(await button('离线应急签署与 9C 登记').count(),0)
  assert.equal(await page.getByRole('checkbox',{name:/管理设备证书|保存工作区|记住密码/}).count(),0)
  stage='operation center'
  await login()
  stage='device identity'
  await page.evaluate(expected=>{
    window.deviceCopied=false
    Object.defineProperty(navigator,'clipboard',{configurable:true,value:{
      writeText:async value=>{
        if(window.deviceCopied)throw Error()
        window.deviceCopied=value===expected
      }
    }})
  },deviceID)
  await button('复制登录设备 ID').click()
  await tip('已复制本次登录的设备 ID')
  assert(await page.evaluate(()=>window.deviceCopied))
  await button('复制登录设备 ID').click()
  await tip('无法复制设备 ID')
  console.log('PASS explicit login device ID copy and clipboard denial use centered tips')
  stage='single roster'
  assert.equal(await page.getByLabel('切换组织').count(),0)
  assert.equal(await page.locator('.team-head [role=combobox]').count(),0)
  await fill('搜索授权主机','deployer')
  await button('刷新团队数据').click()
  await page.getByRole('button',{name:'刷新团队数据',disabled:false}).waitFor()
  assert.equal(await page.getByLabel('搜索授权主机').inputValue(),'deployer')
  await fill('搜索授权主机','')
  await width()
  await snap('roster')
  console.log('PASS authorized hosts open directly and refresh preserves the host search without a selector')
  stage='operation center'
  await button('高级授权中心').click()
  await button('目标和签署钥匙').click()
  await metrics('authorization')
  assert(await page.locator('.plan-details').evaluate(e=>e.clientWidth>e.parentElement.clientWidth*0.75))
  await width()
  await snap('authorization')
  assert.equal(await page.locator('.authorizations .original').count(),0)
  Object.assign(plan,{purpose:'operation.execute',action:'kernel.upgrade'})
  await button('刷新计划').click()
  const guidance=page.locator('.authorizations .original')
  await guidance.waitFor()
  assert.match(await guidance.innerText(),/升级与重启分别保存/)
  assert.match(await guidance.innerText(),/Web「主机运维」.*「保存核验原文」/)
  await width()
  await snap('original-hint')
  plan.action='os.patch'
  await button('刷新计划').click()
  await page.locator('.authorizations h2').filter({hasText:'安全补丁'}).waitFor()
  assert.equal(await guidance.count(),0)
  Object.assign(plan,{purpose:'mode.open',action:'mode.open'})
  await button('刷新计划').click()
  console.log('PASS original manifest guidance for kernel upgrade, excluded patches and mode opening')
  await button('核对并开启模式').click()
  await tip('签署原文与运维计划不一致')
  await button('关闭模式').click()
  await button('确认关闭模式').click()
  await tip('已提交关闭模式请求')
  assert.equal(plan.state,'cancelled')
  await button('授权主机').click()
  await page.locator('.asset').waitFor()
  assert.equal(await page.locator('.asset').count(),1)
  await width()
  stage='gateway build'
  execFileSync('go',['test','-tags','opsdesk_lab','-c','-o',gateway,'./internal/gateway'],{cwd:resolve(root,'../server'),stdio:'inherit'})
  if(brokered){
    stage='database-backed gateway'
    await startGateway()
    await button('刷新团队数据').click()
    console.log('PASS switched to live Server grant and ticket handlers with isolated database')
  }
  const start=async (op,label)=>{
    stage=action=op
    const rows=page.locator('.asset')
    await rows.first().waitFor()
    const desktop=op==='rdp.connect'
    await (desktop?rows.last():rows.first()).click()
    await page.getByRole('combobox',{name:'登录账号'}).click()
    await page.getByRole('option',{name:desktop?/RDP/:/SSH/}).first().click()
    const modes=page.getByRole('group',{name:'连接方式'})
    await modes.getByRole('button',{name:desktop?'RDP 远程桌面':op==='ssh.exec'?'指定命令':'SFTP',exact:true}).click()
    if(op.startsWith('sftp.')){
      await page.getByRole('combobox',{name:'文件操作'}).click()
      await page.getByRole('option',{name:label.replace(/^SFTP /,''),exact:true}).click()
    }
    assert.equal(await page.getByLabel('访问用途').count(),0)
    assert.equal(await page.getByLabel('网关地址').count(),0)
    await button(op==='ssh.exec'?'执行指定命令':'连接').click()
  }
  const stop=async()=>{await button('关闭团队终端').click();await page.getByLabel('搜索授权主机').waitFor()}
  const path='/desktop-upload.bin',rename='/desktop-rename.bin'
  await start('sftp.upload','SFTP 上传')
  await fill('远端路径',path)
  assert.equal(await page.getByLabel('切换组织').count(),0)
  await button('选择文件并上传').click()
  await tip('SFTP 上传已完成')
  assert(readFileSync(join(lab,'files',path)).equals(content))
  await stop()
  await start('sftp.list','SFTP 浏览目录')
  await page.locator('.entry').filter({hasText:'hello.txt'}).waitFor()
  await fill('筛选文件','desktop-upload')
  assert.equal(await page.locator('.entry').count(),1)
  await width()
  await snap('files')
  await stop()
  await start('sftp.download','SFTP 下载')
  await fill('远端路径',path)
  await button('下载').click()
  await tip('SFTP 下载已完成')
  assert(readFileSync(destination).equals(content))
  await stop()
  await start('sftp.rename','SFTP 改名')
  await fill('远端路径',path)
  await fill('新的远端路径',rename)
  await button('改名').click()
  await tip('SFTP 改名已完成')
  assert(readFileSync(join(lab,'files',rename)).equals(content))
  await stop()
  await start('sftp.delete','SFTP 删除')
  await fill('远端路径',rename)
  await button('删除').click()
  await tip('SFTP 删除已完成')
  assert(!existsSync(join(lab,'files',rename)))
  await stop()
  await start('ssh.exec','SSH 指定命令')
  await page.locator('.team-console .xterm-rows').filter({hasText:'test observation'}).waitFor()
  await stop()
  console.log('PASS actual desktop SFTP upload/list/filter/download/rename/delete and fixed SSH command')
  await page.evaluate(()=>{
    window.frameAcknowledged=false
    window.desktopDrive=false
    window.desktopAckCount=0
    window.desktopAckKinds=[]
    let tail=''
    window.termdesk.team.onEvent(e=>{
      if(e.type!=='rdp')return
      const incoming=new TextDecoder().decode(e.data),chunk=tail+incoming
      if(chunk.includes('4.sync,3.126;'))window.frameAcknowledged=true
      if(chunk.includes('10.filesystem,'))window.desktopDrive=true
      window.desktopAckCount+=((tail.slice(-5)+incoming).match(/3\.ack,/g)||[]).length
      for(const [,label] of incoming.matchAll(/3\.ack,\d+\.\d+,\d+\.([^,;]+),1\.0;/g)){
        const type=['open','clos','creat','writ','data','file','OK'].find(v=>label.toLowerCase().includes(v.toLowerCase()))
        window.desktopAckKinds.push(type||'other')
      }
      tail=chunk.slice(-24)
    })
  })
  await start('rdp.connect','RDP 远程桌面')
  if(redirects){
    stage='rdp policy'
    await page.getByText('PDF 打印已启用',{exact:true}).waitFor()
    // Keep the real OS clipboard untouched; all traffic still goes through
    // the production renderer, IPC policy, SSH and gateway adapter.
    await page.evaluate(()=>{
      let received=false
      Object.defineProperty(navigator,'clipboard',{value:{
        readText:async()=>'isolated text',writeText:async text=>{received=text==='private clipboard'}
      }})
      window.clipboardVerified=()=>received
    })
    if(live)await page.waitForFunction(()=>window.desktopDrive,null,{timeout:15000})
    else{
      await button('复制远端文本').click()
      await tip('远端文本已复制到本机')
      assert(await page.evaluate(()=>window.clipboardVerified()))
    }
    stage='rdp clipboard'
    await button('发送本机文本').click()
    await tip('已提交剪贴板文本')
    if(!live){
      await button('另存为').click()
      await tip('已保存桌面文件')
      assert(readFileSync(join(temp,'sample.txt'),'utf8')==='OpsDesk download\n')
    }
    stage='rdp upload'
    await page.evaluate(()=>{window.desktopAckCount=0;window.desktopAckKinds=[]})
    const sentAt=performance.now()
    await page.locator('.team-rdp input[type=file]').setInputFiles(source)
    await tip('已提交桌面文件')
    const confirmations=await page.evaluate(()=>window.desktopAckCount)
    const expectedChunks=Math.ceil(content.length/6048)
    console.log('METRIC acknowledgements '+JSON.stringify(await page.evaluate(()=>window.desktopAckKinds)))
    assert.equal(confirmations,2+expectedChunks)
    console.log('PASS drive file creation, '+expectedChunks+' data chunks and final close acknowledged')
    if(drive){
      console.log('METRIC live redirected upload confirmation_ms '+Math.round(performance.now()-sentAt))
      const folders=readdirSync(drive,{withFileTypes:true}).filter(d=>d.isDirectory()&&/^rdp-\d+$/.test(d.name))
      assert.equal(folders.length,1)
      const uploaded=join(drive,folders[0].name,uploadName)
      for(let i=0;i<100&&(!existsSync(uploaded)||!readFileSync(uploaded).equals(content));i++)await delay(50)
      assert(readFileSync(uploaded).equals(content))
      console.log('PASS live drive bytes and clipboard submission via isolated guacd')
    }
  }else{
    await page.getByText('剪贴板已禁用',{exact:true}).waitFor()
    await page.getByText('文件已禁用',{exact:true}).waitFor()
    await page.getByText('设备已禁用',{exact:true}).waitFor()
  }
  stage='rdp display'
  const remote=page.getByLabel('远程桌面输入区域')
  await remote.waitFor()
  await page.waitForFunction(live=>[...document.querySelectorAll('.team-rdp canvas')].some(c=>{
    if(c.width<100||c.height<100)return false
    if(live){
      if(c.width<520||c.height<170)return false
      const sample=c.getContext('2d')?.getImageData(120,80,400,90).data
      if(!sample)return false
      let white=0
      for(let i=0;i<sample.length;i+=4)if(sample[i]>180&&sample[i+1]>180&&sample[i+2]>180&&sample[i+3]===255)white++
      return white>50
    }
    const rgba=c.getContext('2d')?.getImageData(50,50,1,1).data
    return rgba?.join(',')==='23,81,140,255'
  }),live,{timeout:20000})
  await width()
  await snap('desktop')
  await metrics('desktop')
  await remote.click()
  if(!live){
    await page.keyboard.press(redirects?'F8':'a')
    await page.waitForFunction(()=>window.frameAcknowledged)
  }
  if(redirects&&!live){
    await button('另存为').click()
    await tip('已保存桌面文件')
    assert(readFileSync(join(temp,'sample.pdf')).subarray(0,5).toString()==='%PDF-')
    console.log('PASS isolated clipboard, uploaded chunks acknowledged, redirected file and PDF print')
  }
  await button('断开连接').click()
  await button('重新连接').waitFor()
  if(drive){
    for(let i=0;i<100&&readdirSync(drive).length;i++)await delay(50)
    assert.equal(readdirSync(drive).length,0)
    console.log('PASS ephemeral live drive removed on disconnect')
  }
  assert.equal(issued,actions.length)
  console.log('PASS direct tickets for all authorized actions')
  console.log(live?'PASS isolated live FreeRDP + guacd display pixels, mouse, redirection policy and disconnect':
    'PASS RDP adapter display pixel, mouse, keyboard acknowledgement, redirection policy and disconnect')
  stage='security role'
  await button('退出团队').click()
  await tip('已退出团队')
  await button('添加工作区').click()
  role='admin'
  plan.state='awaiting_review'
  plan.operator_key='1'.repeat(64)
  await login()
  await page.getByText('签署团队授权',{exact:true}).last().waitFor()
  await button('签署团队授权').click()
  await page.getByText(/从管理端复制成员/).waitFor()
  assert.equal(await page.getByLabel('切换组织').count(),0)
  await width()
  await button('高级授权中心').click()
  await button('复核同一清单').waitFor()
  assert.equal(await button('核对并开启模式').count(),0)
  await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setSize(940,650))
  await button('目标和签署钥匙').click()
  assert(await page.locator('.plan-details').evaluate(e=>e.clientWidth>e.parentElement.clientWidth*0.75))
  await width()
  await snap('review')
  await button('退出团队').click()
  await button('添加工作区').waitFor()
  assert.deepEqual((await page.evaluate(()=>window.termdesk.snapshot())).data,before.data)
  await metrics('logged-out')
  assert.deepEqual(consoleErrors,[])
  console.log('PASS security review isolated from operator actions and personal state preserved')
}catch(error){
  // Do not print raw DOM, clipboard, launch arguments, tickets or private paths.
  if(app&&stage.startsWith('rdp ')){
    const detail=await app.firstWindow().then(p=>p.evaluate(()=>({
      closed:[...document.querySelectorAll('.team-rdp button')].some(b=>b.textContent.includes('重新连接')),
      interrupted:!!document.querySelector('.team-rdp')?.textContent.includes('上传中断'),
      format:!!document.querySelector('.team-rdp')?.textContent.includes('无法解码'),
      acks:window.desktopAckCount,kinds:window.desktopAckKinds,
      progress:document.querySelector('.team-rdp progress')?.value,
      inputError:!!document.querySelector('.team-rdp')?.textContent.includes('授权')
    }))).catch(()=>null)
    console.error('RDP state '+JSON.stringify(detail))
  }
  console.error('FAIL '+stage+' '+error.name+' '+(error.code||'')+' '+(error.stack?.split('\n').find(line=>line.includes('team-actions.mjs:'))||''))
  process.exitCode=1
}finally{
  if(app)await app.close()
  if(processHandle){
    writeFileSync(join(lab,'stop'),'',{mode:0o600})
    if((await finished)[0]!==0)process.exitCode=1
    else if(broker)console.log('PASS independent gateway confirmed seven closed sessions, SSH/RDP replay and SFTP audit-only policy')
  }
  for(const srv of [server,management])if(srv){srv.closeAllConnections();srv.close()}
  rmSync(temp,{recursive:true,force:true,maxRetries:5})
}
