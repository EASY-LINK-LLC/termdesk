// Exercise the actual terminal toolbar with a simulated SSH bridge and no remote host.
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { createServer } from 'vite'
const { chromium } = await import(process.env.TERMDESK_PLAYWRIGHT_MODULE
  ? pathToFileURL(process.env.TERMDESK_PLAYWRIGHT_MODULE).href : 'playwright')
const entry = `
import {createApp} from 'vue'
import ConnectionView from '/src/components/ConnectionView.vue'
import {securityState} from '/src/security.ts'
securityState.locked=false
const host={id:'fixture',name:'Fixture',address:'fixture.invalid',port:22,username:'devops',auth:'password',tags:[],group:'',note:'',favorite:false}
createApp(ConnectionView,{host,active:true,visible:true,initialCredentialId:'fixture-credential'}).mount('#fixture')
`
const server=await createServer({configFile:'config/vite.web.config.ts',server:{host:'127.0.0.1',port:5189,strictPort:false},plugins:[{
  name:'firewall-toolbar-fixture',
  resolveId(id){ if(id==='/fixture.js')return id },
  load(id){ if(id==='/fixture.js')return entry },
  configureServer(server){server.middlewares.use('/fixture.html',(_req,res)=>{
    res.setHeader('Content-Type','text/html')
    res.end('<div id="terminal-title-actions"></div><div id="fixture"></div><script type="module" src="/fixture.js"></script>')
  })}
}]})
let browser
try {
  await server.listen()
  browser=await chromium.launch({channel:'chrome',headless:true})
  const page=await browser.newPage()
  page.on('pageerror',error=>console.error('Fixture error:',error.message))
  page.setDefaultTimeout(8000)
  await page.addInitScript(()=>{
    let onEvent
    window.reads=[];window.rootShell=true;window.checks=0
    window.promptAs=(root,path='~')=>{
      window.rootShell=root
      const text=root?'\r\nroot@wallet:/home/devops# ':'\r\n\x1b[32mdevops@wallet\x1b[0m:'+path+'$ '
      onEvent({type:'data',id:'fixture-session',data:btoa(text),bytes:text.length,prompt:true})
    }
    window.termdesk={vault:{available:async()=>false,list:async()=>[]},ssh:{
      ack:()=>{},initializationUsed:async()=>false,isRootSession:async()=>false,
      create:async()=>'fixture-session',connect:async id=>onEvent({type:'state',id,state:'connected',message:''}),
      resize:async()=>{}, close:async()=>{}, history:async()=>[],
      onEvent:f=>{onEvent=f;return ()=>{}},
      operation:async(id,kind,input)=>{
        if(kind==='terminalStatus'){window.checks++;return {restricted:false,root:window.rootShell}}
        if(kind==='performance')return {cpu:{cores:1,total:1,idle:1},memory:{used:1,total:2},disks:[],network:{time:1,interfaces:[]}}
        window.reads.push({id,kind,input})
        const readable=window.rootShell
        return {manager:'ufw',peer:'192.0.2.1',port:22,permissionDenied:!readable,
          active:readable?true:null,status:readable?'Status: active':'',interfaces:[]}
      }
    }}
  })
  await page.goto(server.resolvedUrls.local[0]+'fixture.html')
  const tool=name=>page.getByRole('button',{name,exact:true})
  for (const root of [true,true,false]) {
    await page.evaluate(value=>window.promptAs(value),root)
    await page.waitForTimeout(100)
    await tool('防火墙快捷设置').click()
    await (root?page.getByText('已启用',{exact:true}):page.getByText('需要当前终端具备 root 权限')).waitFor()
    await tool('刷新防火墙规则').click()
    await (root?page.getByText('已启用',{exact:true}):page.getByText('需要当前终端具备 root 权限')).waitFor()
    await tool('运维工具').click()
    await page.getByText('常用功能',{exact:true}).waitFor()
  }
  assert.deepEqual(await page.evaluate(()=>window.reads.filter(r=>r.kind==='firewall')),Array.from({length:6},()=>({
    id:'fixture-session',kind:'firewall',input:undefined
  })))
  const beforeCd=await page.evaluate(()=>window.checks)
  await page.evaluate(()=>window.promptAs(false,'/opt/git/repo'))
  await page.waitForTimeout(120)
  assert.equal(await page.evaluate(()=>window.checks),beforeCd)
  await tool('防火墙快捷设置').click()
  await page.getByText('需要当前终端具备 root 权限').waitFor()
  await page.evaluate(()=>window.promptAs(true))
  await page.getByText('已启用',{exact:true}).waitFor()
  await page.evaluate(()=>window.promptAs(false))
  await page.getByText('需要当前终端具备 root 权限').waitFor()
  await tool('运维工具').click()
  await tool('一键初始化').click()
  const notice=page.getByText('需要当前终端具备 root 权限')
  await notice.waitFor()
  const user=page.getByRole('textbox',{name:'用户名',exact:true})
  assert(await user.isDisabled())
  await page.evaluate(()=>window.promptAs(true))
  await page.getByLabel('root 新密码').waitFor()
  assert(await user.isEnabled())
  await page.evaluate(()=>window.promptAs(false))
  await notice.waitFor()
  assert(await user.isDisabled())
  const checks=await page.evaluate(()=>window.checks)
  await page.waitForTimeout(2800)
  assert.equal(await page.evaluate(()=>window.checks),checks)
  console.log('PASS: firewall and initialization follow prompt events without manual refresh or idle polling')
} finally {await browser?.close();await server.close()}
