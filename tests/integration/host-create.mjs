// Browser preview only. Uses an isolated browser context with no real hosts or credentials.
import assert from 'node:assert/strict'
import { createServer } from 'vite'
import { pathToFileURL } from 'node:url'
const { chromium } = await import(process.env.TERMDESK_PLAYWRIGHT_MODULE
  ? pathToFileURL(process.env.TERMDESK_PLAYWRIGHT_MODULE).href : 'playwright')
const server = await createServer({ configFile:'config/vite.web.config.ts', server:{host:'127.0.0.1',port:0,strictPort:false} })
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
  const folder = path => groupNav.getByTitle(path, { exact:true })
  const sidebarToggle=page.locator('[aria-controls="library-sidebar"]')
  assert.equal(await page.locator('#library-sidebar').getByRole('navigation',{name:'主机分组'}).count(),0)
  assert(await groupNav.evaluate(el=>{
    const groups=el.getBoundingClientRect(),hosts=document.querySelector('.host-library').getBoundingClientRect()
    return el.closest('main') && groups.right<=hosts.left && groups.top<hosts.bottom && groups.bottom>hosts.top
  }))
  assert.deepEqual(await page.locator('.host-library-actions button').allInnerTexts(),['新增 Linux SSH','新增 Windows RDP','新增串口','新建分组'])
  await sidebarToggle.click()
  assert(await groupNav.isVisible())
  await button('新建分组').click()
  await page.getByRole('dialog').getByRole('button',{name:'取消'}).click()
  await sidebarToggle.click()
  for(let i=0;i<2;i++){
    await page.reload()
    await page.locator('.host-library-card').first().waitFor()
    assert.match(await groupNav.getByRole('button',{name:/未分组/}).getAttribute('class'),/selected/)
    assert.equal(await folder('测试分组').getAttribute('aria-expanded'),'false')
    assert.equal(await groupNav.getByRole('button',{name:'运维',exact:false}).count(),0)
    await folder('测试分组').click()
    const nested=folder('测试分组 / 运维')
    assert.equal(await nested.getAttribute('aria-expanded'),'false')
    await nested.click()
    await groupNav.locator('.group-select').filter({hasText:'实验室'}).click()
    await button('VMRack 服务器').click()
    assert.equal(await groupNav.count(),0)
  }
  // Drag an entire branch, including a collapsed child and its hosts.
  const originalHosts = await page.evaluate(() => {
    const workspace=JSON.parse(localStorage.getItem('termdesk-preview-v1'))
    workspace.groups.push({id:'archive',name:'归档',parent:''})
    workspace.hosts[0].group='lab'
    workspace.hosts[1].group='ops'
    localStorage.setItem('termdesk-preview-v1', JSON.stringify(workspace))
    return workspace.hosts
  })
  const readLibrary = () => page.evaluate(() => JSON.parse(localStorage.getItem('termdesk-preview-v1')))
  await page.reload()
  const cards = page.locator('.host-library-card')
  await folder('测试分组').click()
  assert.equal(await folder('测试分组').getAttribute('aria-current'),'true')
  assert(await folder('测试分组 / 运维').isVisible())
  await folder('测试分组').click()
  assert.equal(await folder('测试分组').getAttribute('aria-current'),'true')
  assert.equal(await folder('测试分组').getAttribute('aria-expanded'),'false')
  assert.equal(await folder('测试分组 / 运维').count(),0)
  await folder('测试分组').locator('.count').click()
  assert.equal(await folder('测试分组').getAttribute('aria-expanded'),'true')
  assert.equal(await cards.count(),0,'empty parent must not include nested hosts')
  assert.equal(await folder('测试分组').locator('.count').innerText(),'2')
  await folder('测试分组 / 运维').click()
  assert(await folder('测试分组 / 运维 / 实验室').isVisible())
  await folder('测试分组 / 运维').click()
  assert.equal(await folder('测试分组 / 运维 / 实验室').count(),0)
  assert.match(await cards.innerText(),/COM3/)
  await folder('测试分组 / 运维').click()
  await folder('测试分组 / 运维').locator('.group-chevron').click()
  assert.equal(await folder('测试分组 / 运维').getAttribute('aria-current'),'true')
  assert.equal(await folder('测试分组 / 运维 / 实验室').count(),0)
  await folder('测试分组 / 运维').click()
  assert(await folder('测试分组 / 运维 / 实验室').isVisible())
  assert.equal(await folder('测试分组 / 运维').locator('.count').innerText(),'2')
  assert.equal(await page.getByRole('button',{name:/^(列表视图|卡片视图)$/}).count(),0)
  assert.equal(await cards.count(),1)
  assert.match(await cards.innerText(),/COM3/)
  assert.equal(await page.getByRole('navigation',{name:'分组路径'}).count(),0)
  const search=field('搜索主机或输入连接地址')
  await search.fill('win.example.test')
  await page.getByText('当前分组没有匹配的主机').waitFor()
  await search.fill('')
  await folder('测试分组 / 运维 / 实验室').click()
  assert.equal(await cards.count(),1)
  assert.match(await cards.innerText(),/win.example.test/)
  await folder('测试分组 / 运维').click()
  assert.equal(await cards.count(),1)
  assert.match(await cards.innerText(),/COM3/)
  if(process.env.TERMDESK_FOLDER_PREVIEW)await page.screenshot({path:process.env.TERMDESK_FOLDER_PREVIEW})
  assert.equal(await folder('测试分组 / 运维').getAttribute('aria-expanded'),'false')
  // Removal still covers all descendants, even when the parent has no direct hosts.
  await folder('测试分组').click({button:'right'})
  await page.getByRole('menuitem',{name:'删除分组'}).click()
  await page.getByRole('checkbox',{name:/同时删除组内全部 2 台主机配置/}).waitFor()
  await page.getByRole('dialog').getByRole('button',{name:'取消'}).click()
  await folder('测试分组 / 运维').dragTo(folder('归档'))
  await folder('归档 / 运维').waitFor()
  assert.equal(await folder('归档').locator('.count').innerText(), '2')
  assert.equal(await folder('测试分组').locator('.count').innerText(), '0')
  await folder('归档 / 运维').click()
  await folder('归档 / 运维 / 实验室').click()
  assert.equal(await page.locator('.host-library-card').count(), 1)
  const beforeCycle = await readLibrary()
  await folder('归档').dragTo(folder('归档 / 运维 / 实验室'))
  assert.deepEqual(await readLibrary(), beforeCycle)
  await folder('归档 / 运维').dragTo(page.locator('.section-caption'))
  await folder('运维 / 实验室').waitFor()
  await folder('运维').dragTo(folder('测试分组'), {targetPosition:{x:45,y:2}})
  await page.waitForFunction(() => JSON.parse(localStorage.getItem('termdesk-preview-v1')).groups.find(g=>g.id==='ops').order===0)
  await page.reload()
  await folder('运维').waitFor()
  assert.equal(await groupNav.locator('[draggable="true"]').first().getAttribute('title'), '运维')
  await folder('运维').click()
  await folder('运维 / 实验室').waitFor()
  assert.deepEqual((await readLibrary()).hosts, originalHosts)
  console.log('Passed group drag, cycle rejection, top-level move, preserved hosts and persisted order.')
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
  for(const width of [1440,900]){
    await page.setViewportSize({width,height:640})
    await library.locator('article').last().waitFor()
    const grid=await library.evaluate(el=>{
      const [first,second]=[...el.querySelectorAll('article')].map(card=>card.getBoundingClientRect())
      return {width:el.clientWidth,scroll:el.scrollWidth,first:first.x,second:second.x,top:first.y,nextTop:second.y}
    })
    assert(grid.top===grid.nextTop && grid.second>grid.first && grid.scroll<=grid.width,JSON.stringify({width,grid}))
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
    await button('新建分组').hover()
    await page.locator('.action-tip').waitFor({state:'hidden'})
    if(process.env.TERMDESK_HOST_PREVIEW)await library.screenshot({path:process.env.TERMDESK_HOST_PREVIEW+'-'+width+'.png'})
  }
  await page.evaluate(()=>{window.hardware=['b'];window.bindingChanged()})
  await indicator('Ubuntu','YubiKey FIDO2 登录').waitFor()
  await indicator('Rocky','SSH 密钥登录').waitFor()
  assert.deepEqual(errors,[])
  console.log('PASS: host creation and editing, authentication icons, tooltips and binding updates in the host card grid')
} finally {
  await browser?.close()
  await server.close()
}
