import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { createServer } from 'vite'
const { chromium } = await import(process.env.TERMDESK_PLAYWRIGHT_MODULE
  ? pathToFileURL(process.env.TERMDESK_PLAYWRIGHT_MODULE).href : 'playwright')
const entry = `
import {createApp,h,ref} from 'vue'
import Keys from '/src/components/AccountAuthorizedKeys.vue'
import Panel from '/src/components/LinuxAccountPanel.vue'
import {securityState} from '/src/security'
import '/src/styles.css'
securityState.locked=false
const keys=['主钥匙','备用钥匙','新钥匙','旅行钥匙'].map((name,id)=>({name,id:String(id),fingerprint:'SHA256:'+String(id).repeat(43)}))
const inventory=keys.slice(0,2).map(k=>({fingerprint:k.fingerprint,algorithm:'ED25519',restricted:false}))
window.calls=[]
const permitted=ref(false);window.authorize=()=>permitted.value=true
const direct=location.search==='?root'
const revision=ref(0)
window.input=()=>{permitted.value=false;revision.value++}
window.termdesk={vault:{list:async()=>['wallet','operator','devops'].map((username,id)=>({...keys[id],username,kind:'key',hosts:[]}))},ssh:{
 isRootSession:async()=>direct, terminalAccountRoot:async()=>direct || permitted.value, loginAccountAdminEnabled:async()=>false,
 createAccount:async(id,account)=>{
   if(account.rootPassword) {
     const {rootPassword,...fields}=account
     window.calls.push([id,fields,rootPassword.length>=32])
     return {...fields,keyStatus:'installed'}
   }
   window.calls.push([id,account])
   if(account.mode==='port')return {...account,portOnly:true,keyStatus:'skipped'}
   return {...account,keyStatus:'installed',pendingStep:'keys'}
 },
 retryAccountKey:async(id,username)=>({username,port:window.calls[0][1].port,credentialIds:['1'],keyStatus:'installed',sudo:false}),
 listAuthorizedAccountKeys:async()=>({revision:'a'.repeat(64),keys:inventory.slice()}),
 configureLoginAccount:async(...args)=>{
   window.calls.push(args); inventory.splice(0,1);inventory.push({...inventory[0],fingerprint:keys[2].fingerprint})
 }
}}
if(location.search) {
 const host={auth:'key',username:direct?'root':'wallet',address:'example.test',port:22}
 createApp({render:()=>h(Panel,{sessionId:'test',host,visible:true,shellRevision:revision.value,
   onPortSaved:(...args)=>window.calls.push(['port',...args]),onLoginSaved:()=>window.calls.push('saved'),onOpenAccount:(...args)=>window.calls.push(args)})}).mount('#fixture')
} else createApp({render:()=>h(Keys,{session:'test',username:'devops',endpoint:'devops@example.test',visible:true,refresh:0,
 permitted:permitted.value,checking:false,admin:'enabled',keys,keysLoading:false})}).mount('#fixture')
`
const server = await createServer({configFile:'config/vite.web.config.ts',server:{host:'127.0.0.1',port:5190,strictPort:false},plugins:[{
  name:'account-keys-fixture',
  resolveId(id){ if(id==='/fixture.js') return id },
  load(id){ if(id==='/fixture.js') return entry },
  configureServer(s){ s.middlewares.use('/fixture.html',(_,res)=>{
    res.setHeader('Content-Type','text/html')
    res.end('<div id="fixture"></div><script type="module" src="/fixture.js"></script>')
  }) }
}]})
let browser
try {
  await server.listen()
  browser = await chromium.launch({channel:'chrome',headless:true})
  const page = await browser.newPage({viewport:{width:1000,height:760}})
  page.setDefaultTimeout(5000)
  await page.goto(server.resolvedUrls.local[0]+'fixture.html')
  const button = name => page.getByRole('button',{name,exact:true})
  const dialog = page.getByRole('dialog')

  const row=(name)=>page.locator('.key-row').filter({hasText:name})
  const picker=page.getByRole('combobox',{name:'添加公钥'})
  const option=name=>page.getByRole('option',{name:new RegExp(name)})
  await picker.click()
  await page.getByRole('listbox').waitFor()
  assert.equal(await page.getByRole('option').count(),2)
  assert.equal(await option('主钥匙').count(),0)
  assert.equal(await row('新钥匙').count(),0)
  await option('新钥匙').click()
  await option('旅行钥匙').click()
  assert.equal(await option('新钥匙').getAttribute('data-state'),'checked')
  assert.equal(await row('旅行钥匙').count(),1)
  await option('旅行钥匙').click()
  assert.equal(await row('旅行钥匙').count(),0)
  await page.keyboard.press('Escape')
  await row('新钥匙').getByRole('button',{name:'撤销'}).click()
  assert.equal(await row('新钥匙').count(),0)
  await picker.click()
  assert.equal(await option('新钥匙').getAttribute('data-state'),'unchecked')
  await option('新钥匙').click()
  await page.keyboard.press('Escape')
  await row('主钥匙').getByRole('button',{name:'移除'}).click()
  assert(await row('备用钥匙').getByRole('button',{name:'移除'}).isDisabled())
  await row('主钥匙').getByRole('button',{name:'撤销'}).click()
  await row('主钥匙').getByRole('button',{name:'移除'}).click()
  const apply=page.getByRole('button',{name:/应用账户配置/})
  assert(await apply.isDisabled())
  await page.evaluate(()=>window.authorize())
  await apply.click()
  await dialog.getByText('新增授权 · 新钥匙',{exact:false}).waitFor()
  await dialog.getByText('移除授权 · 主钥匙',{exact:false}).waitFor()
  await button('返回修改').click()
  assert.deepEqual(await page.evaluate(()=>window.calls),[])
  await apply.click()
  await button('确认应用').click()
  await dialog.waitFor({state:'hidden'})
  await row('新钥匙').getByRole('button',{name:'移除'}).waitFor()
  assert.equal(await row('主钥匙').count(),0)
  assert.deepEqual(await page.evaluate(()=>window.calls),[['test','devops',['2'],false,{
    revision:'a'.repeat(64),remove:['SHA256:'+'0'.repeat(43)],fingerprints:['SHA256:'+'2'.repeat(43)],adminEnabled:true
  }]])
  console.log('PASS: stage additions and removals, undo, protect last key, verify and submit once')

  await page.goto(server.resolvedUrls.local[0]+'fixture.html?panel')
  const username=page.getByRole('textbox',{name:'用户名',exact:true})
  const refresh=button('刷新权限')
  const create=button('创建新账户')
  await page.getByText('需要当前终端的 root 权限').waitFor()
  const port=page.getByLabel('新 SSH 端口',{exact:true})
  assert.equal(await username.inputValue(),'devops')
  assert(await username.isDisabled())
  assert(await port.isDisabled())
  await page.evaluate(()=>window.authorize())
  await refresh.click()
  await page.getByLabel('root 新密码').waitFor()
  assert.equal(await username.inputValue(),'devops')
  assert.equal(await port.inputValue(),'22232')
  assert(await page.getByRole('switch').isChecked())
  await username.fill('operator')
  await port.fill('24001')
  await refresh.click()
  assert.equal(await username.inputValue(),'operator')
  assert.equal(await port.inputValue(),'24001')
  await page.getByRole('combobox',{name:'SSH 公钥（可多选）'}).click()
  await option('备用钥匙').click()
  await page.keyboard.press('Escape')
  await button('配置安全登录').click()
  await button('以 operator 打开新会话').waitFor()
  assert.deepEqual(await page.evaluate(()=>window.calls),[
    ['test',{username:'operator',port:24001,sudo:true,credentialIds:['1']},true],'saved'
  ])
  await page.reload()
  await page.getByText('需要当前终端的 root 权限').waitFor()
  await page.evaluate(()=>window.authorize())
  await refresh.click()
  await button('管理登录账户').click()
  assert.equal(await username.inputValue(),'wallet')
  await page.getByText('已授权公钥',{exact:false}).first().waitFor()
  assert.equal(await port.inputValue(),'22')
  await port.fill('19999')
  assert(await button('修改 SSH 端口').isDisabled())
  await port.fill('24222')
  assert(await page.locator('.managed-keys').isHidden())
  await button('保留当前端口').click()
  assert.equal(await port.inputValue(),'22')
  await username.fill('operator')
  await button('返回管理 wallet').click()
  assert.equal(await username.inputValue(),'wallet')
  await username.fill('root')
  assert(await create.isDisabled())
  await username.fill('operator')
  assert.equal(await page.getByLabel('root 新密码').count(),0)
  assert.equal(await port.inputValue(),'22')
  assert.equal(await page.getByRole('switch').isChecked(),false)
  const selectKey=async()=>{
    await page.getByRole('combobox',{name:'SSH 公钥（可多选）'}).click()
    await option('备用钥匙').waitFor()
    assert.equal(await page.getByRole('option').count(),1)
    await option('备用钥匙').click()
    await page.keyboard.press('Escape')
  }
  await selectKey()
  await username.fill('another')
  assert(await create.isDisabled())
  await username.fill('operator')
  assert(await create.isDisabled())
  await selectKey()
  await page.evaluate(()=>window.input())
  await page.getByText('需要当前终端的 root 权限').waitFor()
  assert(await username.isDisabled())
  assert(await create.isDisabled())
  await page.evaluate(()=>window.authorize())
  await refresh.click()
  await port.fill('60000')
  assert(await button('创建账户并修改 SSH 端口').isDisabled())
  await port.fill('24222')
  await button('创建账户并修改 SSH 端口').click()
  await button('重试未完成步骤').click()
  await button('以 operator 打开新会话').click()
  assert.deepEqual(await page.evaluate(()=>window.calls),[
    ['test',{username:'operator',port:24222,sudo:false,credentialIds:['1'],mode:'terminal'}],['port',24222,true],['operator',24222,'1']
  ])
  await page.reload()
  await page.getByText('需要当前终端的 root 权限').waitFor()
  await page.evaluate(()=>window.authorize())
  await refresh.click()
  await button('管理登录账户').click()
  await port.fill('25000')
  await button('修改 SSH 端口').click()
  await page.getByText('SSH 端口已更新').waitFor()
  assert.deepEqual(await page.evaluate(()=>window.calls),[
    ['test',{username:'wallet',port:25000,mode:'port',sudo:false,credentialId:'0'}],['port',25000,true]
  ])
  console.log('PASS: edit SSH port separately or with a new account, preserving original login')
  await page.goto(server.resolvedUrls.local[0]+'fixture.html?root')
  await page.getByLabel('root 新密码').waitFor()
  assert.equal(await username.inputValue(),'devops')
  assert.equal(await page.getByLabel('新 SSH 端口').inputValue(),'22232')
  assert(await page.getByRole('switch').isChecked())
  console.log('PASS: create after su, restore login, clear mismatched keys, refresh permissions, retry, preserve root initialization')
} finally { await browser?.close(); await server.close() }
