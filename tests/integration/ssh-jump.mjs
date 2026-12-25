// Real Vue and xterm, with a fixture bridge. Never connect to a user host.
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { createServer } from 'vite'
const {chromium}=await import(process.env.TERMDESK_PLAYWRIGHT_MODULE?pathToFileURL(process.env.TERMDESK_PLAYWRIGHT_MODULE).href:'playwright')
const entry=`
import {createApp} from 'vue'
import ConnectionView from '/src/components/ConnectionView.vue'
import '/src/styles.css'
import '/src/components/operations/operations.css'
import {securityState} from '/src/security.ts'
securityState.locked=false
const host={id:'fixture',name:'A',address:'fixture.invalid',port:22,username:'root',auth:'password',tags:[],group:'',note:'',favorite:false}
createApp(ConnectionView,{host,groups:[],vaultRevision:0,firewallTemplates:[],active:true,visible:true,initialCredentialId:'fixture',
  onSession:id=>window.current=id}).mount('#fixture')
`
const server=await createServer({configFile:'config/vite.web.config.ts',server:{host:'127.0.0.1',port:5190,strictPort:false},plugins:[{
 name:'jump-fixture',resolveId:id=>id==='/fixture.js'?id:null,load:id=>id==='/fixture.js'?entry:null,
 configureServer(s){s.middlewares.use('/fixture.html',(_req,res)=>{
  res.setHeader('Content-Type','text/html')
  res.end('<div id="terminal-title-actions"></div><div id="fixture" class="terminal-pane" style="display:flex;height:800px;width:100vw;min-width:0"></div><script type="module" src="/fixture.js"></script>')
 })}
}]})
let browser
try{
 await server.listen()
 browser=await chromium.launch({channel:'chrome',headless:true})
 const page=await browser.newPage({viewport:{width:1280,height:900}})
 page.setDefaultTimeout(6000)
 const errors=[]
 page.on('pageerror',e=>errors.push(e.message))
 await page.addInitScript(()=>{
   const listeners=new Set(),send=e=>listeners.forEach(f=>f(e))
   const out=(id,text)=>send({id,type:'data',data:btoa(text),bytes:text.length,prompt:text.endsWith('$ ')})
   window.remote=text=>out('1',text)
   const ready=id=>{send({id,type:'state',state:'connected',message:''});out(id,'fixture $ ')}
   window.setLocked=locked=>send({id:'1',type:'terminal-input-lock',locked})
   window.answers=[]
   window.forward=(enabled,stage,id='1',matchedEndpoint)=>send({id,type:'hardware-forwarding',state:{enabled,available:true,
     request:stage?{stage,requestId:'fixture-request',matchedEndpoint,username:'devops',
       fingerprint:'SHA256:'+'H'.repeat(43),keyFingerprint:'SHA256:'+'K'.repeat(43)}:undefined}})
   window.sessions=[];window.reads=[];window.writes=[];window.closedSessions=[];window.restricted=false
   window.termdesk={vault:{available:async()=>true,forHost:async()=>null,list:async()=>[]},ssh:{
    create:async(host,mode)=>{window.sessions.push([host.address,host.port,mode]);return String(window.sessions.length)},
    connect:async id=>ready(id),
    setHardwareForwarding:async(id,enabled)=>{
      if(window.failSwitch)throw Error('会话已结束')
      window.forward(enabled,null,id)
    },
    answerForwarding:async(id,request,answer,pin)=>{
      window.answers.push([id,request,answer,!!pin])
      window.forward(true,answer==='confirm'?'pin':answer==='pin'?'touch':undefined,id)
    },
    resize:async()=>{},close:async id=>{window.closedSessions.push(id)},history:async()=>[],ack:()=>{},
    onEvent:f=>{listeners.add(f);return ()=>listeners.delete(f)},
    write:async(id,text)=>{
     window.writes.push([id,text])
     out(id,text==='\r'?'\r\nfixture $ ':text)
    },
    operation:async(id,kind)=>{
      window.reads.push([id,kind])
      if(kind==='terminalStatus')return {restricted:window.restricted,root:true}
      if(kind==='performance')return {cpu:{cores:2,total:1000,idle:500},memory:{used:1,total:2},disks:[],network:{time:1,defaultName:'eth0',interfaces:[]}}
      throw Error('fixture unsupported')
    }
   }}
 })
 await page.goto(server.resolvedUrls.local[0]+'fixture.html')
 await page.waitForFunction(()=>window.current==='1'&&window.reads.at(-1)?.[0]==='1')
 await page.locator('.xterm:visible').click()
 await page.evaluate(()=>window.setLocked(true))
 await page.getByText('运维操作正在使用当前终端，输入已暂停').waitFor()
 await page.keyboard.type('temporary')
 await page.keyboard.press('Control+j')
 await page.keyboard.press('Enter')
 await page.locator('.xterm-container').evaluate(el=>{
   const clipboardData=new DataTransfer()
   clipboardData.setData('text/plain','must not enter')
   el.dispatchEvent(new ClipboardEvent('paste',{clipboardData,bubbles:true,cancelable:true}))
 })
 await page.evaluate(()=>window.setLocked(false))
 await page.getByText('运维操作正在使用当前终端，输入已暂停').waitFor({state:'hidden'})
 assert.deepEqual(await page.evaluate(()=>window.writes),[])
 const prompt=page.locator('.xterm-rows').getByText('fixture $',{exact:true})
 const tools=page.getByRole('button',{name:'运维工具',exact:true})
 const firewall=page.getByRole('button',{name:'防火墙快捷设置',exact:true})
 const performance=page.getByRole('button',{name:'机器性能',exact:true})
 await tools.click()
 await page.getByText('常用功能',{exact:true}).waitFor()
 await page.getByText('常用软件',{exact:true}).waitFor()
 const toggle=page.getByRole('switch',{name:'硬件钥匙转发'})
 const stop=page.getByRole('button',{name:'关闭硬件钥匙转发'})
 assert(await toggle.isDisabled())
 await page.evaluate(()=>{window.forward(true,null,'other');window.forward(false);window.failSwitch=true})
 assert.equal(await toggle.getAttribute('aria-checked'),'false')
 await toggle.click()
 assert.equal(await toggle.getAttribute('aria-checked'),'false')
 await page.evaluate(()=>window.failSwitch=false)
 await toggle.click()
 await stop.waitFor()
 assert.equal(await toggle.getAttribute('aria-checked'),'true')
 assert(await toggle.evaluate(el=>el.scrollWidth<=el.clientWidth))
 await page.evaluate(()=>window.forward(true,'confirm','1','[server1]:22'))
 await page.getByRole('dialog').getByText('[server1]:22',{exact:true}).waitFor()
 await page.getByRole('dialog').getByRole('button',{name:'关闭转发'}).click()
 await stop.waitFor({state:'hidden'})
 await toggle.click()
 await toggle.click()
 await stop.waitFor({state:'hidden'})
 await toggle.click()
 await stop.waitFor()
 assert.deepEqual(await page.evaluate(()=>window.writes),[])
 await page.locator('.xterm:visible').click()
 let expected=''
 const checks=()=>page.evaluate(()=>window.reads.filter(([,kind])=>kind==='terminalStatus').length)
 assert.equal(await checks(),1)
 for(const command of ['','ls','pwd','cd /tmp','echo ssh server1','sudo -v','sudo ls','ssh-keygen -l','ssh -G server1','ssh -V','su -c id','']){
   await page.keyboard.type(command)
   await page.keyboard.press('Enter')
   expected+=command+'\r'
   await page.waitForTimeout(120)
   assert.equal(await checks(),1,'unexpected status read for '+JSON.stringify(command))
 }
 assert.equal(await page.evaluate(()=>window.writes.map(([,text])=>text).join('')),expected)
 const commands=['ssh server1','ssh devops@internal','ssh -p 2222 root@192.168.1.100',
                 'ssh -p 2222 -l root -- 192.168.1.100','ssh -J gateway server1','exit']
 for(const command of commands){
   await prompt.last().waitFor()
   await page.keyboard.type(command)
   await page.evaluate(value=>window.restricted=value,command!=='exit')
   await page.keyboard.press('Enter')
   expected+=command+'\r'
   if(command==='ssh server1'){
     await page.waitForFunction(()=>document.querySelector('[aria-label="运维工具"]').disabled)
     assert(await tools.isDisabled()&&await firewall.isDisabled())
     assert.equal(await checks(),2)
     await page.getByText('常用功能',{exact:true}).waitFor({state:'hidden'})
     assert.equal(await performance.getAttribute('aria-pressed'),'true')
     const modal=page.getByRole('dialog')
     await page.evaluate(()=>window.remote('Are you sure you want to continue connecting (yes/no/[fingerprint])? '))
     await page.locator('.xterm-rows').getByText('yes/no/[fingerprint]',{exact:false}).waitFor()
     assert.equal(await modal.count(),0)
     await page.keyboard.type('yes')
     await page.keyboard.press('Enter')
     assert.equal(await page.evaluate(()=>window.writes.map(([,text])=>text).join('')),expected+'yes\r')
     expected+='yes\r'
     assert.deepEqual(await page.evaluate(()=>window.answers),[])
     await page.evaluate(()=>window.forward(true,'confirm'))
     await modal.getByText('devops',{exact:true}).waitFor()
     await modal.getByText('SHA256:'+'H'.repeat(43),{exact:true}).waitFor()
     assert.equal(await modal.getByText('本地同指纹地址',{exact:false}).count(),0)
     assert(await modal.evaluate(el=>el.scrollWidth<=el.clientWidth))
     await modal.getByRole('button',{name:'允许本次登录'}).click()
     await modal.locator('input').fill('fixture')
     await modal.getByRole('button',{name:'验证'}).click()
     await modal.getByText('等待触摸 YubiKey').waitFor()
     await modal.getByRole('button',{name:'取消',exact:true}).click()
     await modal.waitFor({state:'hidden'})
     assert.deepEqual(await page.evaluate(()=>window.answers),['confirm','pin','cancel'].map(action=>['1','fixture-request',action,action==='pin']))
     await stop.click()
     await stop.waitFor({state:'hidden'})
     await page.locator('.xterm:visible').click()
   }
   if(command==='exit'){
     await page.waitForFunction(()=>!document.querySelector('[aria-label="运维工具"]').disabled)
     assert(await tools.isEnabled()&&await firewall.isEnabled())
   }
   assert.equal(await page.evaluate(()=>window.writes.map(([,text])=>text).join('')),expected)
 }
 // Simulate delayed authentication using only the remote echo. No keystroke
 // or clipboard event can be responsible for these status reads.
 await page.waitForTimeout(150)
 const start=await checks()
 await page.evaluate(()=>{window.restricted=true;window.remote('ssh server1\r\nPassword: ')})
 await page.waitForFunction(()=>document.querySelector('[aria-label="运维工具"]').disabled)
 assert.equal(await checks(),start+1)
 await page.evaluate(()=>{window.restricted=false;window.remote('\r\nfixture $ ')})
 await page.waitForFunction(()=>!document.querySelector('[aria-label="运维工具"]').disabled)
 assert.equal(await checks(),start+2)
 await page.evaluate(()=>window.remote('su\r\nPassword: '))
 await page.waitForTimeout(150)
 assert.equal(await checks(),start+2)
 await page.evaluate(()=>window.remote('\r\nfixture $ '))
 await page.waitForTimeout(150)
 assert.equal(await checks(),start+3)
 await page.evaluate(()=>window.remote('exit\r\nfixture $ '))
 await page.waitForTimeout(150)
 assert.equal(await checks(),start+4)
 await page.locator('.xterm-container').evaluate(el=>{
   const clipboardData=new DataTransfer()
   clipboardData.setData('text/plain','ssh server1')
   el.dispatchEvent(new ClipboardEvent('paste',{clipboardData,bubbles:true,cancelable:true}))
 })
 await page.keyboard.press('Enter')
 assert.equal(await page.evaluate(()=>window.writes.map(([,text])=>text).join('')),expected+'ssh server1\r')
 assert.deepEqual(await page.evaluate(()=>window.sessions),[['fixture.invalid',22,'terminal']])
 assert.ok(await page.evaluate(()=>window.writes.every(([id])=>id==='1')&&window.current==='1'))
 assert.deepEqual(await page.evaluate(()=>window.closedSessions),[])
 assert.deepEqual(errors,[])
 console.log('Zero status reads for normal commands and blank Enter. SSH commands and paste reached the original PTY with Enter, without interception or a second login')
}finally{await browser?.close();await server.close()}
