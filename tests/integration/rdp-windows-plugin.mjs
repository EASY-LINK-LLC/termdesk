// Built renderer with a simulated ActiveX bridge. No real clipboard or connection.
import assert from 'node:assert/strict'
import {fileURLToPath, pathToFileURL} from 'node:url'
import {join} from 'node:path'

const root = fileURLToPath(new URL('../../', import.meta.url))
const {chromium} = await import(pathToFileURL(process.env.TERMDESK_PLAYWRIGHT_MODULE || join(root,'node_modules/playwright/index.mjs')).href)
const renderer = join(process.env.TERMDESK_TEST_OUT || join(root,'out'), 'renderer')
const b = await chromium.launch({headless:true, executablePath:process.env.TERMDESK_CHROMIUM_EXECUTABLE || undefined})
const page=await b.newPage({viewport:{width:1400,height:860}})
const errors=[]
page.setDefaultTimeout(8000)
page.on('pageerror',e=>errors.push(e.message))
await page.addInitScript(()=>{
 const listen=()=>()=>{}, empty=async()=>[],subscribers=[]
 const fixture={calls:[],visible:false,active:null}
 window.fixture=fixture
 const host={id:'rdp-test',protocol:'rdp',address:'127.0.0.1',port:3389,username:'fixture',domain:'fixture',name:'Windows fixture',group:'',tags:[],favorite:false,note:'',auth:'password'}
 window.termdesk={
 security:{status:async()=>({configured:true,locked:false,lockMinutes:5}),onChange:listen,setup:empty,unlock:empty,lock:empty,setLockMinutes:empty,changePassword:empty,activity:()=>{}},
 window:{platform:'win32',bootstrap:empty},onWorkspaceChange:listen,onVaultChange:listen,snapshot:async()=>({revision:1,data:{version:1,hosts:[host],groups:[],theme:'dark',demo:false}}),
 vault:{forHost:async()=>null,list:empty},snippets:{list:empty},files:{onTransfer:listen,transfers:empty,home:async()=>null},
 rdp:{info:async()=>({platform:'win32',backend:'fixture',rendering:'native',available:true}),activate:async id=>{fixture.active=id;fixture.calls.push('activate')},
 bounds:async v=>{fixture.visible=v.visible;fixture.calls.push('bounds-'+v.visible)},obstruct:empty,releaseInput:empty,close:empty,
 onEvent:f=>{subscribers.push(f);return ()=>{}},fileList:async()=>null,
 connect:async()=>{const t=setInterval(()=>{if(!fixture.visible)return;clearInterval(t);subscribers.forEach(f=>f({id:'session-1',type:'state',state:'connected'}))},50);return {id:'session-1'}},
 sendFilePlugin:async id=>{fixture.calls.push('plugin');fixture.target=id;fixture.atClick=fixture.active;fixture.dom=!!document.querySelector('.rdp-native-viewport')?.getClientRects().length}
 }}
})
try {
  await page.route('**/*',route=>route.fulfill({path:join(renderer,new URL(route.request().url()).pathname)}))
  await page.goto('http://localhost/index.html')
  await page.getByRole('tab',{name:'SFTP',exact:true}).click()
  const right=page.locator('[data-side=right]')
  await right.getByRole('button',{name:'选择主机'}).click()
  await right.locator('.picker-row').filter({hasText:'Windows fixture'}).dblclick()
  await right.locator('input[type=password]').fill('temporary-fixture')
  await right.getByRole('button',{name:'连接',exact:true}).click()
  await right.getByRole('button',{name:'准备 Windows 插件'}).click()
  await page.waitForFunction(()=>window.fixture.visible&&window.fixture.target)
  const state=await page.evaluate(()=>window.fixture)
  assert.ok(state.calls.includes('bounds-false'))
  assert.equal(state.target,'session-1')
  assert.equal(state.atClick,state.target)
  assert.equal(state.calls.filter(c=>c==='plugin').length,1)
  assert.equal(state.dom,true)
  assert.deepEqual(errors,[])
  console.log('PASS Windows prepare plugin -> correct visible desktop, one request')
} finally { await b.close() }
