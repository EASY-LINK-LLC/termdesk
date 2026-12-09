// Browser fixture with in-memory accounts. No platform requests or real credentials.
import assert from 'node:assert/strict'
import {pathToFileURL} from 'node:url'
import {createServer} from 'vite'
const {chromium}=await import(process.env.TERMDESK_PLAYWRIGHT_MODULE
  ? pathToFileURL(process.env.TERMDESK_PLAYWRIGHT_MODULE).href : 'playwright')
const server=await createServer({configFile:'config/vite.web.config.ts',server:{host:'127.0.0.1',port:0},plugins:[{
  name:'vmrack-account-fixture',
  resolveId(id){if(id==='/fixture.js')return id},
  load(id){if(id==='/fixture.js')return `
    import Tips from '/src/components/ui/Tips.vue'
    import {createApp,h} from 'vue'
    import VmrackServers from '/src/components/VmrackServers.vue'
    import {securityState} from '/src/security.ts'
    securityState.locked=false
    createApp({render:()=>[h(VmrackServers,{hosts:[],groups:[],readonly:false,commit:async()=>0}),h(Tips)]}).mount('#fixture')
  `},
  configureServer(server){server.middlewares.use('/fixture.html',(_req,res)=>{
    res.setHeader('Content-Type','text/html')
    res.end('<div id="fixture"></div><script type="module" src="/fixture.js"></script>')
  })}
}]})
let browser
try{
  await server.listen()
  browser=await chromium.launch({channel:'chrome',headless:true})
  const page=await browser.newPage()
  page.setDefaultTimeout(8000)
  await page.addInitScript(()=>{
    const account=id=>({revision:id,alias:id,account:id,maskedAccessKey:'TES••••KEY',region:'la'})
    let accounts=['first','second'].map(account)
    accounts[0].summary={email:'first***@example.test',balanceCents:'0'}
    Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>{window.copied=text}}})
    const tokens=new Map()
    window.calls=[];window.cardCalls=[]
    window.termdesk={vmrack:{
      connection:async()=>({revision:'rev',accounts}),onChange:()=>()=>{},
      summary:async(_revision,id)=>{
        window.cardCalls.push(id)
        if(window.offline)throw new Error('网络连接失败')
        if(id==='second'&&!window.cardRetry)throw new Error('账号暂时无法读取')
        const summary={email:id==='second'?'':id+'***@example.test',balanceCents:id==='second'?'1299':'600',updatedAt:'2026-12-08T02:03:04.000Z'}
        tokens.set(id,id==='second'?'':id+'-token')
        accounts.find(row=>row.revision===id).summary=summary
        return summary
      },
      userInfo:async(revision,input)=>{
        const id=input.alias
        window.calls.push('info '+id)
        if(input.secretKey==='invalid')throw new Error('HTTP 403 · 获取 VMRack 账号信息失败')
        tokens.set(id,'fixture-token')
        accounts=[{...account(id),summary:{email:id+'***@example.test',balanceCents:'0',updatedAt:'2026-12-09T03:04:05.000Z'}},...accounts]
        return {revision,accounts}
      },
      transferToken:async(_rev,id)=>{
        if(window.delayInfo)await new Promise(resolve=>{window.finishInfo=resolve;window.delayInfo=false})
        return tokens.get(id)??null
      },
      disconnect:async(_revision,id)=>{accounts=accounts.filter(row=>row.revision!==id)},
      resources:async(_rev,id,kind,relatedId)=>{
        window.resourceCalls??=[];window.resourceCalls.push([id,kind,relatedId])
        if(relatedId)return [{id:'related',values:{cidr:'192.0.2.0/24',resource_name:'web',direction:'1'}}]
        return [{id:'101',values:{name:window.edited?.[kind]||'fixture-'+kind,remark:'fixture-'+kind,fingerprint:'SHA256:test'}},...(window.created?.[kind]?[{id:'102',values:{name:window.created[kind].name}}]:[])]
      },
      createResource:async(_rev,id,kind,data)=>{if(id!=='first')throw Error('Wrong account');window.created??={};window.created[kind]=data},
      editResource:async(_rev,_account,kind,_id,edit)=>{window.edited??={};window.edited[kind]=edit.value},
      list:async(_revision,id)=>{
        window.calls.push('servers '+id)
        if(window.listOffline)throw new Error('网络连接失败')
        if(id==='first')throw new Error('无权读取服务器列表')
        if(window.fixtureServers)return structuredClone(window.fixtureServers)
        return []
      }
    }}
    if(location.search==='?old-preload')delete window.termdesk.vmrack.userInfo
    if(location.search==='?old-main')window.termdesk.vmrack.summary=async()=>{throw new Error("No handler registered for 'vmrack:summary'")}
  })
  await page.goto(server.resolvedUrls.local[0]+'fixture.html')
  const click=name=>page.getByRole('button',{name,exact:true}).click()
  const visible=text=>page.getByText(text,{exact:true}).waitFor()
  const card=name=>page.getByRole('listitem').filter({has:page.getByRole('heading',{name,exact:true})})
  await card('first').getByText('$ 0.00',{exact:true}).waitFor()
  await card('first').getByText('暂无记录',{exact:true}).waitFor()
  await card('second').getByText('暂无已保存的邮箱和余额，点击刷新获取。').waitFor()
  assert.deepEqual(await page.evaluate(()=>window.cardCalls),[])
  await card('first').getByRole('button',{name:'查看资源转移 Token'}).click()
  await visible('本地尚未保存 Token，请关闭弹窗并刷新此账号。')
  await click('关闭弹窗')
  assert.deepEqual(await page.evaluate(()=>window.cardCalls),[])
  assert.deepEqual(await page.evaluate(()=>window.calls),[])
  await click('刷新 second 的邮箱和余额')
  await page.locator('.tips-stack').getByText('账号暂时无法读取').waitFor()
  await page.evaluate(()=>{window.cardRetry=true})
  await click('重新读取 second 的账号信息')
  await card('second').getByText('未提供',{exact:true}).waitFor()
  await card('second').getByText('$ 12.99',{exact:true}).waitFor()
  await card('first').getByText('first***@example.test',{exact:true}).waitFor()
  await card('first').getByText('$ 0.00',{exact:true}).waitFor()
  assert.deepEqual(await page.evaluate(()=>window.cardCalls),['second','second'])
  assert.deepEqual(await page.evaluate(()=>window.calls),[])
  assert.equal(await page.getByText('资源转移 Token',{exact:true}).count(),0)
  await click('刷新 first 的邮箱和余额')
  await card('first').getByText('$ 6.00',{exact:true}).waitFor()
  assert.deepEqual(await page.evaluate(()=>window.cardCalls),['second','second','first'])
  await page.evaluate(()=>{window.offline=true})
  await click('刷新 first 的邮箱和余额')
  await page.locator('.tips-stack').getByText('网络连接失败').waitFor()
  await card('first').getByText('$ 6.00',{exact:true}).waitFor()
  await page.evaluate(()=>{window.offline=false})
  await click('进入 first 的控制台')
  await visible('无权读取服务器列表')
  assert.deepEqual(await page.evaluate(()=>window.calls),['servers first'])
  for(const [label,kind] of [['裸金属','metal'],['云硬盘','disk'],['快照','snapshot'],['备份','backup'],['防火墙','firewall'],['SSH 密钥','ssh']]){
    await click(label)
    await visible('fixture-'+kind)
    await click('fixture-'+kind)
    const dialog=page.getByRole('dialog')
    await dialog.getByText('101',{exact:true}).waitFor()
    if(kind==='firewall')await dialog.getByText('192.0.2.0/24').waitFor()
    if(kind==='ssh')await dialog.getByText('web',{exact:true}).waitFor()
    await dialog.getByRole('button',{name:'关闭弹窗'}).click()
    if(kind==='firewall'||kind==='ssh'){
      const action=kind==='ssh'?'导入公钥':'创建安全组'
      await click(action)
      await page.getByLabel('名称',{exact:true}).fill('new-'+kind)
      if(kind==='ssh')await page.getByLabel('OpenSSH 公钥',{exact:true}).fill('ssh-ed25519 AAAA fixture')
      await page.getByRole('dialog').getByRole('button',{name:action,exact:true}).click()
      await visible('new-'+kind)
    }
    if(kind==='disk'){
      await click('重命名 fixture-disk')
      await page.getByLabel('名称',{exact:true}).fill('renamed-disk')
      await click('保存修改')
      await visible('renamed-disk')
    }
  }
  const readsBeforeSsl=await page.evaluate(()=>window.resourceCalls.length)
  await click('SSL 证书')
  await visible('证书列表暂不可用')
  assert.equal(await page.getByRole('button',{name:'打开 VMRack 官网控制台'}).count(),0)
  assert.equal(await page.evaluate(()=>window.resourceCalls.length),readsBeforeSsl)
  assert.ok((await page.evaluate(()=>window.resourceCalls)).every(([account])=>account==='first'))
  assert.deepEqual(await page.evaluate(()=>window.calls),['servers first'])
  await click('返回账号列表')
  await click('进入 second 的控制台')
  await visible('此账户在当前地域没有服务器')
  await click('返回账号列表')
  await click('添加账号')
  await page.getByLabel('账号备注',{exact:true}).fill('third')
  await page.getByLabel('Access Key ID',{exact:true}).fill('TEST_KEY')
  await page.getByLabel('Secret Key',{exact:true}).fill('invalid')
  await click('连接并保存')
  await visible('HTTP 403 · 获取 VMRack 账号信息失败')
  await page.getByLabel('Secret Key',{exact:true}).fill('valid-fixture')
  await click('连接并保存')
  await card('third').getByText('$ 0.00',{exact:true}).waitFor()
  assert.equal(await page.getByRole('dialog').count(),0)
  assert.equal(await page.getByRole('heading',{name:'VMRack 控制台'}).count(),0)
  assert.ok(!(await page.evaluate(()=>window.cardCalls)).includes('third'))
  assert.deepEqual(await page.evaluate(()=>window.calls),['servers first','servers second','info third','info third'])
  await card('third').getByText('third***@example.test',{exact:true}).waitFor()
  assert.equal(await card('third').locator('time').getAttribute('datetime'),'2026-12-09T03:04:05.000Z')
  const action=(id,name)=>card(id).getByRole('button',{name,exact:true}).click()
  const requests=()=>page.evaluate(()=>[...window.calls,...window.cardCalls])
  const beforeToken=await requests()
  assert.deepEqual(await page.evaluate(()=>window.cardCalls),['second','second','first','first','first','second'])
  await page.evaluate(()=>{window.delayInfo=true})
  await action('third','查看资源转移 Token')
  const dialog=page.getByRole('dialog')
  const copy=dialog.getByRole('button',{name:'复制 Token',exact:true})
  assert.ok(await copy.isDisabled())
  await page.evaluate(()=>window.finishInfo())
  await dialog.getByText('fixture-token',{exact:true}).waitFor()
  await copy.click()
  await dialog.getByRole('button',{name:'关闭弹窗'}).click()
  assert.equal(await page.evaluate(()=>window.copied),'fixture-token')
  await action('second','查看资源转移 Token')
  await dialog.getByText('上次获取账号信息时，VMRack 未提供 Token。').waitFor()
  assert.ok(await copy.isDisabled())
  await dialog.getByRole('button',{name:'关闭弹窗'}).click()
  assert.deepEqual(await requests(),beforeToken)
  await action('second','移除账号')
  await dialog.getByText(/second/).waitFor()
  await dialog.getByRole('button',{name:'取消',exact:true}).click()
  assert.equal(await card('second').count(),1)
  await action('second','移除账号')
  await dialog.getByRole('button',{name:'移除账号',exact:true}).click()
  await card('second').waitFor({state:'detached'})
  assert.equal(await card('third').count(),1)
  await page.evaluate(()=>{window.fixtureServers=['keep','move','gone'].map((name,i)=>({id:name,name,address:'192.0.2.'+(i+1),imageId:'10',status:1}))})
  await click('进入 third 的控制台')
  await page.getByLabel('选择当前筛选结果').check()
  await page.getByLabel('搜索服务器名称或公网 IP').fill('keep')
  await page.evaluate(()=>{window.listOffline=true})
  await click('刷新服务器')
  await visible('刷新失败，当前显示上次读取的列表。')
  await page.locator('.tips-stack').getByText('网络连接失败').waitFor()
  assert.ok(await page.getByLabel('选择 keep',{exact:true}).isChecked())
  assert.ok(await page.getByRole('button',{name:'加入主机库'}).isDisabled())
  await page.evaluate(()=>{window.listOffline=false;window.fixtureServers.pop();window.fixtureServers[1].address='192.0.2.99'})
  await click('刷新服务器')
  await page.getByRole('alert').waitFor({state:'detached'})
  assert.equal(await page.getByLabel('搜索服务器名称或公网 IP').inputValue(),'keep')
  await page.getByLabel('搜索服务器名称或公网 IP').fill('')
  assert.ok(await page.getByLabel('选择 keep',{exact:true}).isChecked())
  assert.ok(!(await page.getByLabel('选择 move',{exact:true}).isChecked()))
  assert.equal(await page.getByLabel('选择 gone',{exact:true}).count(),0)
  assert.ok(await page.getByRole('button',{name:'加入主机库'}).isEnabled())
  const restartHint='VMRack 账号接口已更新，请完全退出并重新启动 TermDesk 后再试。'
  await page.goto(server.resolvedUrls.local[0]+'fixture.html?old-preload')
  await visible(restartHint)
  assert.equal(await page.getByRole('button',{name:'添加账号',exact:true}).isDisabled(),true)
  assert.deepEqual(await page.evaluate(()=>window.calls),[])
  await page.goto(server.resolvedUrls.local[0]+'fixture.html?old-main')
  await click('刷新 first 的邮箱和余额')
  await page.locator('.tips-stack').getByText(restartHint,{exact:true}).waitFor()
  console.log('PASS: account verification, masked token, independent errors and switching accounts')
}finally{await browser?.close();await server.close()}
