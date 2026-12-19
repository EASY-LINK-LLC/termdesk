// Real Vue and xterm, with a fixture bridge. Never connect to a user host.
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { createServer } from 'vite'
const {chromium}=await import(process.env.TERMDESK_PLAYWRIGHT_MODULE?pathToFileURL(process.env.TERMDESK_PLAYWRIGHT_MODULE).href:'playwright')
const entry=`
import {createApp} from 'vue'
import SshWorkspace from '/src/components/SshWorkspace.vue'
import '/src/styles.css'
import '/src/components/operations/operations.css'
import {securityState} from '/src/security.ts'
securityState.locked=false
const host={id:'fixture',name:'A',address:'fixture.invalid',port:22,username:'root',auth:'password',tags:[],group:'',note:'',favorite:false}
createApp(SshWorkspace,{host,hosts:[],groups:[],vaultRevision:0,firewallTemplates:[],active:true,visible:true,initialCredentialId:'fixture',
  onRoute:host=>window.target=host?.address??'A',onSession:id=>window.current=id}).mount('#fixture')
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
   const out=(id,text)=>send({id,type:'data',data:btoa(text),bytes:text.length})
   const ready=id=>{send({id,type:'state',state:'connected',message:''});out(id,'fixture $ ')}
   const key='fido:'+'a'.repeat(64)
   window.hops=[];window.reads=[];window.writes=[];window.closedSessions=[]
   window.termdesk={vault:{available:async()=>true,forHost:async()=>null,list:async()=>[{id:key,name:'Key',kind:'key',username:'devops',hosts:[]}]},ssh:{
    create:async(host,mode,via)=>{window.hops.push([host.address,host.port,via]);return String(window.hops.length)},
    connect:async(id,auth)=>{
      if(id==='1')ready(id)
      else if(id==='4')send({id,type:'state',state:'error',message:'fixture failure'})
      else if(auth.credentialId===key){send({id,type:'state',state:'authenticating',message:'fixture'});send({id,type:'fido-pin'})}
    },
    submitPin:async id=>ready(id),resize:async()=>{},close:async id=>{window.closedSessions.push(id)},history:async()=>[],ack:()=>{},
    prepareJump:async id=>{out(id,'\r\nfixture $ ');return id.repeat(64)},
    onEvent:f=>{listeners.add(f);return ()=>listeners.delete(f)},
    write:async(id,text)=>{
     window.writes.push([id,text])
     if(text==='\r')send({id,type:'state',state:'closed',message:''})
     else out(id,text)
    },
    operation:async(id,kind)=>{
      window.reads.push([id,kind])
      if(kind==='performance')return {cpu:{cores:2,total:1000,idle:500},memory:{used:1,total:2},disks:[],network:{time:1,defaultName:'eth0',interfaces:[]}}
      throw Error('fixture unsupported')
    }
   }}
 })
 await page.goto(server.resolvedUrls.local[0]+'fixture.html')
 const wait=async id=>{
   await page.waitForFunction(id=>window.current===id&&window.reads.at(-1)?.[0]===id,id)
   await page.locator('.xterm:visible').click()
   await page.waitForTimeout(140)
 }
 async function enter(command){await page.keyboard.type(command);await page.keyboard.press('Enter')}
 async function jump(command,id){
   await enter(command)
   const pin=page.getByLabel('YubiKey FIDO2 PIN')
   await pin.fill('fixture')
   await pin.press('Enter')
   await wait(id)
 }
 await wait('1')
 await jump('ssh -p 32221 devops@127.0.0.1','2')
 await jump('ssh devops@internal','3')
 assert.match(await page.locator('.jump-path').innerText(),/A → devops@127.0.0.1:32221 → devops@internal:22/)
 assert.deepEqual(await page.evaluate(()=>window.hops),[['fixture.invalid',22,undefined],['127.0.0.1',32221,'1'],['internal',22,'2']])
 assert.equal(await page.evaluate(()=>window.writes.some(([,t])=>t==='\r')),false)
 await enter('exit');await wait('2')
 await enter('exit');await wait('1')
 await enter('ssh devops@failed')
 await page.waitForFunction(()=>window.closedSessions.includes('4'))
 await wait('1')
 await enter('ssh devops@cancel')
 await page.getByRole('button',{name:'取消',exact:true}).click()
 await page.waitForFunction(()=>window.closedSessions.includes('5'))
 await wait('1')
 assert.deepEqual(await page.evaluate(()=>window.closedSessions),['3','2','4','5'])
 assert.deepEqual(errors,[])
 console.log('SSH workspace A → B → C → B → A, PIN, cancellation and failure passed')
}finally{await browser?.close();await server.close()}
