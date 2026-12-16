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
    window.reads=[];window.rootShell=true
    window.termdesk={ssh:{
      create:async()=>'fixture-session',connect:async id=>onEvent({type:'state',id,state:'connected',message:''}),
      resize:async()=>{}, close:async()=>{}, history:async()=>[],
      onEvent:f=>{onEvent=f;return ()=>{}},
      operation:async(id,kind,input)=>{
        if(kind==='performance')return {cpu:{cores:1,total:1,idle:1},memory:{used:1,total:2},disks:[],network:{time:1,interfaces:[]}}
        window.reads.push({id,kind,input})
        const readable=window.rootShell && input.useTerminal===true
        return {manager:'ufw',peer:'192.0.2.1',port:22,terminalOnly:true,
          active:readable?true:null,status:readable?'Status: active':'',interfaces:[]}
      }
    }}
  })
  await page.goto(server.resolvedUrls.local[0]+'fixture.html')
  const tool=name=>page.getByRole('button',{name,exact:true})
  for (const root of [true,true,false]) {
    await page.evaluate(value=>{window.rootShell=value},root)
    await tool('防火墙快捷设置').click()
    await (root?page.getByText('已启用',{exact:true}):page.getByText('需要当前终端的 root 权限')).waitFor()
    await tool('运维工具').click()
    await page.getByText('常用功能',{exact:true}).waitFor()
  }
  assert.deepEqual(await page.evaluate(()=>window.reads.filter(r=>r.kind==='firewall')),Array.from({length:3},()=>({
    id:'fixture-session',kind:'firewall',input:{useTerminal:true}
  })))
  console.log('PASS: returning to the firewall from the toolbar shows the current shell status without manual refresh')
} finally {await browser?.close();await server.close()}
