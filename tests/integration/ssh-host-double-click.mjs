// Drive the host library and xterm renderer using an isolated workspace and a mock SSH bridge.
import assert from 'node:assert/strict'
import {pathToFileURL} from 'node:url'
import {createServer} from 'vite'

const {chromium}=await import(process.env.TERMDESK_PLAYWRIGHT_MODULE
  ? pathToFileURL(process.env.TERMDESK_PLAYWRIGHT_MODULE).href : 'playwright')
const server=await createServer({configFile:'config/vite.web.config.ts',server:{host:'127.0.0.1',port:5193,strictPort:false}})
let browser
try {
  await server.listen()
  browser=await chromium.launch({channel:'chrome',headless:true})
  const page=await browser.newPage()
  page.setDefaultTimeout(7000)
  const errors=[]
  page.on('pageerror',error=>{errors.push(error.message);console.error(error.message)})
  await page.addInitScript(()=>{
    const host={id:'saved-ssh',name:'Saved SSH',address:'127.0.0.1',protocol:'ssh',port:22222,username:'root',auth:'password',tags:[],group:'',favorite:false,note:''}
    localStorage.setItem('termdesk-preview-v1',JSON.stringify({version:1,hosts:[host,{...host,id:'manual-ssh',name:'Manual SSH'}],groups:[],theme:'dark',demo:false}))
  })
  await page.goto(server.resolvedUrls.local[0])
  const card=name=>page.locator('.host-library-card').filter({hasText:name})
  await card('Saved SSH').waitFor()
  await page.evaluate(()=>{
    let next=0
    const listeners=new Set()
    const bound={id:'bound',name:'fixture',kind:'password',username:'root',hosts:[]}
    window.attempts=[];window.writes=[]
    window.termdesk={
      vault:{available:async()=>true,forHost:async host=>host.id==='saved-ssh'?bound:null,list:async()=>[bound]},
      ssh:{create:async host=>{window.attempts.push({host});return String(++next)},
        write:async(id,data)=>window.writes.push([id,data]),resize:async()=>{},close:async()=>{},history:async()=>[],
        onEvent:fn=>{listeners.add(fn);return ()=>listeners.delete(fn)},
        connect:async(id,auth)=>{window.attempts[Number(id)-1].auth={...auth};for(const fn of listeners)fn({id,type:'state',state:'connected',message:''})}}
    }
  })
  for(let i=1;i<=2;i++){
    await page.getByRole('tab',{name:'主机库',exact:true}).click()
    await card('Saved SSH').dblclick()
    await page.waitForFunction(n=>document.querySelectorAll('.top-session-tab.online').length===n,i,{timeout:7000})
  }
  await page.locator('.xterm-screen:visible').click()
  await page.keyboard.press('Control+f')
  await page.keyboard.press('Control+j')
  assert.deepEqual(await page.evaluate(()=>window.writes),[['2','\x06'],['2','\n']])
  assert.equal(await page.locator('.xterm-helper-textarea:focus').count(),1)
  assert.equal(await page.locator('.terminal-search:visible,.tab-jump:visible').count(),0)
  await page.locator('.xterm-screen:visible').click({button:'right'})
  await page.getByRole('menuitem',{name:'粘贴',exact:true}).waitFor()
  await page.keyboard.press('Escape')
  await page.getByRole('tab',{name:'主机库',exact:true}).click()
  await card('Manual SSH').dblclick()
  await page.getByRole('heading',{name:'选择协议',exact:true}).waitFor()
  await page.waitForSelector('.terminal-pane:visible .xterm',{state:'attached'})
  const attempts=await page.evaluate(()=>window.attempts)
  assert.deepEqual(attempts.map(({host,auth})=>[host.id,host.port,host.username,auth]),Array(2).fill(['saved-ssh',22222,'root',{useSaved:true}]))
  assert.deepEqual(errors,[])
  console.log('PASS: double-click uses the bound credential in two independent terminals and preserves manual setup for unbound hosts')
} finally {await browser?.close();await server.close()}
