// Real tab strip, Vue panels and xterm. The bridge serves two independent virtual SSH sessions.
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { createServer } from 'vite'
const { chromium }=await import(process.env.TERMDESK_PLAYWRIGHT_MODULE
  ? pathToFileURL(process.env.TERMDESK_PLAYWRIGHT_MODULE).href : 'playwright')
const entry=`
import {createApp} from 'vue'
import App from '/src/App.vue'
import '/src/styles.css'
import {securityState,securityReady} from '/src/security'
securityReady.value=true
Object.assign(securityState,{configured:true,locked:false})
createApp(App).mount('#app')
`
const server=await createServer({configFile:'config/vite.web.config.ts',server:{host:'127.0.0.1',port:5199,strictPort:false},plugins:[{
  name:'ssh-tab-fixture',resolveId:id=>id==='/fixture.js'?id:null,load:id=>id==='/fixture.js'?entry:null,
  configureServer(s){s.middlewares.use('/fixture.html',(_req,res)=>{
    res.setHeader('Content-Type','text/html')
    res.end('<!doctype html><html><meta charset="utf-8"><body><div id="app"></div><script type="module" src="/fixture.js"></script></body></html>')
  })}
}]})
let browser
try{
  await server.listen()
  browser=await chromium.launch({channel:'chrome',headless:true})
  const page=await browser.newPage({viewport:{width:1200,height:780},reducedMotion:'reduce'})
  page.setDefaultTimeout(7000)
  const errors=[]
  page.on('pageerror',error=>errors.push(error.message))
  await page.addInitScript(()=>{
    const listeners=new Set(),noop=()=>()=>{},send=event=>listeners.forEach(f=>f(event))
    const hosts=['alpha','beta'].map((name,i)=>({id:name,name,address:'192.0.2.'+(i+1),port:22,username:'devops',
      group:'',tags:[],favorite:false,auth:'password',note:''}))
    const contexts={alpha:'user',beta:'user'}
    window.checks=[]
    window.samples={alpha:0,beta:0}
    window.prompt=(id,context)=>{
      contexts[id]=context
      const text='\r\n'+(context==='root'?'root@host:~# ':context==='away'?'devops@other:~$ ':'devops@host:~$ ')
      send({id,type:'data',data:btoa(text),bytes:text.length,prompt:true})
    }
    window.termdesk={
      window:{platform:'darwin',onGeometry:noop,bootstrap:async()=>({})},team:{onEvent:noop},
      onWorkspaceChange:noop,onVaultChange:noop,
      snapshot:async()=>({revision:1,data:{version:1,theme:'light',demo:false,groups:[],hosts}}),
      vault:{available:async()=>true,forHost:async()=>({id:'fake',kind:'password',name:'fixture'}),list:async()=>[]},
      ssh:{
        create:async host=>host.id,connect:async id=>send({id,type:'state',state:'connected',message:''}),
        onEvent:f=>{listeners.add(f);return ()=>listeners.delete(f)},ack:()=>{},history:async()=>[],resize:async()=>{},close:async()=>{},
        initializationUsed:async id=>{window.checks.push([id,'initializationUsed']);return false},
        isRootSession:async id=>{window.checks.push([id,'isRootSession']);return false},
        operation:async(id,kind)=>{
          if(kind==='performance'){
            const n=++window.samples[id]
            return {cpu:{cores:2,total:1000*n,idle:500*n},memory:{used:1,total:2},disks:[],network:{time:n*2,interfaces:[]}}
          }
          window.checks.push([id,kind])
          const root=contexts[id]==='root'
          if(kind==='terminalStatus')return {root,restricted:contexts[id]==='away'}
          if(kind==='firewall')return {manager:'ufw',peer:'192.0.2.10',port:22,permissionDenied:!root,
            active:root?true:null,status:root?'Status: active':'',interfaces:[]}
          throw Error('Unexpected operation '+kind)
        }
      }
    }
  })
  await page.goto(server.resolvedUrls.local[0]+'fixture.html')
  const tab=name=>page.locator('.top-session-tab.online').filter({hasText:name})
  const button=name=>page.getByRole('button',{name,exact:true})
  const take=()=>page.evaluate(()=>window.checks.splice(0))
  const roundTrip=async()=>{
    await tab('beta').click()
    await tab('alpha').click()
    await page.waitForTimeout(120)
    assert.deepEqual(await take(),[])
  }
  for(const name of ['alpha','beta']){
    await page.getByRole('tab',{name:'主机库'}).click()
    await page.locator('.host-library-card').filter({hasText:name}).dblclick()
    await tab(name).waitFor()
    await page.waitForFunction(id=>window.samples[id]>0,name)
    await page.evaluate(id=>window.prompt(id,'user'),name)
  }
  const start=await page.evaluate(()=>window.samples)
  await page.waitForFunction(start=>window.samples.alpha>=start.alpha+2 && window.samples.beta>=start.beta+2,start)
  assert.deepEqual(await take(),[['alpha','terminalStatus'],['beta','terminalStatus']])
  await tab('alpha').click()
  assert.equal(await page.locator('.performance:visible .status').textContent(),'实时')
  await roundTrip()
  await button('防火墙快捷设置').click()
  const notice=page.getByText('需要当前终端具备 root 权限')
  await notice.waitFor()
  assert.deepEqual(await take(),[['alpha','firewall']])
  await roundTrip()
  await tab('beta').click()
  await page.evaluate(()=>window.prompt('alpha','root'))
  await page.waitForFunction(()=>window.checks.some(([,kind])=>kind==='firewall'))
  await tab('alpha').click()
  await page.getByText('已启用',{exact:true}).waitFor()
  assert.deepEqual(await take(),[['alpha','terminalStatus'],['alpha','firewall']])
  await button('添加入站规则').click()
  const rule=page.getByRole('dialog',{name:'添加防火墙规则'})
  await rule.getByLabel('目标端口').fill('8443')
  await page.keyboard.press('Control+Tab')
  await rule.waitFor({state:'hidden'})
  assert(await tab('beta').evaluate(el=>el.classList.contains('selected')))
  await tab('alpha').click()
  await rule.waitFor()
  assert.equal(await rule.getByLabel('目标端口').inputValue(),'8443')
  await rule.getByRole('button',{name:'取消',exact:true}).click()
  assert.deepEqual(await take(),[])
  await button('运维工具').click()
  await button('一键初始化').waitFor()
  assert.deepEqual(await take(),[['alpha','initializationUsed']])
  await roundTrip()
  await button('一键初始化').click()
  const user=page.getByRole('textbox',{name:'用户名',exact:true})
  await user.fill('staging')
  await button('显示 root 密码').click()
  await button('隐藏 root 密码').waitFor()
  await take()
  await roundTrip()
  assert.equal(await user.inputValue(),'staging')
  assert.equal(await page.getByLabel('root 新密码',{exact:true}).getAttribute('type'),'password')
  await page.evaluate(()=>window.prompt('alpha','user'))
  await notice.waitFor()
  assert(await user.isDisabled())
  await page.evaluate(()=>window.prompt('alpha','away'))
  await page.waitForFunction(()=>document.querySelector('.terminal-pane.focused [aria-label="运维工具"]')?.disabled)
  assert(await button('防火墙快捷设置').isDisabled())
  await page.evaluate(()=>window.prompt('alpha','user'))
  await page.waitForFunction(()=>!document.querySelector('.terminal-pane.focused [aria-label="运维工具"]')?.disabled)
  assert.deepEqual((await take()).filter(([,kind])=>kind==='terminalStatus'),Array(3).fill(['alpha','terminalStatus']))
  assert.deepEqual(errors,[])
  console.log('PASS: both sessions sample continuously, tab switches preserve state without probes, privilege and SSH transitions update the right panel')
}finally{await browser?.close();await server.close()}
