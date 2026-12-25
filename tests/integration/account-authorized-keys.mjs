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
const direct=['?root','?password','?policy'].includes(location.search)
window.input=()=>{permitted.value=false}
window.termdesk={vault:{list:async()=>['wallet','operator','devops'].map((username,id)=>({...keys[id],username,kind:'key',hosts:[]}))},ssh:{
 initializationUsed:async()=>location.search==='?initialized', rootLoginPolicy:async()=>'yes', isRootSession:async()=>direct, loginAccountAdminEnabled:async()=>false,
 createAccount:async(id,account)=>{
   if(account.rootPassword) {
     const {rootPassword,...fields}=account
     window.calls.push([id,fields,rootPassword.length>=32])
     return {...fields,keyStatus:'installed'}
   }
   window.calls.push([id,account])
   if(account.mode==='maintenance')return {...account,maintenance:true,keyStatus:'skipped'}
   if(account.mode==='initialize')return {...account,keyStatus:'installed'}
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
 createApp({render:()=>h(Panel,{tool:({accounts:'accounts',port:'port',password:'password',policy:'policy'})[location.search.slice(1)]||'init',sessionId:'test',host,visible:true,shellRoot:direct || permitted.value,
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
  await option('旅行钥匙').click()
  await option('新钥匙').click()
  assert.equal(await option('新钥匙').getAttribute('data-state'),'checked')
  assert.equal(await row('旅行钥匙').count(),1)
  assert.deepEqual(await page.locator('.key-row').filter({hasText:'待添加'}).evaluateAll(rows=>rows.map(r=>r.textContent.split('待添加')[0].trim())),['旅行钥匙','新钥匙'])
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
  await dialog.getByText(/主机登录凭据将更新为 新钥匙/).waitFor()
  await dialog.getByText('移除授权 · 主钥匙',{exact:false}).waitFor()
  await button('返回修改').click()
  assert.deepEqual(await page.evaluate(()=>window.calls),[])
  await apply.click()
  await button('确认应用').click()
  await dialog.waitFor({state:'hidden'})
  await row('新钥匙').getByRole('button',{name:'移除'}).waitFor()
  assert.equal(await row('主钥匙').count(),0)
  assert.deepEqual(await page.evaluate(()=>window.calls),[['test','devops',['2'],false,{
    addedIds:['2'],revision:'a'.repeat(64),remove:['SHA256:'+'0'.repeat(43)],fingerprints:['SHA256:'+'2'.repeat(43)],adminEnabled:true
  }]])
  console.log('PASS: stage additions and removals, undo, protect last key, verify and submit once')

  await page.goto(server.resolvedUrls.local[0]+'fixture.html?initialized')
  await page.getByText('此主机已执行过一键初始化').waitFor()
  assert.equal(await button('一键初始化').count(),0)
  assert.equal(await page.getByLabel('root 新密码').count(),0)
  assert.equal(await page.getByText('选择初始化项目').count(),0)
  assert.deepEqual(await page.evaluate(()=>window.calls),[])
  await page.goto(server.resolvedUrls.local[0]+'fixture.html?panel')
  const username=page.getByRole('textbox',{name:'用户名',exact:true})
  const accountCard=page.locator('.group').filter({has:username})
  const accountAdmin=accountCard.getByRole('switch',{name:/允许 sudo 和 su/})
  const refresh=button('刷新权限')
  const create=button('创建新账户')
  await page.getByText('需要当前终端具备 root 权限').waitFor()
  const port=page.getByLabel('新 SSH 端口',{exact:true})
  assert.equal(await username.inputValue(),'devops')
  assert(await username.isDisabled())
  assert(await port.isDisabled())
  await page.evaluate(()=>window.authorize())
  await page.getByLabel('root 新密码').waitFor()
  assert.equal(await username.inputValue(),'devops')
  assert.equal(await port.inputValue(),'22232')
  assert(await accountAdmin.isChecked())
  assert.equal(await accountCard.locator('.row').nth(1).getByRole('combobox').count(),1)
  assert.equal(await accountCard.locator('.row').nth(2).getByRole('switch').count(),1)
  assert.equal(await page.getByRole('heading',{name:'管理员权限',exact:true}).count(),0)
  await username.fill('operator')
  assert.match(await accountCard.innerText(),/operator 可用所选密钥提权/)
  await port.fill('24001')
  await refresh.click()
  assert.equal(await username.inputValue(),'operator')
  assert.equal(await port.inputValue(),'24001')
  await page.getByRole('combobox',{name:'SSH 公钥（可多选）'}).click()
  await option('备用钥匙').click()
  await page.keyboard.press('Escape')
  await button('一键初始化').click()
  await button('以 operator 打开新会话').waitFor()
  assert.deepEqual(await page.evaluate(()=>window.calls),[
    ['test',{mode:'initialize',username:'operator',port:24001,sudo:true,credentialIds:['1']},true],'saved'
  ])
  await page.goto(server.resolvedUrls.local[0]+'fixture.html?accounts')
  await page.getByText('需要当前终端具备 root 权限').waitFor()
  await page.evaluate(()=>window.authorize())
  assert.equal(await username.inputValue(),'wallet')
  await page.getByText('已授权公钥',{exact:false}).first().waitFor()
  assert.equal(await port.count(),0)
  await username.fill('operator')
  await button('返回管理 wallet').click()
  assert.equal(await username.inputValue(),'wallet')
  await username.fill('root')
  assert(await create.isDisabled())
  await username.fill('operator')
  assert.equal(await page.getByLabel('root 新密码').count(),0)
  assert.equal(await port.count(),0)
  assert.equal(await accountAdmin.isChecked(),false)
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
  await page.getByText('需要当前终端具备 root 权限').waitFor()
  assert(await username.isDisabled())
  assert(await create.isDisabled())
  await page.evaluate(()=>window.authorize())
  await create.click()
  await button('重试未完成步骤').click()
  await button('以 operator 打开新会话').click()
  assert.deepEqual(await page.evaluate(()=>window.calls),[
    ['test',{username:'operator',port:22,sudo:false,credentialIds:['1'],mode:'terminal'}],['operator',22,'1']
  ])
  await page.goto(server.resolvedUrls.local[0]+'fixture.html?port')
  await page.getByText('需要当前终端具备 root 权限').waitFor()
  await page.evaluate(()=>window.authorize())
  assert.equal(await username.count(),0)
  assert.equal(await page.getByLabel('root 新密码').count(),0)
  await port.fill('19999')
  assert(await button('修改 SSH 端口').isDisabled())
  await port.fill('25000')
  await button('修改 SSH 端口').click()
  await page.getByText('SSH 端口已更新').waitFor()
  assert.deepEqual(await page.evaluate(()=>window.calls),[
    ['test',{username:'wallet',port:25000,mode:'port',sudo:false,credentialId:'0'}],['port',25000,true]
  ])
  console.log('PASS: separate account and SSH port actions')
  await page.goto(server.resolvedUrls.local[0]+'fixture.html?password')
  await page.getByLabel('root 新密码').waitFor()
  assert.equal(await username.count(),0)
  assert.equal(await port.count(),0)
  await button('修改 root 密码').click()
  assert.deepEqual(await page.evaluate(()=>window.calls),[['test',{mode:'maintenance',username:'root',sudo:false},true]])
  await page.goto(server.resolvedUrls.local[0]+'fixture.html?policy')
  await page.locator('#fixture').evaluate(el=>el.style.width='260px')
  await page.getByText('当前策略').waitFor()
  assert.equal(await page.getByLabel('root 新密码').count(),0)
  assert(await button('应用登录策略').isDisabled())
  const policySelect=page.getByRole('combobox',{name:'root 登录策略'})
  await policySelect.click()
  await option('仅密钥登录').waitFor()
  const labels=page.locator('.termdesk-select-item-label')
  assert.deepEqual(await labels.allTextContents(),['禁止登录','仅密钥登录','允许登录'])
  assert(await labels.evaluateAll(items=>items.every(el=>el.scrollWidth<=el.clientWidth)))
  await option('仅密钥登录').click()
  assert(await policySelect.locator('.termdesk-select-value').evaluate(el=>el.scrollWidth<=el.clientWidth))
  await policySelect.click()
  await option('禁止登录').click()
  await button('应用登录策略').click()
  assert.deepEqual(await page.evaluate(()=>window.calls),[['test',{mode:'maintenance',username:'root',sudo:false,rootPolicy:'no'}]])
  console.log('PASS: isolated root password and policy actions')
  await page.goto(server.resolvedUrls.local[0]+'fixture.html?root')
  await page.getByLabel('root 新密码').waitFor()
  assert.equal(await username.inputValue(),'devops')
  assert.equal(await page.getByLabel('新 SSH 端口').inputValue(),'22232')
  assert(await page.getByRole('switch').isChecked())
  const initButton=button('一键初始化')
  await page.getByRole('checkbox',{name:'修改 root 密码'}).uncheck()
  await page.getByRole('checkbox',{name:'修改 SSH 端口'}).uncheck()
  assert.equal(await page.getByLabel('root 新密码').count(),0)
  assert.equal(await port.count(),0)
  await page.getByRole('checkbox',{name:'禁止 root 通过 SSH 登录'}).check()
  await page.getByRole('combobox',{name:'SSH 公钥（可多选）'}).click()
  await option('新钥匙').click()
  await page.keyboard.press('Escape')
  await page.getByRole('switch').uncheck()
  assert(await initButton.isDisabled())
  await page.getByRole('switch').check()
  await initButton.click()
  await button('以 devops 打开新会话').waitFor()
  assert.deepEqual(await page.evaluate(()=>window.calls),[
    ['test',{username:'devops',sudo:true,port:22,credentialIds:['2'],mode:'initialize',rotateRoot:false,rootPolicy:'no'}],'saved'
  ])
  console.log('PASS: create after su, restore login, clear mismatched keys, refresh permissions, retry, preserve root initialization')
} finally { await browser?.close(); await server.close() }
