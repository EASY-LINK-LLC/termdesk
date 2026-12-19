// Isolated renderer fixture. No desktop workspace, credentials or SSH connections.
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { createServer } from 'vite'
const { chromium } = await import(process.env.TERMDESK_PLAYWRIGHT_MODULE
  ? pathToFileURL(process.env.TERMDESK_PLAYWRIGHT_MODULE).href : 'playwright')

const entry = `
import { createApp, h } from 'vue'
import Vault from '/src/components/VaultManager.vue'
import { securityState } from '/src/security'
import '/src/styles.css'
securityState.locked = false
window.lockFixture = () => { securityState.locked = true }
const hosts = Array.from({length:41}, (_,i) => ({
  id:'h'+i, name:'节点 '+i, address:i===1?'2001:db8::1':'192.0.2.'+(i+1),
  port:i===1?3389:2200+i, protocol:i===1?'rdp':'ssh', auth:i>=39?'key':'password'
}))
const fido = 'a'.repeat(64)
const credential = (id,rows,kind='password') => ({
  id, name:'', username:'root', kind, hosts:rows.map(({id,address})=>({id,address,name:'旧名'}))
})
window.termdesk = {
  vault:{available:async()=>true,update:async()=>{},list:async include=>[
    credential('a',hosts.slice(0,2)),credential('b',hosts.slice(2,39)),credential('c',[]),
    credential('d',hosts.slice(40),'key'),
    ...(include?[credential('fido:'+fido,hosts.slice(39,40),'key')]:[])
  ]},
  fido:{list:async()=>[{id:fido,application:'ssh:fixture',username:'user',name:'Hardware'}]}
}
createApp({render:()=>h(Vault,{hosts})}).mount('#fixture')
`
const server = await createServer({configFile:'config/vite.web.config.ts',server:{host:'127.0.0.1',port:0},plugins:[{
  name:'vault-linked-hosts-fixture',
  resolveId(id){ if(id==='/fixture.js') return id },
  load(id){ if(id==='/fixture.js') return entry },
  configureServer(s){ s.middlewares.use('/fixture.html',(_,res)=>{
    res.setHeader('Content-Type','text/html; charset=utf-8')
    res.end('<div id="fixture" style="display:flex;height:100vh"></div><script type="module" src="/fixture.js"></script>')
  }) }
}]})
let browser
try {
  await server.listen()
  browser = await chromium.launch({channel:'chrome',headless:true})
  const page = await browser.newPage({viewport:{width:1030,height:710}})
  page.setDefaultTimeout(6000)
  const errors = []
  page.on('pageerror', error=>errors.push(error.message))
  await page.goto(server.resolvedUrls.local[0]+'fixture.html')
  const cards = page.locator('.keychain-tile')
  const pop = page.locator('.keychain-host-popover')
  const trigger = i=>cards.nth(i).getByRole('button',{name:/查看 .* 的关联主机/})
  const menu = page.getByRole('menuitem',{name:'查看关联主机'})
  const closed = ()=>pop.waitFor({state:'hidden'})
  await cards.first().waitFor()
  assert.equal(await cards.count(),5)
  for (const layout of ['卡片视图','列表视图']) {
    await page.getByRole('button',{name:layout}).click()
    await cards.first().hover()
    await trigger(0).hover()
    await page.waitForTimeout(450)
    assert.equal(await page.locator('.keychain-tip,.keychain-host-popover').count(),0)
    await trigger(0).click()
    await pop.waitFor()
    await page.mouse.move(5,5)
    assert.deepEqual(await pop.locator('.linked-row span').allTextContents(),['节点 0','节点 1'])
    assert.deepEqual(await pop.locator('.linked-row code').allTextContents(),['192.0.2.1:2200','[2001:db8::1]:3389'])
    assert.doesNotMatch(await pop.innerText(),/root|密码|旧名/)
    await trigger(0).click()
    await closed()
    await cards.nth(1).click({button:'right'})
    await menu.click()
    await pop.waitFor()
    assert.equal(await trigger(1).getAttribute('aria-expanded'),'true')
    assert.equal(await pop.locator('.linked-row').count(),37)
    await pop.getByText('节点 38',{exact:true}).scrollIntoViewIfNeeded()
    assert.ok(await pop.locator('.linked-list').evaluate(el=>el.scrollTop>0))
    await pop.getByRole('button',{name:'关闭关联主机'}).click()
    await closed()
    await cards.nth(2).focus()
    await page.keyboard.press('Shift+F10')
    await menu.click()
    await pop.getByText('未关联主机').waitFor()
    await page.keyboard.press('Escape')
    await closed()
    for (const i of [3,4]) {
      await cards.nth(i).hover()
      await trigger(i).click()
      await pop.getByText('节点 '+(i+36),{exact:true}).waitFor()
      await page.locator('.keychain-heading h1').click()
      await closed()
    }
    console.log(layout,'关联主机按钮、右键菜单及关闭方式通过')
  }
  await cards.first().dblclick()
  await page.getByRole('dialog').waitFor()
  await page.keyboard.press('Escape')
  await page.getByRole('dialog').waitFor({state:'hidden'})
  await cards.first().hover()
  await trigger(0).click()
  await pop.waitFor()
  await page.evaluate(()=>window.lockFixture())
  await closed()
  assert.deepEqual(errors,[])
} finally {
  await browser?.close()
  await server.close()
}
