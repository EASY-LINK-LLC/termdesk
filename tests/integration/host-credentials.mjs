// Isolated renderer, synthetic metadata only. No real vault or network connections.
import assert from 'node:assert/strict'
import { createServer } from 'vite'
import { pathToFileURL } from 'node:url'
const { chromium } = await import(process.env.TERMDESK_PLAYWRIGHT_MODULE
  ? pathToFileURL(process.env.TERMDESK_PLAYWRIGHT_MODULE).href : 'playwright')
const fixture=`
import { createApp, h, ref } from 'vue'
import Setup from '/src/components/ConnectionSetup.vue'
import { securityState } from '/src/security'
import '/src/styles.css'
securityState.locked=false
const api=window.termdesk,host=(await api.snapshot()).data.hosts[0],bound=await api.vault.forHost(host)
const credentials=(await api.vault.list()).map(item=>item.id===bound.id?bound:item)
const selected=ref(bound.id)
createApp({render:()=>h(Setup,{
  host,credentials,logs:[],state:'error',
  secure:true,canSave:true,busy:false,credentialId:selected.value,initialCredentialId:bound.id,
  'onUpdate:credentialId':id=>selected.value=id,onConnect:request=>window.request=request
})}).mount('#fixture')
`
const server=await createServer({configFile:'config/vite.web.config.ts',server:{host:'127.0.0.1',port:0},plugins:[{
 name:'credential-editor-fixture',resolveId:id=>id==='/fixture.js'?id:null,load:id=>id==='/fixture.js'?fixture:null,
 configureServer(s){s.middlewares.use('/fixture.html',(_req,res)=>{
  res.setHeader('Content-Type','text/html')
  res.end('<div id="fixture" style="height:800px"></div><script type="module" src="/fixture.js"></script>')
 })}
}]})
let browser
try {
 await server.listen()
 browser=await chromium.launch({channel:'chrome',headless:true})
 const page=await browser.newPage({viewport:{width:1152,height:860}})
 const errors=[]
 page.on('pageerror',e=>errors.push(e.message))
 page.setDefaultTimeout(5000)
 await page.addInitScript(()=>{
  localStorage.setItem('termdesk-terminal-preferences-v1',JSON.stringify({theme:'light',fontSize:14}))
  const state=async()=>({configured:true,locked:false,lockMinutes:5})
  const host={id:'test',name:'SSH 测试主机',username:'devops',protocol:'ssh',auth:'key',address:'192.0.2.1',port:22,group:'',tags:[],note:'',favorite:false}
  let data={version:1,groups:[],demo:false,theme:'light',hosts:[host]},revision=1
  const a='fido:'+'a'.repeat(64),b='fido:'+'b'.repeat(64)
  const items=[['p1','密码一'],['k1','私钥一'],[a,'master'],['k2','私钥二'],['p2','密码二'],[b,'standby'],['k3','重复公钥'],['k4','其他账号']].map(([id,name])=>({
   id,name,username:id==='k4'?'alice':'devops',kind:id.startsWith('p')?'password':'key',fingerprint:id==='k3'?'k1':id
  }))
  window.bound=[a,b]
  const list=()=>items.map(item=>({...item,hosts:window.bound.includes(item.id)?[{...host,primary:item.id===window.bound[0]}]:[]}))
  window.termdesk={
   security:{status:state,setup:state,unlock:state,lock:state,setLockMinutes:state,changePassword:state,activity:async()=>{},onChange:()=>()=>{},onYubiKeyPrompt:()=>()=>{}},
   snapshot:async()=>({revision,data}),save:async next=>{data=next;return {revision:++revision,data}},
   onWorkspaceChange:()=>()=>{},onVaultChange:()=>()=>{},
   vault:{available:async()=>true,yubiKeyHostIds:async()=>window.bound[0]?.startsWith('fido:')?['test']:[],
    list:async()=>list(),forHost:async()=>{
     if(window.failRead){window.failRead=false;throw Error('模拟回读失败')}
     return window.bound.length?{...list().find(i=>i.id===window.bound[0]),alternates:window.bound.slice(1)}:null},
    bind:async(_,id,expected,others=[])=>{
     if(window.fail)throw Error('模拟保存失败')
     if(JSON.stringify(Array.isArray(expected)?expected:expected?[expected]:[])!==JSON.stringify(window.bound))throw Error('绑定已改变')
     window.bound=id?[id,...others]:[]
    }}
  }
 })
 await page.goto(server.resolvedUrls.local[0])
 const dialog=page.getByRole('dialog')
 const field=name=>dialog.getByLabel(name,{exact:true})
 const picker=field('已保存凭据')
 const option=name=>page.getByRole('option',{name:new RegExp('^'+name)})
 const edit=async()=>{await page.locator('.host-library-card').first().press('e');await picker.waitFor()}
 const close=async()=>{await picker.press('Escape');await page.getByRole('listbox').waitFor({state:'hidden'})}
 const dismissTip=async text=>{
  const tip=page.locator('.operation-tip').filter({hasText:text})
  await tip.waitFor()
  assert(await tip.evaluate(el=>{
   const r=el.getBoundingClientRect()
   return Math.abs(r.x+r.width/2-innerWidth/2)<2 && Math.abs(r.y+r.height/2-innerHeight/2)<2
  }))
  await tip.click()
 }
 const save=async()=>{
  await dialog.getByText('保存主机',{exact:true}).click()
  await dialog.waitFor({state:'hidden'})
  await dismissTip('主机配置已更新')
 }
 const selection=()=>page.evaluate(()=>window.bound)
 const method=field('认证方式')
 const switchTo=async name=>{
  await method.click()
  await page.getByRole('option',{name,exact:true}).click()
  await method.filter({hasText:name}).waitFor()
  assert.equal(await picker.inputValue(),name==='YubiKey FIDO2'?'':'连接时输入')
  assert(await field('用户名').isEditable())
 }
 await page.getByText('新增 Linux SSH',{exact:true}).click()
 assert.equal((await method.innerText()).trim(),'密码')
 await method.click()
 assert.deepEqual((await page.getByRole('option').allInnerTexts()).map(s=>s.trim()),['密码','SSH 密钥','YubiKey FIDO2'])
 await page.getByRole('option',{name:'YubiKey FIDO2',exact:true}).click()
 await dialog.getByText('取消',{exact:true}).click()
 await edit()
 assert.equal((await method.innerText()).trim(),'YubiKey FIDO2')
 assert.equal(await dialog.getByText(/其他yubikey/i).count(),0)
 for(const name of ['用户名','认证方式'])assert((await field(name).boundingBox()).y<(await picker.boundingBox()).y)
 assert.equal(await picker.inputValue(),'master · devops、standby · devops')
 await picker.click()
 await option('master').waitFor()
 const visibleNames=()=>page.locator('.searchable-options [role=option]:visible .termdesk-select-item-label').allTextContents()
 const liveKeys=async expected=>{
  assert.equal(await picker.getAttribute('aria-expanded'),'true')
  assert.equal(await picker.inputValue(),'')
  assert.equal(await picker.getAttribute('placeholder'),expected||'搜索名称、账号或类型')
 }
 assert.deepEqual(await visibleNames(),['master · devops','standby · devops'])
 await liveKeys('master · devops、standby · devops')
 if(process.env.TERMDESK_PICKER_PREVIEW)await page.screenshot({path:process.env.TERMDESK_PICKER_PREVIEW})
 await picker.fill('standby')
 await option('master').waitFor({state:'hidden'})
 assert.deepEqual(await visibleNames(),['standby · devops'])
 await picker.fill('')
 await option('master').waitFor()
 assert.equal(await page.locator('.searchable-options [aria-selected=true]').count(),2)
 await option('master').click()
 await liveKeys('standby · devops')
 await close()
 assert.equal(await picker.inputValue(),'standby · devops')
 await save()
 assert.deepEqual(await selection(),['fido:'+'b'.repeat(64)])
 await edit()
 await picker.click()
 await option('master').click()
 await liveKeys('standby · devops、master · devops')
 await close()
 await save()
 assert.deepEqual(await selection(),['fido:'+'b'.repeat(64),'fido:'+'a'.repeat(64)])
 await edit()
 await switchTo('SSH 密钥')
 await picker.click()
 await option('私钥一').waitFor()
 assert.deepEqual(await visibleNames(),['连接时输入','私钥一 · devops','私钥二 · devops','重复公钥 · devops','其他账号 · alice'])
 await option('私钥一').click()
 assert.equal(await picker.inputValue(),'私钥一 · devops')
 await picker.click()
 await picker.fill('私钥二')
 await picker.press('Enter')
 await page.getByRole('listbox').waitFor({state:'hidden'})
 assert.equal(await picker.inputValue(),'私钥二 · devops')
 await save()
 assert.deepEqual(await selection(),['k2'])
 await edit()
 assert.equal((await method.innerText()).trim(),'SSH 密钥')
 await page.setViewportSize({width:480,height:540})
 await picker.scrollIntoViewIfNeeded()
 assert(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth))
 await picker.click()
 await option('其他账号').click()
 assert.equal(await field('用户名').inputValue(),'alice')
 assert.equal(await picker.inputValue(),'其他账号 · alice')
 await switchTo('密码')
 await picker.click()
 await option('密码一').waitFor()
 assert.deepEqual(await visibleNames(),['连接时输入','密码一 · devops','密码二 · devops'])
 await option('密码一').click()
 await picker.click()
 await option('密码二').click()
 assert.equal(await picker.inputValue(),'密码二 · devops')
 assert.equal((await method.innerText()).trim(),'密码')
 await page.evaluate(()=>window.fail=true)
 await dialog.getByText('保存主机',{exact:true}).click()
 await dismissTip('模拟保存失败')
 assert.deepEqual(await selection(),['k2'])
 await page.evaluate(()=>window.fail=false)
 await save()
 assert.deepEqual(await selection(),['p2'])
 await edit()
 await picker.click()
 await option('连接时输入').click()
 assert(await field('用户名').isEditable())
 await dialog.getByText('取消',{exact:true}).click()
 assert.deepEqual(await selection(),['p2'])
 await edit()
 await switchTo('YubiKey FIDO2')
 await picker.click()
 await option('master').click()
 await option('standby').click()
 await option('master').click()
 await option('standby').click()
 await liveKeys('')
 await close()
 assert.equal(await picker.inputValue(),'')
 await dialog.getByText('保存主机',{exact:true}).click()
 await dismissTip('请选择已登记')
 assert.deepEqual(await selection(),['p2'])
 await picker.click()
 await option('standby').click()
 await close()
 await switchTo('SSH 密钥')
 await picker.click()
 await option('私钥二').click()
 await switchTo('YubiKey FIDO2')
 await picker.click()
 await option('standby').click()
 await option('master').click()
 await close()
 await page.evaluate(()=>window.failRead=true)
 await dialog.getByText('保存主机',{exact:true}).click()
 await dismissTip('模拟回读失败')
 assert.deepEqual(await selection(),['fido:'+'b'.repeat(64),'fido:'+'a'.repeat(64)])
 await save()
 await edit()
 assert.equal(await picker.inputValue(),'standby · devops、master · devops')
 await field('连接协议').click()
 await page.getByRole('option',{name:'RDP',exact:true}).click()
 await picker.click()
 assert.equal(await option('私钥').count(),0)
 assert.equal(await option('master').count(),0)
 await option('密码一').click()
 assert.equal(await picker.inputValue(),'密码一 · devops')
 await dialog.getByText('取消',{exact:true}).click()
 assert.deepEqual(await selection(),['fido:'+'b'.repeat(64),'fido:'+'a'.repeat(64)])
 await page.setViewportSize({width:1200,height:850})
 await page.goto(server.resolvedUrls.local[0]+'fixture.html')
 await page.getByRole('button',{name:'编辑主机',exact:true}).click()
 const side=page.locator('.setup-host-editor')
 const sidePicker=side.getByLabel('已保存凭据',{exact:true})
 assert.equal(await sidePicker.inputValue(),'master · devops、standby · devops')
 const changeMethod=async name=>{
  await page.getByLabel('认证方式',{exact:true}).click()
  await page.getByRole('option',{name,exact:true}).click()
 }
 await changeMethod('SSH 密钥')
 assert.equal(await sidePicker.inputValue(),'连接时输入')
 await sidePicker.click()
 await option('私钥一').click()
 await changeMethod('YubiKey FIDO2')
 assert.equal(await sidePicker.inputValue(),'')
 await sidePicker.click()
 await option('standby').click()
 await option('master').click()
 await sidePicker.press('Escape')
 await side.getByText('保存并连接',{exact:true}).click()
 const [a,b]=await selection()
 assert.deepEqual(await page.evaluate(()=>window.request.keys),{expected:[a,b],alternates:[a]})
 assert.equal(await page.evaluate(()=>window.request.credentialId),b)
 assert.deepEqual(errors,[])
 console.log('Passed host credential layout, method filtering and reset, search, single password/SSH and multiple FIDO keys, save/reopen, narrow view, failure and retry.')
}finally{await browser?.close();await server.close()}
