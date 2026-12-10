import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { createServer } from 'vite'
const { chromium } = await import(process.env.TERMDESK_PLAYWRIGHT_MODULE
  ? pathToFileURL(process.env.TERMDESK_PLAYWRIGHT_MODULE).href : 'playwright')
const entry = `
import {createApp,h,ref} from 'vue'
import Panel from '/src/components/operations/Panel.vue'
import SoftwareManager from '/src/components/operations/SoftwareManager.vue'
import '/src/styles.css'
import '/src/components/operations/operations.css'
window.installed=true
window.termdesk={ssh:{operation:async(_,kind)=>{
  if(kind==='softwareInventory')return {manager:'apt',terminalRoot:false,products:{docker:window.installed?{'docker.io':'26.0'}:{},supervisor:window.installed?{supervisor:'4.2'}:{},nginx:{},mysql:{},redis:{},postgresql:{}}}
  if(kind==='serviceOverview')return {state:'stopped',manager:'systemd'}
  if(kind==='softwareVersions')return {manager:'apt',choices:[],reason:'没有可用版本'}
  throw Error('Unexpected operation '+kind)
}}}
const common=ref(false)
createApp({render:()=>h('main',[h('button',{onClick:()=>common.value=!common.value},'切换入口'),h(common.value?SoftwareManager:Panel,{session:'fixture',visible:true})])}).mount('#fixture')
`
const server = await createServer({configFile:'config/vite.web.config.ts',server:{host:'127.0.0.1',port:5190,strictPort:false},plugins:[{
  name:'software-shortcuts-fixture',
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

  const area=page.locator('.ops-subpage')
  for(const installed of [true,false]){
    await page.evaluate(value=>window.installed=value,installed)
    for(const [name,shortcut] of [['Docker','Docker 容器'],['Supervisor','Supervisor']]){
      await button(shortcut).click()
      const ready=()=>installed?button('版本管理').waitFor():page.getByText('没有可用版本').waitFor()
      await ready()
      const contents=await area.innerText()
      if(installed){
        await button('版本管理').click()
        await button('返回管理页').click()
      }
      await button('返回运维工具').click()
      await button('配置安全登录').waitFor()
      await button('切换入口').click()
      await page.getByRole('button',{name:new RegExp('^'+name+' ')}).click()
      await ready()
      assert.equal(await area.innerText(),contents)
      await button('返回软件列表').click()
      await page.getByRole('heading',{name:'常用软件'}).waitFor()
      await button('切换入口').click()
    }
  }
  console.log('PASS: both entry points share installed and uninstalled pages and return to their own lists')
} finally { await browser?.close(); await server.close() }
