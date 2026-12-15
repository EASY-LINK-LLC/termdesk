// Browser preview only. Uses an isolated browser context with no real hosts or credentials.
import assert from 'node:assert/strict'
import { createServer } from 'vite'
import { pathToFileURL } from 'node:url'
const { chromium } = await import(process.env.TERMDESK_PLAYWRIGHT_MODULE
  ? pathToFileURL(process.env.TERMDESK_PLAYWRIGHT_MODULE).href : 'playwright')
const server = await createServer({ configFile:'config/vite.web.config.ts', server:{host:'127.0.0.1',port:0} })
let browser
try {
  await server.listen()
  browser = await chromium.launch({ channel:'chrome', headless:true })
  const page = await browser.newPage()
  page.setDefaultTimeout(8000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.goto(server.resolvedUrls.local[0])
  const button = name => page.getByRole('button',{name,exact:true})
  const field = name => page.getByLabel(name,{exact:true})
  for (const [title, protocol, address, port, user] of [
    ['新增 Windows RDP','rdp','win.example.test',3389,'administrator'],
    ['新增串口','serial','COM3',0,''],
    ['新增 Linux SSH','ssh','linux.example.test',22,'root'],
  ]) {
    await button(title).click()
    await page.getByRole('dialog',{name:title,exact:true}).waitFor()
    assert.equal(await page.getByRole('dialog').count(),1)
    assert.equal(await field('连接协议').count(),0)
    assert.equal(await field('串口设备').count(),Number(protocol==='serial'))
    assert.equal(await field('用户名').count(),Number(protocol!=='serial'))
    assert.equal(await field('RDP 域').count(),Number(protocol==='rdp'))
    assert.equal(await field('认证方式').count(),Number(protocol==='ssh'))
    assert.equal(await field('主机名称').inputValue(),'')
    if (protocol==='serial') assert.equal(await field('波特率').inputValue(),'115200')
    else {
      assert.equal(await field('端口').inputValue(),String(port))
      assert.equal(await field('用户名').inputValue(),user)
      if (protocol==='ssh') assert.equal((await field('认证方式').innerText()).trim(),'密码')
      if (protocol==='rdp') await field('RDP 域').fill('LAB')
    }
    await field(protocol==='serial'?'串口设备':'主机地址').fill(address)
    await button('保存主机').click()
    const card = page.locator('.host-library-card').filter({hasText:address})
    await card.waitFor()
    assert.equal(await card.getByRole('img',{name:'密码登录'}).count(),Number(protocol!=='serial'))
    await card.press('e')
    await page.getByRole('dialog',{name:'编辑主机',exact:true}).waitFor()
    assert.equal(await field(protocol==='serial'?'串口设备':'主机地址').inputValue(),address)
    await button('取消').click()
  }
  await button('新增 Windows RDP').click()
  await field('主机名称').fill('取消的草稿')
  await field('端口').fill('3399')
  await button('取消').click()
  await button('新增 Windows RDP').click()
  assert.equal(await field('主机名称').inputValue(),'')
  assert.equal(await field('端口').inputValue(),'3389')
  await button('取消').click()
  await page.reload()
  const hosts = await page.evaluate(()=>JSON.parse(localStorage.getItem('termdesk-preview-v1')).hosts)
  assert.deepEqual(hosts.map(h=>[h.protocol,h.name,h.port,h.username]),[
    ['rdp','win.example.test',3389,'administrator'],['serial','COM3',0,''],['ssh','linux.example.test',22,'root']
  ])
  assert.equal(hosts[0].domain,'LAB')
  assert.equal(hosts[1].serial.baudRate,115200)
  assert.equal(hosts[2].domain,undefined)
  assert.equal(hosts[2].auth,'password')
  const sshCard = page.locator('.host-library-card').filter({hasText:'linux.example.test'})
  await sshCard.press('e')
  await field('认证方式').click()
  await page.getByRole('option',{name:'SSH 密钥',exact:true}).click()
  await button('保存主机').click()
  await page.getByRole('dialog').waitFor({state:'hidden'})
  await sshCard.getByRole('img',{name:'SSH 密钥登录'}).waitFor()
  await sshCard.press('e')
  assert.equal((await field('认证方式').innerText()).trim(),'SSH 密钥')
  await button('取消').click()
  await button('新增 Linux SSH').click()
  assert.equal((await field('认证方式').innerText()).trim(),'密码')
  await button('取消').click()
  await page.evaluate(()=>{
    const workspace=JSON.parse(localStorage.getItem('termdesk-preview-v1'))
    workspace.groups=[{id:'team',name:'测试分组',parent:''},{id:'ops',name:'运维',parent:'team'},{id:'lab',name:'实验室',parent:'ops'}]
    localStorage.setItem('termdesk-preview-v1',JSON.stringify(workspace))
  })
  const groupNav=page.getByRole('navigation',{name:'主机分组'})
  for(let i=0;i<2;i++){
    await page.reload()
    await page.locator('.host-library-card').first().waitFor()
    assert.match(await groupNav.getByRole('button',{name:/未分组/}).getAttribute('class'),/selected/)
    assert.equal(await groupNav.getByRole('button',{name:'展开测试分组',exact:true}).getAttribute('aria-expanded'),'false')
    assert.equal(await groupNav.getByRole('button',{name:'运维',exact:false}).count(),0)
    await groupNav.getByRole('button',{name:'展开测试分组',exact:true}).click()
    const nested=groupNav.locator('.group-fold').nth(1)
    assert.equal(await nested.getAttribute('aria-expanded'),'false')
    await nested.click()
    await groupNav.locator('.group-select').filter({hasText:'实验室'}).click()
    await button('VMRack 服务器').click()
  }
  // Only host IDs cross the bridge for the YubiKey indicator.
  await page.addInitScript(()=>{
    const state=async()=>({configured:true,locked:false,lockMinutes:5})
    const base={username:'devops',protocol:'ssh',auth:'key',address:'127.0.0.1',port:22,group:'',tags:[],note:'',favorite:false}
    const data={version:1,groups:[],demo:false,theme:'dark',hosts:[
      {...base,id:'a',name:'Debian',tags:['Debian'],auth:'password'},
      {...base,id:'b',name:'Ubuntu',tags:['Ubuntu']},
      {...base,id:'c',name:'Rocky',tags:['Rocky Linux']},
      {...base,id:'d',name:'Windows',auth:'password',protocol:'rdp',port:3389,username:'administrator'}
    ]}
    window.hardware=['c']
    window.termdesk={
      security:{status:state,setup:state,unlock:state,lock:state,setLockMinutes:state,changePassword:state,activity:async()=>{},onChange:()=>()=>{},onYubiKeyPrompt:()=>()=>{}},
      snapshot:async()=>({revision:1,data}),onWorkspaceChange:()=>()=>{},
      onVaultChange:listener=>{window.bindingChanged=listener;return ()=>{}},
      vault:{yubiKeyHostIds:async()=>window.hardware}
    }
  })
  await page.reload()
  const library=page.locator('.host-library-grid')
  const indicator=(host,name)=>library.locator('article').filter({hasText:host}).getByRole('img',{name,exact:true})
  for(const layout of ['卡片视图','列表视图']){
    await button(layout).click()
    for(const [host,name] of [['Debian','密码登录'],['Ubuntu','SSH 密钥登录'],['Rocky','YubiKey FIDO2 登录'],['Windows','密码登录']]){
      const icon=indicator(host,name)
      await icon.hover()
      await page.locator('.action-tip').filter({hasText:name}).waitFor()
      assert.ok(await icon.evaluate(el=>{
        const dot=el.nextElementSibling,username=dot.nextElementSibling
        const left=dot.getBoundingClientRect().left-el.getBoundingClientRect().right
        const right=username.getBoundingClientRect().left-dot.getBoundingClientRect().right
        return dot.textContent==='·' && username.classList.contains('host-username') && left>0 && left===right
      }))
    }
    await button(layout).hover()
    await page.locator('.action-tip').waitFor({state:'hidden'})
    if(process.env.TERMDESK_HOST_PREVIEW)await library.screenshot({path:process.env.TERMDESK_HOST_PREVIEW+'-'+layout+'.png'})
  }
  await page.evaluate(()=>{window.hardware=['b'];window.bindingChanged()})
  await indicator('Ubuntu','YubiKey FIDO2 登录').waitFor()
  await indicator('Rocky','SSH 密钥登录').waitFor()
  assert.deepEqual(errors,[])
  console.log('PASS: host creation and editing, authentication icons, tooltips and binding updates in grid and list views')
} finally {
  await browser?.close()
  await server.close()
}
