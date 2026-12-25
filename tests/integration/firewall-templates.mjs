// Exercise both template dialogs against an in-memory library and a read-only SSH fixture.
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { createServer } from 'vite'
const { chromium } = await import(process.env.TERMDESK_PLAYWRIGHT_MODULE
  ? pathToFileURL(process.env.TERMDESK_PLAYWRIGHT_MODULE).href : 'playwright')
const entry = `
import { createApp, h, ref } from 'vue'
import Templates from '/src/components/operations/Templates.vue'
import Firewall from '/src/components/operations/Firewall.vue'
import '/src/styles.css'
import '/src/components/operations/operations.css'
const templates = ref([])
const commit = async (original, next) => {
  templates.value = templates.value.filter(t => t.id !== original?.id)
  if (next) templates.value.push(next)
}
window.operations = []
window.termdesk = {ssh:{operation:async (_,kind)=>{
  window.operations.push(kind)
  if(kind!=='firewall') throw new Error('Unexpected write')
  return {manager:'ufw',active:true,status:'',port:22,peer:'192.0.2.1',interfaces:['eth0']}
}}}
createApp({render:()=>h('main', [
  h(Templates,{templates:templates.value,commit}),
  h(Firewall,{shellRoot:true,templates:templates.value,visible:true,session:'fixture',host:'example.test'})
])}).mount('#fixture')
`
const server = await createServer({configFile:'config/vite.web.config.ts',server:{host:'127.0.0.1',port:5190,strictPort:false},plugins:[{
  name:'firewall-template-fixture',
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
  await button('使用模板').click()
  await dialog.getByText('暂无防火墙模板').waitFor()
  await button('关闭').click()
  await button('新建模板').click()
  const name = dialog.getByLabel('模板名称')
  assert(await name.evaluate(el=>el===document.activeElement))
  assert(await dialog.locator('input[value=全部协议]').isDisabled())
  await name.fill('办公网')
  const radio = dialog.getByRole('radio',{name:'白名单'})
  await radio.focus()
  await page.keyboard.press('ArrowRight')
  assert(await dialog.getByRole('radio',{name:'黑名单'}).isChecked())
  await page.keyboard.press('ArrowLeft')
  const addresses = dialog.locator('textarea')
  await addresses.fill('bad')
  await button('保存模板').click()
  await dialog.getByRole('alert').filter({hasText:'第 1 行'}).waitFor()
  assert(await addresses.evaluate(el=>el===document.activeElement))
  await addresses.fill('192.0.2.10\n198.51.100.1/24\n198.51.100.255/24')
  await dialog.getByLabel('目标端口').fill('65536')
  await dialog.getByRole('alert').filter({hasText:'1–65535'}).waitFor()
  await dialog.getByLabel('目标端口').fill('443')
  await button('保存模板').click()
  await button('编辑 办公网').waitFor()
  assert.equal(await page.getByRole('table',{name:'办公网的模板规则'}).getByRole('cell',{name:'443',exact:true}).count(),2)
  await button('新建模板').click()
  await name.fill('办公网')
  await addresses.fill('198.51.100.1')
  await button('保存模板').click()
  await dialog.getByRole('alert').filter({hasText:'已有同名模板'}).waitFor()
  await button('取消').click()
  await button('编辑 办公网').click()
  assert.equal(await addresses.inputValue(),'192.0.2.10\n198.51.100.0/24')
  assert.equal(await dialog.getByLabel('目标端口').inputValue(),'443')
  await dialog.getByText('自定义规则',{exact:true}).click()
  await button('添加规则').click()
  await button('移除规则 3').click()
  await page.keyboard.press('Escape')
  await button('新建模板').click()
  await name.fill('自定义端口')
  await dialog.getByText('自定义规则',{exact:true}).click()
  await button('添加规则').click()
  await button('保存模板').click()
  await button('编辑 自定义端口').click()
  const ruleButtons = dialog.getByRole('button',{name:/^规则 [12]/})
  assert.equal(await ruleButtons.count(),2)
  assert.deepEqual(await ruleButtons.evaluateAll(nodes=>nodes.map(node=>node.getAttribute('aria-expanded'))),['false','false'])
  await ruleButtons.nth(1).click()
  assert.equal(await ruleButtons.nth(1).getAttribute('aria-expanded'),'true')
  await page.keyboard.press('Escape')
  await button('使用模板').click()
  const select = dialog.getByRole('combobox',{name:'防火墙模板'})
  assert(await select.evaluate(el=>el===document.activeElement))
  await select.click()
  await page.getByRole('option',{name:'办公网 · 白名单'}).click()
  const preview = dialog.getByRole('table')
  assert.equal(await preview.getByRole('row').count(),3)
  assert.match(await preview.innerText(),/198\.51\.100\.0\/24/)
  await dialog.getByLabel('目标端口').fill('0')
  assert(await button('加入待应用列表').isDisabled())
  await dialog.getByLabel('目标端口').fill('8443')
  await dialog.getByRole('combobox',{name:'模板生效范围'}).click()
  await page.getByRole('option',{name:'eth0'}).click()
  assert.match(await preview.innerText(),/8443/)
  assert.match(await preview.innerText(),/eth0/)
  await page.setViewportSize({width:390,height:500})
  const fits = await dialog.evaluate(el => {
    const body=el.querySelector('.dialog-body'), footer=el.querySelector('.dialog-footer').getBoundingClientRect()
    return body.scrollWidth<=body.clientWidth+1 && footer.bottom<=innerHeight && footer.left>=0
  })
  assert(fits,'preview should fit a compact window and keep the footer visible')
  await button('加入待应用列表').click()
  await page.getByRole('table',{name:'待应用的规则'}).waitFor()
  assert.deepEqual(await page.evaluate(()=>window.operations),['firewall'])
  console.log('PASS: template editing, validation, keyboard selection, compact preview and local staging')
} finally { await browser?.close(); await server.close() }
