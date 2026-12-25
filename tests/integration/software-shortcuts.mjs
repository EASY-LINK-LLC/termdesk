import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { createServer } from 'vite'
const { chromium } = await import(process.env.TERMDESK_PLAYWRIGHT_MODULE
  ? pathToFileURL(process.env.TERMDESK_PLAYWRIGHT_MODULE).href : 'playwright')
const entry = `
import {createApp} from 'vue'
import {nginxTemplateKey} from '/src/nginxTemplate.ts'
import {supervisorTemplateKey} from '/src/supervisorTemplate.ts'
import ConnectionView from '/src/components/ConnectionView.vue'
import {securityState} from '/src/security.ts'
import {applySkin} from '/src/terminalPreferences.ts'
securityState.locked=false
applySkin('dark')
import '/src/styles.css'
import '/src/components/operations/operations.css'
const second=location.search==='?second'
window.writes=[]
window.processActions=[]
window.containerActions=[]
window.containers=[
  {id:'1'.repeat(64),name:'api-1',state:'running',status:'Up 2 hours',project:'store',image:'api:1.0'},
  {id:'2'.repeat(64),name:'worker-1',state:'exited',status:'Exited (0)',project:'store',image:'worker:2.1'},
  {id:'3'.repeat(64),name:'redis',state:'paused',status:'Up 1 hour (Paused)',project:'cache',image:'redis:7'}
]
window.processes=['pingpong','pingpong2','pingpong3'].map((name,i)=>({name,state:i===2?'RUNNING':'STOPPED',config:'/etc/supervisord.d/'+(i?name:'10-api')+'.ini'}))
window.logReads=[]
window.installed=true
const listeners=new Set()
const onEvent=event=>listeners.forEach(f=>f(event))
window.sendLog=(token,text)=>onEvent({id:'second-session',type:'managed-log',token,text})
window.reads=[]
window.changeRoot=root=>{
  window.shellRoot=root
  onEvent({id:'fixture-session',type:'data',data:btoa(root?'\\r\\n# ':'\\r\\n$ '),bytes:4,prompt:true})
}
window.termdesk={vault:{available:async()=>false,list:async()=>[]},ssh:{
 initializationUsed:async()=>!!window.initialized,
 createAccount:async(id,request)=>{
   if(!request.oneClick||request.mode!=='maintenance'||!request.rootPassword)throw Error('错误的初始化参数')
   window.initialized=true
   return {username:'devops',maintenance:true,sudo:false,credentialIds:[],port:22,keyStatus:'skipped',pendingStep:'save',recoveryTool:'password'}
 },
 retryAccountKey:async(id,username,password)=>{
   if(password||username!=='devops')throw Error('不应再次提交密码')
   return {username,maintenance:true,sudo:false,credentialIds:[],port:22,keyStatus:'skipped',passwordSaved:true}
 }, isRootSession:async()=>true, rootLoginPolicy:async()=>'yes',
 loginAccountAdminEnabled:async()=>false,listAuthorizedAccountKeys:async()=>({keys:[],revision:'a'.repeat(64)}),
 create:async()=>second?'second-session':'fixture-session',connect:async id=>onEvent({type:'state',id,state:'connected',message:''}),
 ack:()=>{},resize:async()=>{},close:async()=>{},history:async()=>[],onEvent:f=>{listeners.add(f);return ()=>listeners.delete(f)},
 operation:async(session,kind,input)=>{
  if(kind==='terminalStatus')return {restricted:false,root:window.shellRoot??true}
  if(kind==='containers')return structuredClone(window.containers)
  if(kind==='dockerContainerAction'){
    window.containerActions.push(input)
    window.containers.find(c=>c.id===input.id).state=input.action==='stop'?'exited':'running'
    return true
  }
  if(kind==='logs'){
    window.logReads.push(input)
    const row=window.containers.find(c=>c.id===input.id)
    const running=row.state==='running'
    const lines=Array.from({length:input.lines},(_,i)=>'2026-12-16T16:42:'+String(i%60).padStart(2,'0')+'Z  '+row.name+'  GET /ping  200  '+i+'ms')
    const following=!!input.token&&running
    if(following){
      window.activeLog=input.token
      setTimeout(()=>{
        window.sendLog(input.token,lines.join('\\n'))
        window.firstDockerLog=input.token
      },10)
    }
    return {lines,following,running,restarts:2,exit:0}
  }
  if(kind==='stopManagedLog'){
    if(window.activeLog===input.token)window.activeLog=undefined
    return true
  }
  if(kind==='supervisorLog'){
    window.logReads.push(input)
    if(input.stream==='stderr')return input.process+' error output'
    const text=Array.from({length:100},(_,i)=>'2026-12-16 16:42:'+String(i%60).padStart(2,'0')+'  '+input.process+'  GET /ping  200  '+i+'ms').join('\\n')
    if(!input.token)return text
    window.activeLog=input.token
    setTimeout(()=>window.sendLog(input.token,text),10)
    return {following:true}
  }
  if(kind==='supervisorProcessAction'){
    window.processActions.push(input)
    window.processes.find(p=>p.name===input.process).state=input.action==='stop'?'STOPPED':'RUNNING'
    return true
  }
  if(kind==='writeSupervisorConfig'){
    window.writes.push({session,...input})
    const path='/etc/supervisord.d/'+(input.filename||'pingpong')+'.ini'
    if(input.revision)window.remoteFile={path,text:input.text,revision:'b'.repeat(64)}
    return input.revision?{written:true,path}:{written:false,path,revision:'a'.repeat(64)}
  }
  if(kind==='readSupervisorConfig'||kind==='updateSupervisorConfig'){
    const file=window.remoteFile
    if(window.failFileRead)throw Error('配置文件读取失败')
    if(session!=='second-session'||input.path!==file.path||input.process!=='pingpong')throw Error('配置文件不匹配')
    if(kind==='readSupervisorConfig')return {text:file.text,revision:file.revision}
    if(input.revision!==file.revision)throw Error('配置已变化')
    file.text=input.text
    file.revision='c'.repeat(64)
    return {written:true,path:file.path}
  }
  if(kind==='performance')return {cpu:{cores:1,total:1,idle:1},memory:{used:1,total:2},disks:[],network:{time:1,interfaces:[]}}
  window.reads.push(kind)
  if(kind==='tuning')return {
    host:'centos-lab',root:!!window.tuningRoot,available:['cubic','reno'],algorithm:'cubic',login:'devops',iface:'eth0',
    nrOpen:'1048576',fileNr:['3151','0','801532'],somax:'4096',syn:'512',overflows:0,seconds:0.5,
    listenersTotal:1,listeners:[{address:'127.0.0.1:22',queued:0,limit:128}],connCount:'1024',connMax:'8192',
    swapRates:[0,0],swapTotal:0,swapFree:0,memAvailable:458752,swappiness:'60'
  }
  if(kind==='services')return {status:'ready',rows:[{name:'nginx.service'}]}
  if(kind==='tuningLimits')return {saved:[],soft:input.unit?'4096':'1024',hard:'1048576',target:input.unit||'devops',
    active:!!input.unit,pam:true,usePam:null,processes:[],processCount:0,version:'fixture'}
  if(kind==='applyTuning'){window.applied=input;return '操作完成'}
  if(kind==='softwareRemove')return {command:"/usr/bin/apt-get remove 'supervisor'"}
  if(kind==='softwareInventory'){
    if(window.failRead)throw Error('读取安装状态失败')
    return {manager:'apt',terminalRoot:window.shellRoot??(second&&!window.readOnly),databases:structuredClone(window.databases),products:{docker:window.installed?{'docker.io':'26.0'}:{},supervisor:window.installed?{supervisor:'4.2'}:{},nginx:window.nginxInstalled?{nginx:'1.26'}:{},mysql:{},redis:{},postgresql:{}}}
  }
  if(kind==='nginxOverview')return {state:'running',config:{path:'/etc/nginx/nginx.conf',directory:'/etc/nginx/conf.d',workers:'auto',sites:window.site?[{names:['shop.test'],listen:['443/tcp'],ssl:true,roots:['/srv/www'],proxies:[],file:window.site.path}]:[]}}
  if(kind==='nginxSiteWrite'){window.site=input;return {path:input.path}}
  if(kind==='nginxSiteRead')return {text:window.site.text,revision:'a'.repeat(64)}
  if(kind==='databaseMetrics')return input.product==='redis'?{connected_clients:7,used_memory:16777216,evicted_keys:10,aof_enabled:1}:{connections:7,limit:100,databases:2,readonly:0,recovery:0}
  if(kind==='serviceOverview')return {state:second?'running':'stopped',manager:'systemd'}
  if(kind==='serviceAction'){
    window.reloadRequest={session,...input}
    return true
  }
  if(kind==='supervisorServices')return window.reloadRequest?structuredClone(window.processes):[]
  if(kind==='softwareVersions')return {manager:'apt',choices:[],reason:'没有可用版本'}
  throw Error('Unexpected operation '+kind)
}}}
const host={id:second?'second':'fixture',name:'Fixture',address:second?'second.invalid':'fixture.invalid',port:22,username:'devops',auth:'password',tags:[],group:'',note:'',favorite:false}
createApp(ConnectionView,{host,active:true,visible:true,initialCredentialId:'fixture-credential'}).provide(supervisorTemplateKey,{
  read:()=>localStorage.getItem('test-template')??undefined,
  save:async(_,text)=>localStorage.setItem('test-template',text)
}).provide(nginxTemplateKey,{
  read:key=>localStorage.getItem(key)??undefined,
  save:async(key,_,text)=>localStorage.setItem(key,text)
}).mount('#fixture')
`
const server = await createServer({configFile:'config/vite.web.config.ts',server:{host:'127.0.0.1',port:5190,strictPort:false},plugins:[{
  name:'software-shortcuts-fixture',
  resolveId(id){ if(id==='/fixture.js') return id },
  load(id){ if(id==='/fixture.js') return entry },
  configureServer(s){ s.middlewares.use('/fixture.html',(_,res)=>{
    res.setHeader('Content-Type','text/html')
    res.end('<div id="terminal-title-actions"></div><div id="fixture" class="terminal-pane" style="display:flex;height:100vh;width:100vw;min-width:0"></div><script type="module" src="/fixture.js"></script>')
  }) }
}]})
let browser
try {
  await server.listen()
  browser = await chromium.launch({channel:'chrome',headless:true})
  const context = await browser.newContext({viewport:{width:1000,height:760}})
  const page = await context.newPage()
  page.setDefaultTimeout(5000)
  await page.goto(server.resolvedUrls.local[0]+'fixture.html')
  const button = name => page.getByRole('button',{name,exact:true})

  const panel=page.locator('.ops-panel')
  const software=page.locator('.software-manager')
  await button('运维工具').click()
  await button('一键初始化').waitFor()
  assert.deepEqual(await panel.locator('h3').allTextContents(),['常用功能','常用软件'])
  assert.deepEqual(await panel.locator('section').first().locator('.op-row span').allTextContents(),['一键初始化','运维账号管理','修改 SSH 端口','root 登录策略','修改 root 密码','清理用户','Linux 参数优化'])
  assert.deepEqual(await software.locator('.op-row span').allTextContents(),['Supervisor','Docker','Nginx','MySQL','PostgreSQL','Redis'])
  for(const name of ['软件管理','查看网络','systemd','Docker 容器','磁盘占用'])assert.equal(await button(name).count(),0)
  assert.equal(await page.locator('.terminal-tool-tabs button').count(),6)
  assert.deepEqual(await page.evaluate(()=>window.reads),[])
  const row=name=>software.locator('button.op-row').filter({has:page.getByText(name,{exact:true})})
  const checkList=async()=>{
    await software.waitFor()
    assert.equal(await software.locator('button').count(),6)
    assert.equal(await software.locator('small,.account-permission,.op-error,[role=status]').count(),0)
    assert.equal(await button('刷新安装状态').count(),0)
    assert.deepEqual(await software.locator('button').allTextContents(),['Supervisor','Docker','Nginx','MySQL','PostgreSQL','Redis'])
  }
  await checkList()
  for(const name of ['一键初始化','运维账号管理','修改 SSH 端口','root 登录策略','修改 root 密码']){
    await button(name).click()
    await page.getByRole('heading',{name,exact:true}).waitFor()
    await button('返回运维工具').click()
    await button(name).waitFor()
  }
  await button('一键初始化').click()
  await page.getByRole('checkbox',{name:'创建运维账号'}).uncheck()
  await page.getByRole('checkbox',{name:'修改 SSH 端口'}).uncheck()
  await button('一键初始化').click()
  await page.getByText(/在「修改 root 密码」中处理/).waitFor()
  assert.equal(await button('重试未完成步骤').count(),0)
  await button('返回常用功能').click()
  await page.getByText('待重试',{exact:true}).waitFor()
  await panel.locator('.op-row').filter({hasText:'修改 root 密码'}).click()
  await button('重试未完成步骤').waitFor()
  assert.equal(await page.getByRole('textbox',{name:'root 新密码'}).count(),0)
  await button('重试未完成步骤').click()
  await page.getByText('root 密码已更新并加密保存').waitFor()
  await button('完成').click()
  await page.getByText('已初始化',{exact:true}).waitFor()
  assert(await panel.locator('button').filter({hasText:'一键初始化'}).isDisabled())
  for(const name of ['运维账号管理','修改 SSH 端口','root 登录策略','修改 root 密码'])assert(await button(name).isEnabled())
  await page.locator('.terminal-tools').evaluate(el=>el.style.width='260px')
  assert.equal(await panel.evaluate(el=>el.scrollWidth<=el.clientWidth),true)
  if(process.env.TERMDESK_PREVIEW)await page.locator('.terminal-tools').screenshot({path:process.env.TERMDESK_PREVIEW})
  await button('Linux 参数优化').click()
  const tuningRow=name=>panel.locator('summary.op-row').filter({has:page.getByText(name,{exact:true})})
  const visibleEditors=panel.locator('.tuning-body:visible')
  const narrowCheck=async()=>assert.ok(await panel.evaluate(el=>[el,...el.querySelectorAll('.op-row,.tuning-body')].every(e=>e.scrollWidth<=e.clientWidth)))
  await tuningRow('TCP 拥塞控制').waitFor()
  assert.deepEqual(await panel.locator('summary.op-row strong').allTextContents(),['cubic','1024 / 1048576','溢出 0 次','12.5%','未启用'])
  assert.equal(await visibleEditors.count(),0)
  await tuningRow('TCP 拥塞控制').click()
  assert.ok(await page.getByLabel('目标拥塞控制算法').isDisabled())
  await page.evaluate(()=>window.tuningRoot=true)
  await button('刷新参数与权限').click()
  await page.getByLabel('目标拥塞控制算法').click()
  await page.getByRole('option',{name:'reno'}).click()
  await panel.getByLabel('写入启动配置').check()
  await button('审查更改').click()
  await page.getByText('默认 TCP 算法 · cubic → reno').waitFor()
  await button('取消').click()
  await tuningRow('TCP 拥塞控制').click()
  await narrowCheck()
  const tools=page.locator('.terminal-tools')
  const preview=process.env.TERMDESK_TUNING_PREVIEW
  await tools.evaluate(el=>el.style.width='462px')
  await page.mouse.move(0,0)
  if(preview)await tools.screenshot({path:preview+'/tuning.png'})
  await tuningRow('打开文件数').click()
  await page.mouse.move(0,0)
  if(preview)await tools.screenshot({path:preview+'/limits.png'})
  await tools.evaluate(el=>el.style.width='260px')
  await panel.getByLabel('软限制',{exact:true}).fill('2000000')
  assert.ok(await button('审查更改').isDisabled())
  await panel.getByLabel('软限制',{exact:true}).fill('2048')
  for(const name of ['TCP 监听队列','连接跟踪','内存交换','打开文件数']){
    await tuningRow(name).click()
    assert.equal(await visibleEditors.count(),1)
    await narrowCheck()
  }
  assert.equal(await panel.getByLabel('软限制',{exact:true}).inputValue(),'2048')
  await button('审查更改').click()
  await button('取消').click()
  assert.ok(!await page.evaluate(()=>window.reads.includes('applyTuning')))
  await page.getByLabel('选择登录用户或服务').click()
  await page.getByRole('option',{name:'nginx.service'}).click()
  await panel.getByLabel('保存后重启服务').waitFor()
  await narrowCheck()
  assert.equal(await panel.getByLabel('软限制',{exact:true}).inputValue(),'4096')
  await panel.getByLabel('软限制',{exact:true}).fill('8192')
  await button('审查更改').click()
  await button('确认应用').click()
  assert.deepEqual(await page.evaluate(()=>window.applied),{setting:'nofile',unit:'nginx.service',soft:8192,hard:1048576,restart:false,previous:['4096','1048576'],version:'fixture'})
  await button('返回运维工具').click()
  await panel.getByText('常用功能',{exact:true}).waitFor()
  await checkList()
  await page.evaluate(()=>window.changeRoot(true))
  await page.waitForTimeout(100)
  await page.evaluate(()=>window.changeRoot(false))
  await page.waitForTimeout(100)
  for(const installed of [true,false]){
    await page.evaluate(value=>window.installed=value,installed)
    for(const name of ['Docker','Supervisor']){
      await row(name).click()
      await page.getByText('需要当前终端具备 root 权限').waitFor()
      if(name==='Docker')assert.equal(await button('生成配置').count(),0)
      if(installed){
        await panel.getByText(/^已安装 /).waitFor()
        if(name==='Docker')assert.equal(await button('重载').count(),0)
        if(name==='Supervisor'){
          assert(await button('重载').isDisabled())
          await page.evaluate(()=>window.changeRoot(true))
          await page.locator('.service-actions button.start:enabled').waitFor()
          await page.evaluate(()=>window.changeRoot(false))
          await page.getByText('需要当前终端具备 root 权限').waitFor()
          assert(await button('启动').isDisabled())
          await button('生成配置').click()
          const dialog=page.getByRole('dialog',{name:'Supervisor 配置'})
          const first=dialog.getByRole('textbox',{name:'Supervisor 配置内容'})
          await first.waitFor()
          assert.equal(await dialog.getByRole('textbox',{name:'配置文件名'}).inputValue(),'')
          assert.equal(await button('保存到本机').count(),0)
          assert(await button('写入服务器').isDisabled() && await button('复制配置').isDisabled())
          const template=(await first.inputValue()).replace('startretries=0','startretries=6')+'; shared template\n'
          await first.fill('')
          assert(await button('保存为模板').isDisabled())
          await first.fill(template)
          await button('保存为模板').click()
          await first.fill(template+'; unsaved')
          await button('关闭弹窗').click()
          assert.deepEqual(await page.evaluate(()=>window.writes),[])

          const other=await context.newPage()
          other.setDefaultTimeout(5000)
          await other.goto(server.resolvedUrls.local[0]+'fixture.html?second')
          const action=name=>other.getByRole('button',{name,exact:true})
          await action('运维工具').click()
          await action('Supervisor').click()
          await action('生成配置').click()
          const editor=other.getByRole('textbox',{name:'Supervisor 配置内容'})
          assert.equal(await editor.inputValue(),template)
          const save=action('写入服务器'),copy=action('复制配置')
          assert(await save.isDisabled() && await copy.isDisabled())
          if(process.env.TERMDESK_SUPERVISOR_PREVIEW)await other.getByRole('dialog',{name:'Supervisor 配置'}).screenshot({path:process.env.TERMDESK_SUPERVISOR_PREVIEW})
          for(const [field,value] of [['程序名称','pingpong'],['启动命令','/opt/pingpong/pingpong -listen 127.0.0.1:8080'],['工作目录','/opt/pingpong'],['运行用户','devops'],['日志文件路径','/var/log/supervisor/pingpong.log']]){
            assert(await save.isDisabled())
            await action('定位待填项').click()
            assert.equal(await editor.evaluate(el=>el.value.slice(el.selectionStart,el.selectionEnd)),'{{'+field+'}}')
            await other.keyboard.insertText(value)
          }
          assert(await save.isEnabled() && await copy.isEnabled())
          const filename=other.getByRole('textbox',{name:'配置文件名'})
          assert.equal(await filename.getAttribute('placeholder'),'pingpong')
          await filename.fill('../bad')
          assert(await save.isDisabled() && await copy.isEnabled())
          await filename.fill('10-api')
          assert((await editor.inputValue()).startsWith('[program:pingpong]'))
          const content=await editor.inputValue()
          await editor.fill(content.replace('user=devops','; user=devops'))
          assert(await save.isDisabled() && await copy.isDisabled() && await action('保存为模板').isDisabled())
          await editor.fill(content)
          await save.click()
          await other.getByText(/10-api\.ini 已存在/).waitFor()
          await action('取消').click()
          assert.equal(await editor.inputValue(),content)
          await save.click()
          await action('确认覆盖').click()
          await editor.waitFor({state:'hidden'})
          const request={session:'second-session',text:content,filename:'10-api'}
          assert.deepEqual(await other.evaluate(()=>JSON.parse(JSON.stringify(window.writes))),[request,request,{...request,revision:'a'.repeat(64)}])
          await other.getByText('暂无受管进程').waitFor()
          await action('重载').click()
          await action('取消').click()
          assert.equal(await other.evaluate(()=>window.reloadRequest),undefined)
          await action('重载').click()
          await action('确认重载').click()
          const openFile=action('打开配置文件 /etc/supervisord.d/10-api.ini')
          await openFile.waitFor()
          assert.deepEqual(await other.evaluate(()=>window.reloadRequest),{session:'second-session',product:'supervisor',action:'reload'})
          assert.deepEqual(await other.evaluate(()=>window.reads.slice(-3)),['serviceAction','serviceOverview','supervisorServices'])
          console.log('PASS: confirm Supervisor reload and refresh the managed process list after write')
          const processes=other.locator('.supervisor-processes')
          const output=processes.locator('pre')
          await other.waitForFunction(()=>document.querySelector('.process-log')?.scrollTop>0)
          assert(await action('停止 pingpong').isDisabled())
          assert(await action('启动 pingpong3').isDisabled())
          await action('启动 pingpong').click()
          await processes.locator('.process').first().getByText('运行中').waitFor()
          await action('重启 pingpong').click()
          await action('取消').click()
          assert.equal(await other.evaluate(()=>window.processActions.length),1)
          await action('重启 pingpong').click()
          await action('确认重启').click()
          await other.waitForFunction(()=>window.processActions.length===2)
          await other.setViewportSize({width:1440,height:920})
          const toolPane=other.locator('.terminal-tools')
          await other.waitForFunction(()=>document.querySelector('.terminal-tools').clientWidth===300)
          await toolPane.evaluate(el=>el.style.width='692px')
          await other.waitForFunction(()=>{
            const el=document.querySelector('.process-log')
            return el?.clientWidth>600 && el.scrollHeight-el.scrollTop-el.clientHeight<2
          })
          await action('暂停跟随').waitFor()
          if(process.env.TERMDESK_PROCESS_PREVIEW)await toolPane.screenshot({path:process.env.TERMDESK_PROCESS_PREVIEW})
          const originalToken=await other.evaluate(()=>window.activeLog)
          await other.evaluate(()=>window.sendLog(window.activeLog,'\nstream append'))
          await other.waitForFunction(()=>document.querySelector('.process-log').textContent.endsWith('stream append'))
          await output.evaluate(el=>el.scrollTop=0)
          await action('跟随最新').waitFor()
          assert.equal(await other.evaluate(()=>window.activeLog),undefined)
          await other.evaluate(token=>window.sendLog(token,'stale data'),originalToken)
          assert(!(await output.textContent()).includes('stale data'))
          const pausedCount=await other.evaluate(()=>window.logReads.length)
          await other.waitForTimeout(2200)
          assert.equal(await other.evaluate(()=>window.logReads.length),pausedCount)
          assert.equal(await output.evaluate(el=>el.scrollTop),0)
          await action('跟随最新').click()
          await other.waitForFunction(()=>!!window.activeLog)
          assert.notEqual(await other.evaluate(()=>window.activeLog),originalToken)
          await other.waitForFunction(()=>document.querySelector('.process-log')?.scrollTop>0)
          await action('停止 pingpong').click()
          await action('确认停止').click()
          await processes.locator('.process').first().getByText('已停止').waitFor()
          assert.deepEqual(await other.evaluate(()=>window.processActions),['start','restart','stop'].map(action=>({action,process:'pingpong'})))
          await processes.getByText('pingpong2',{exact:true}).click()
          await action('错误输出').click()
          await output.getByText('pingpong2 error output').waitFor()
          await action('标准输出').click()
          await other.waitForFunction(()=>document.querySelector('.process-log').textContent.includes('pingpong2  GET'))
          await toolPane.evaluate(el=>el.style.width='260px')
          assert(await processes.evaluate(el=>el.scrollWidth<=el.clientWidth+1))
          if(process.env.TERMDESK_PROCESS_SMALL)await toolPane.screenshot({path:process.env.TERMDESK_PROCESS_SMALL})
          await processes.getByText('pingpong',{exact:true}).click()
          await toolPane.evaluate(el=>el.style.width='460px')
          console.log('PASS: per-process controls, confirm/cancel, logs, pause on scroll, resume and compact layout')
          await other.evaluate(()=>window.failFileRead=true)
          await openFile.click()
          const editDialog=other.getByRole('dialog',{name:'编辑 Supervisor 配置'})
          await editDialog.waitFor()
          await editDialog.getByText('配置文件读取失败').waitFor()
          await other.evaluate(()=>window.failFileRead=false)
          await action('重新读取').click()
          assert.equal(await editor.inputValue(),content)
          if(process.env.TERMDESK_EDIT_PREVIEW)await editDialog.screenshot({path:process.env.TERMDESK_EDIT_PREVIEW})
          assert.equal(await filename.count(),0)
          const commit=action('保存修改')
          assert(await commit.isDisabled())
          await editor.fill('')
          assert(await commit.isDisabled())
          const updated=content.replace('startretries=6','startretries=2')
          await editor.fill(updated)
          await action('取消').click()
          await action('继续编辑').click()
          assert.equal(await editor.inputValue(),updated)
          await commit.click()
          await editDialog.waitFor({state:'hidden'})
          assert.equal(await other.evaluate(()=>window.remoteFile.text),updated)
          await openFile.click()
          assert.equal(await editor.inputValue(),updated)
          await editor.fill(content)
          await other.evaluate(()=>window.remoteFile.revision='d'.repeat(64))
          await commit.click()
          await action('取消').click()
          await action('放弃修改').click()
          assert.equal(await other.evaluate(()=>window.remoteFile.text),updated)
          assert.equal(await other.evaluate(()=>window.reads.filter(k=>k==='serviceAction').length),1)
          await action('卸载…').click()
          await action('生成卸载命令').click()
          await other.getByText("/usr/bin/apt-get remove 'supervisor'",{exact:true}).waitFor()
          await action('复制命令').waitFor()
          await other.getByRole('dialog',{name:'卸载 Supervisor'}).getByRole('button',{name:'关闭',exact:true}).click()
          await other.evaluate(()=>window.readOnly=true)
          await action('刷新服务状态').click()
          await other.getByText('需要当前终端具备 root 权限').waitFor()
          assert(await action('启动 pingpong').isDisabled())
          await openFile.click()
          await other.getByRole('dialog',{name:'查看 Supervisor 配置'}).waitFor()
          assert.equal(await editor.inputValue(),updated)
          assert.equal(await editor.isEditable(),false)
          assert.equal(await commit.count(),0)
          await action('关闭').click()
          console.log('PASS: edit the original file inline, keep changes on cancel, reject stale saves without reloading')
          await action('生成配置').click()
          assert.equal(await editor.inputValue(),template)
          assert.equal(await filename.inputValue(),'')
          await action('关闭弹窗').click()
          await action('返回运维工具').click()
          await other.evaluate(()=>window.readOnly=false)
          await action('Docker').click()
          const containers=other.locator('.docker-containers')
          await action('启动 api-1').waitFor()
          assert.equal(await action('生成配置').count(),0)
          assert(await action('启动 api-1').isDisabled())
          assert(await action('停止 redis').isDisabled())
          assert(await action('重启 worker-1').isDisabled())
          await other.waitForFunction(()=>!!window.activeLog)
          await action('启动 worker-1').click()
          await other.waitForFunction(()=>document.querySelector('.process-log')?.textContent.includes('worker-1  GET'))
          await action('重启 worker-1').click()
          await action('取消').click()
          assert.equal(await other.evaluate(()=>window.containerActions.length),1)
          await action('重启 worker-1').click()
          await action('确认重启').click()
          await other.waitForFunction(()=>window.containerActions.length===2 && !!window.activeLog)
          await toolPane.evaluate(el=>el.style.width='540px')
          await other.getByLabel('日志行数',{exact:true}).click()
          await other.getByRole('option',{name:'最近 200 行'}).click()
          await other.waitForFunction(()=>window.logReads.at(-1).lines===200 && !!window.activeLog)
          // The synchronous snapshot also ends in 199ms. Wait for the stream
          // before appending or scrolling so its initial frame cannot replace either.
          await other.waitForFunction(()=>window.activeLog && window.firstDockerLog===window.activeLog &&
            document.querySelector('.process-log')?.textContent.includes('199ms'))
          await other.evaluate(()=>window.sendLog(window.activeLog,'\nnew docker output'))
          await other.waitForFunction(()=>document.querySelector('.process-log').textContent.endsWith('new docker output'))
          await other.waitForFunction(()=>{
            const el=document.querySelector('.process-log')
            return el.scrollHeight-el.clientHeight-el.scrollTop<2
          })
          if(process.env.TERMDESK_DOCKER_PREVIEW)await toolPane.screenshot({path:process.env.TERMDESK_DOCKER_PREVIEW})
          await containers.locator('pre').evaluate(el=>el.scrollTop=0)
          await action('跟随最新').waitFor()
          await action('跟随最新').click()
          await action('停止 worker-1').click()
          await action('确认停止').click()
          await containers.getByText('退出码 0 · 已重启 2 次').waitFor()
          assert.deepEqual(await other.evaluate(()=>window.containerActions),['start','restart','stop'].map(action=>({id:'2'.repeat(64),action})))
          assert.equal(await other.evaluate(()=>window.reads.filter(k=>k==='serviceAction').length),1)
          await toolPane.evaluate(el=>el.style.width='260px')
          assert(await containers.evaluate(el=>el.scrollWidth<=el.clientWidth+1))
          await other.getByLabel('搜索项目或容器').fill('cache')
          assert.equal(await containers.locator('.process').count(),1)
          await other.getByLabel('搜索项目或容器').fill('')
          await other.evaluate(()=>window.containers=[])
          await action('刷新服务状态').click()
          await containers.getByText('暂无容器',{exact:true}).waitFor()
          console.log('PASS: Docker controls act on a single ID, log stream, history, search and empty state')
          await action('返回运维工具').click()
          await other.evaluate(()=>window.nginxInstalled=true)
          await action('Nginx').click()
          await toolPane.evaluate(el=>el.style.width='586px')
          await action('生成配置').click()
          const nginx=other.getByLabel('Nginx 配置内容')
          assert.match(await nginx.inputValue(),/listen 80;/)
          await action('HTTPS').click()
          assert.doesNotMatch(await nginx.inputValue(),/listen 80;/)
          await other.getByLabel('站点类型').click()
          await other.getByRole('option',{name:'反向代理'}).click()
          assert.match(await nginx.inputValue(),/proxy_pass \{\{后端地址\}\}/)
          await other.getByLabel('站点类型').click()
          await other.getByRole('option',{name:'静态网站'}).click()
          await action('HTTP → HTTPS').click()
          assert(await action('写入服务器').isDisabled())
          await nginx.fill((await nginx.inputValue()).replace('expires 1d;', 'expires 7d;'))
          await action('保存为模板').click()
          await action('关闭弹窗').click()
          await action('生成配置').click()
          await action('HTTP → HTTPS').click()
          assert.match(await nginx.inputValue(),/expires 7d;/)
          if(process.env.TERMDESK_NGINX_PREVIEW)await other.getByRole('dialog').screenshot({path:process.env.TERMDESK_NGINX_PREVIEW})
          for(const [field,value] of [['站点域名','shop.test'],['证书链路径','/ssl/shop.crt'],['私钥路径','/ssl/shop.key'],['站点目录','/srv/www']]){
            await other.getByLabel(field,{exact:true}).fill(value)
            await action('替换全部').click()
          }
          assert.equal((await nginx.inputValue()).match(/shop\.test/g).length,3)
          await filename.fill('../bad')
          assert(await action('写入服务器').isDisabled())
          await filename.fill('shop')
          await action('写入服务器').click()
          await other.getByText('配置已写入，重载配置后生效。').waitFor()
          assert.equal(await other.evaluate(()=>window.site.path),'/etc/nginx/conf.d/shop.conf')
          await other.getByRole('button',{name:/shop.test/}).click()
          if(process.env.TERMDESK_SITE_PREVIEW)await toolPane.screenshot({path:process.env.TERMDESK_SITE_PREVIEW})
          await action('编辑站点文件').click()
          assert(await action('写入服务器').isDisabled())
          await nginx.fill((await nginx.inputValue()).replace('expires 7d;', 'expires 1h;'))
          await action('写入服务器').click()
          await other.waitForFunction(()=>window.site.revision?.length===64)
          await action('返回运维工具').click()
          console.log('PASS: Nginx presets, global template, linked variables, custom filename and versioned edit')
          for(const [name,id,image,port] of [['MySQL','mysql','mysql:8.4',3306],['PostgreSQL','postgresql','postgres:17',5432],['Redis','redis','redis:8',6379]]){
            await other.evaluate(()=>window.databases={containers:{mysql:[],postgresql:[],redis:[]},error:''})
            await action(name).click()
            const input=other.getByLabel('本机监听端口')
            assert.equal(await input.inputValue(),String(port))
            if(id==='mysql'&&process.env.TERMDESK_MYSQL_PREVIEW)await toolPane.screenshot({path:process.env.TERMDESK_MYSQL_PREVIEW})
            await input.fill('65536')
            assert(await action('部署实例…').isDisabled())
            await input.fill(String(port))
            await action('部署实例…').click()
            await action('取消').click()
            await other.evaluate(({id,port,image})=>{
              const row={id:'f'.repeat(64),managed:true,image,name:'termdesk-'+id,state:'running',ports:'127.0.0.1:'+port+'->'+port+'/tcp',status:'Up 2 hours (healthy)'}
              window.containers=[row]
              window.databases.containers[id]=[row]
            },{id,port,image})
            await action('刷新容器状态').click()
            await action('查看运行指标').click()
            await other.getByText(id==='redis'?'16.0 MiB':'7 / 100',{exact:true}).waitFor()
            await other.waitForFunction(()=>document.querySelector('.process-log')?.textContent.includes('GET'))
            if(id==='redis'&&process.env.TERMDESK_DB_PREVIEW)await toolPane.screenshot({path:process.env.TERMDESK_DB_PREVIEW})
            await action('停止 termdesk-'+id).click()
            await action('确认停止').click()
            await other.waitForFunction(()=>!document.querySelector('.process .start')?.disabled)
            await action('启动 termdesk-'+id).click()
            await other.waitForFunction(()=>!document.querySelector('.process .stop')?.disabled)
            await action('移除容器…').click()
            await action('取消').click()
            await toolPane.evaluate(el=>el.style.width='260px')
            assert(await other.locator('.database-form').evaluate(el=>el.scrollWidth<=el.clientWidth+1))
            await toolPane.evaluate(el=>el.style.width='586px')
            await action('返回运维工具').click()
          }
          console.log('PASS: three database panels, deploy review, metrics, controls, logs and narrow layout')
          await other.close()
          console.log('PASS: shared Supervisor template, required fields, exact remote write and overwrite confirmation')
        }
        await button('版本管理').click()
        await button('返回管理页').click()
      }else {
        await page.getByText('没有可用版本').waitFor()
        await panel.getByText('未安装',{exact:true}).waitFor()
      }
      const reads=await page.evaluate(()=>window.reads.length)
      await button('返回运维工具').click()
      await checkList()
      assert.equal(await page.evaluate(()=>window.reads.length),reads)
    }
  }
  await page.evaluate(()=>window.failRead=true)
  await row('Nginx').click()
  await panel.getByText('读取安装状态失败').waitFor()
  await page.evaluate(()=>window.failRead=false)
  await button('刷新安装状态').click()
  await panel.getByText('未安装',{exact:true}).waitFor()
  await button('返回运维工具').click()
  await checkList()
  await page.setViewportSize({width:900,height:480})
  for(const name of ['Nginx','MySQL','PostgreSQL','Redis']){
    await row(name).click()
    await page.locator('.ops-subpage .tool-header h2').filter({hasText:name}).waitFor()
    await panel.getByText('需要当前终端具备 root 权限').waitFor()
    if(name==='MySQL'){
      await panel.getByText('Docker 状态未知').waitFor()
      await page.evaluate(()=>window.databases={containers:{mysql:[],postgresql:[],redis:[{id:'3'.repeat(64),name:'fixture',state:'paused',managed:false,image:'redis'}]}})
      await button('刷新容器状态').click()
      await panel.getByText('未部署',{exact:true}).waitFor()
    }
    if(name==='Redis')await panel.getByText('已部署',{exact:true}).waitFor()
    assert.equal(await panel.evaluate(el=>el.scrollTop),0)
    await button('返回运维工具').click()
    await checkList()
  }
  assert.ok(await panel.evaluate(el=>el.scrollTop)>0)
  console.log('PASS: operations list, Linux tuning overview and review, software pages, navigation and narrow layout')
} finally { await browser?.close(); await server.close() }
