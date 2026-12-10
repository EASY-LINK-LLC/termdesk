import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { createServer } from 'vite'
const { chromium } = await import(process.env.TERMDESK_PLAYWRIGHT_MODULE
  ? pathToFileURL(process.env.TERMDESK_PLAYWRIGHT_MODULE).href : 'playwright')
const entry = `
import {createApp,h,ref} from 'vue'
import Keys from '/src/components/AccountAuthorizedKeys.vue'
import {securityState} from '/src/security'
import '/src/styles.css'
securityState.locked=false
const keys=['主钥匙','备用钥匙','新钥匙','旅行钥匙'].map((name,id)=>({name,id:String(id),fingerprint:'SHA256:'+String(id).repeat(43)}))
const inventory=keys.slice(0,2).map(k=>({fingerprint:k.fingerprint,algorithm:'ED25519',restricted:false}))
window.calls=[]
const permitted=ref(false);window.authorize=()=>permitted.value=true
window.termdesk={ssh:{
 listAuthorizedAccountKeys:async()=>({revision:'a'.repeat(64),keys:inventory.slice()}),
 configureLoginAccount:async(...args)=>{
   window.calls.push(args); inventory.splice(0,1);inventory.push({...inventory[0],fingerprint:keys[2].fingerprint})
 }
}}
createApp({render:()=>h(Keys,{session:'test',username:'devops',endpoint:'devops@example.test',visible:true,refresh:0,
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
} finally { await browser?.close(); await server.close() }
