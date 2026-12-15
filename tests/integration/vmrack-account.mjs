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
    const rules=[
      {id:'31',values:{direction:'1',action:'1',protocol:'1',port_range:'-1/-1',cidr:'192.0.2.0/24',description:''}},
      {id:'32',values:{direction:'2',action:'1',protocol:'2',port_range:'80-443',cidr:'198.51.100.0/24',description:'web'}}
    ]
    const bindings=[{id:'41',values:{resource_name:'web-01',resource_type:'1',region_name:'Los Angeles',linked_at:''}}]
    window.firewallChanges=[]
    window.diskChanges=[]
    let mounted='0',autoRenew=false
    const serverId='2013000000000000001'
    function checkGroup(rev,account,group){
      if(rev!=='rev'||account!=='first'||group!=='101')throw Error('Wrong firewall scope')
    }
    window.termdesk={vmrack:{
      firewallDetail:async(rev,id,group)=>{
        checkGroup(rev,id,group)
        return {id:group,values:{name:'fixture-firewall',description:'测试安全组',created_at:'1753436823'}}
      },
      firewallBindings:async(rev,id,group)=>{
        checkGroup(rev,id,group)
        if(window.bindingFailure)throw Error('关联请求失败')
        return structuredClone(bindings)
      },
      firewallCommand:async(rev,id,group,command)=>{
        checkGroup(rev,id,group)
        if(window.denyChange)throw Error('无权修改此安全组')
        window.firewallChanges.push(structuredClone(command))
        if(command.type==='unbind')bindings.splice(bindings.findIndex(b=>b.id===command.id),1)
        if(command.type==='create')rules.push({id:'33',values:{...command.rule,action:'1'}})
        if(command.type==='update')rules.find(row=>row.id===command.id).values={...command.rule,action:'1'}
        if(command.type==='delete')rules.splice(rules.findIndex(row=>row.id===command.id),1)
      },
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
        if(kind==='disk')return [
          {id:'100',values:{name:'system-01',disk_type:'1',server_id:serverId,status:'4'}},
          {id:'101',values:{name:window.edited?.disk||'fixture-disk',size_gb:'2000',disk_type:'2',status:mounted==='0'?'2':'4',
            server_id:mounted,auto_renew:String(autoRenew),expire_at:'1800000000',region_id:'10'}}
        ]
        if(kind==='firewall'&&relatedId){checkGroup(_rev,id,relatedId);return structuredClone(rules)}
        if(relatedId)return [{id:'related',values:{cidr:'192.0.2.0/24',resource_name:'web',direction:'1'}}]
        return [{id:'101',values:{name:window.edited?.[kind]||'fixture-'+kind,remark:'fixture-'+kind,fingerprint:'SHA256:test'}},...(window.created?.[kind]?[{id:'102',values:{name:window.created[kind].name}}]:[])]
      },
      metalDetail:async(_rev,account,id)=>{
        if(account!=='first'||id!=='101')throw Error('Wrong metal')
        return {serverId:id,name:'fixture-metal',addresses:['192.0.2.15'],address:'192.0.2.15',hardware:[],lineId:'',status:1,os:'Debian 12'}
      },
      diskCommand:async(rev,account,id,cmd)=>{
        if(rev!=='rev'||account!=='first'||id!=='101')throw Error('Wrong disk')
        window.diskChanges.push(cmd)
        if(cmd.type==='autoRenew')autoRenew=cmd.enabled
        else mounted=cmd.type==='attach'?cmd.serverId:'0'
      },
      renewalQuotes:async(rev,account,id,resource)=>{
        if(rev!=='rev'||account!=='first'||resource!=='disk'||id!=='101')throw Error('Wrong renewal')
        return [{resource,resourceId:id,kind:'renewal',ticket:'disk-ticket',months:'3',total:'1350'}]
      },
      purchase:async(_rev,_account,ticket)=>{
        if(ticket!=='disk-ticket')throw Error('Wrong offer')
        return {id:'2101',amount:'1350',payment:'2'}
      },
      order:async(_rev,_account,id)=>({id,amount:'1350',payment:'2'}),
      createResource:async(_rev,id,kind,data)=>{if(id!=='first')throw Error('Wrong account');window.created??={};window.created[kind]=data},
      editResource:async(_rev,_account,kind,_id,edit)=>{window.edited??={};window.edited[kind]=edit.value},
      list:async(_revision,id)=>{
        window.calls.push('servers '+id)
        if(window.listOffline)throw new Error('网络连接失败')
        if(id==='first'&&window.choosingDisk)return [
          {serverId,name:'attach-vps',address:'192.0.2.7',regionId:'10',status:1},
          {serverId:'12',name:'other-region',regionId:'11',status:1}
        ]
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
  await page.getByRole('button',{name:'刷新 second 的邮箱和余额'}).hover()
  await page.locator('.action-tip').filter({hasText:'刷新邮箱和余额'}).waitFor({timeout:1500})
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
    const row=page.getByRole('row').filter({hasText:'fixture-'+kind})
    const actions=row.locator('td:last-child button')
    const labels={
      metal:['重命名'],disk:['挂载云硬盘','续费云硬盘','重命名'],ssh:['重命名'],firewall:['编辑安全组'],
      snapshot:['回滚快照','删除快照'],backup:['恢复备份','续费备份','更多操作']
    }[kind]
    assert.equal(await actions.count(),labels.length,kind)
    assert.ok(await actions.evaluateAll(buttons=>buttons.every(button=>
      !button.title && button.getAttribute('aria-label') && button.querySelector('svg') && !button.innerText.trim()
    )),kind)
    for(const [index,label] of labels.entries()){
      await actions.nth(index).hover()
      await page.locator('.action-tip:visible').filter({hasText:label}).waitFor({timeout:1500})
    }
    if(kind==='backup'){
      await page.getByRole('button',{name:'下一页',exact:true}).hover()
      await page.locator('.action-tip').filter({hasText:'下一页'}).waitFor({timeout:1500})
    }
    await row.locator('td').first().hover()
    await page.locator('.action-tip').waitFor({state:'hidden',timeout:1500})
    if(['metal','ssh','firewall'].includes(kind)){
      const edit=kind==='firewall'?'编辑安全组':'重命名'
      await click(edit+' fixture-'+kind)
      const form=page.getByRole('dialog',{name:edit})
      assert.equal(await form.getByLabel('名称',{exact:true}).inputValue(),'fixture-'+kind)
      await form.getByRole('button',{name:'取消'}).click()
    }
    if(kind==='ssh'){
      const search=page.getByPlaceholder('搜索密钥名称或公钥指纹')
      await search.fill('sha256:test')
      assert.equal(await page.locator('.resource-box tbody td').first().innerText(),'fixture-ssh')
      await search.clear()
    }
    if(kind==='backup')await page.getByTitle('备份 ID 101',{exact:true}).click()
    else await click('fixture-'+kind)
    const dialog=page.getByRole('dialog')
    if(kind==='metal'){
      await page.getByRole('region',{name:'裸金属详情'}).getByText('Debian 12').waitFor()
      await click('返回裸金属列表')
      await visible('fixture-metal')
    }else if(kind==='firewall'){
      await visible('测试安全组')
      await visible('192.0.2.0/24')
      assert.equal(await page.locator('.firewall dd').first().innerText(),'2')
      assert.equal(await page.getByText('198.51.100.0/24').count(),0)
      await click('新增规则')
      await visible('请输入有效的 CIDR，如 192.0.2.0/24')
      await page.getByLabel('来源 CIDR').fill('192.0.2.15/32')
      await page.evaluate(()=>{window.denyChange=true})
      await click('新增规则')
      await click('确认新增入站规则')
      await page.locator('.tips-stack').getByText('无权修改此安全组').waitFor()
      await dialog.getByRole('button',{name:'取消'}).click()
      assert.equal(await page.getByLabel('来源 CIDR').inputValue(),'192.0.2.15/32')
      await page.evaluate(()=>{window.denyChange=false})
      await click('出站规则')
      await visible('198.51.100.0/24')
      await page.getByRole('combobox',{name:'协议'}).click()
      await page.getByRole('option',{name:'TCP',exact:true}).click()
      await page.getByLabel('端口或范围').fill('443')
      await page.getByLabel('目标 CIDR').fill('203.0.113.0/24')
      await click('新增规则')
      await click('确认新增出站规则')
      await visible('203.0.113.0/24')
      await page.getByRole('button',{name:'编辑规则 33'}).hover()
      await page.locator('.action-tip').filter({hasText:'编辑规则'}).waitFor({timeout:1500})
      await click('编辑规则 33')
      await page.getByLabel('规则备注').fill('edited')
      await click('保存规则')
      await click('确认修改出站规则')
      await visible('edited')
      await click('删除规则 33')
      await click('确认删除出站规则')
      await page.getByText('edited',{exact:true}).waitFor({state:'hidden'})
      await page.evaluate(()=>{window.bindingFailure=true})
      await click('刷新详情')
      await visible('198.51.100.0/24')
      await click('关联实例')
      await page.getByRole('alert').filter({hasText:'关联请求失败'}).waitFor()
      await page.evaluate(()=>{window.bindingFailure=false})
      await click('重试')
      await visible('Los Angeles')
      await click('解绑实例 web-01')
      await dialog.getByRole('button',{name:'取消'}).click()
      await click('解绑实例 web-01')
      await click('确认解绑实例')
      await visible('暂无关联实例')
      const changes=await page.evaluate(()=>window.firewallChanges)
      assert.deepEqual(changes.map(v=>v.type),['create','update','delete','unbind'])
      assert.equal(changes[0].rule.direction,'2')
      assert.equal(changes[0].rule.protocol,'2')
      assert.deepEqual(changes.at(-1),{type:'unbind',id:'41',resourceType:'1'})
      await click('返回防火墙列表')
    }else{
      await dialog.getByText('101',{exact:true}).waitFor()
      if(kind==='ssh')await dialog.getByText('web',{exact:true}).waitFor()
      await dialog.getByRole('button',{name:'关闭弹窗'}).click()
    }
    if(kind==='firewall'||kind==='ssh'){
      const action=kind==='ssh'?'导入公钥':'创建安全组'
      await click(action)
      await page.getByLabel('名称',{exact:true}).fill('new-'+kind)
      if(kind==='ssh')await page.getByLabel('OpenSSH 公钥',{exact:true}).fill('ssh-ed25519 AAAA fixture')
      await page.getByRole('dialog').getByRole('button',{name:action,exact:true}).click()
      await visible('new-'+kind)
    }
    if(kind==='disk'){
      const filter=page.getByRole('combobox',{name:'磁盘类型'})
      const choose=async name=>{await filter.click();await page.getByRole('option',{name,exact:true}).click()}
      assert.match(await filter.innerText(),/数据盘/)
      assert.equal(await page.getByText('system-01').count(),0)
      await choose('系统盘')
      await visible('system-01')
      assert.equal(await page.getByRole('button',{name:/^(挂载|卸载|续费) /}).count(),0)
      await choose('全部类型')
      assert.equal(await page.locator('.resource-box tbody tr').count(),2)
      await choose('数据盘')
      await page.evaluate(()=>{window.choosingDisk=true})
      await click('挂载 fixture-disk')
      assert.ok(await dialog.getByRole('button',{name:'确认挂载云硬盘'}).isDisabled())
      await dialog.getByRole('combobox',{name:'目标云服务器'}).click()
      assert.equal(await page.getByRole('option').count(),1)
      await page.getByRole('option',{name:/attach-vps/}).click()
      await click('确认挂载云硬盘')
      await page.evaluate(()=>{window.choosingDisk=false})
      await click('卸载 fixture-disk')
      assert.ok(await dialog.getByRole('button',{name:'确认卸载云硬盘'}).isDisabled())
      await dialog.getByRole('button',{name:'取消'}).click()
      assert.equal(await page.evaluate(()=>window.diskChanges.length),1)
      await click('卸载 fixture-disk')
      await dialog.getByRole('checkbox').check()
      await click('确认卸载云硬盘')
      await page.getByRole('switch',{name:'自动续费 fixture-disk'}).click()
      await click('确认开启自动续费')
      await page.getByRole('switch',{checked:true}).waitFor()
      assert.deepEqual(await page.evaluate(()=>window.diskChanges),[
        {type:'attach',serverId:'2013000000000000001'},{type:'detach',serverId:'2013000000000000001'},{type:'autoRenew',enabled:true}
      ])
      await click('续费 fixture-disk')
      await dialog.getByText('云硬盘续费',{exact:true}).waitFor()
      await dialog.getByRole('button',{name:/3 个月/}).waitFor()
      await click('核对并续费')
      await dialog.getByText('2101',{exact:true}).waitFor()
      await dialog.getByRole('button',{name:'关闭',exact:true}).click()
      await click('重命名 fixture-disk')
      await page.getByLabel('名称',{exact:true}).fill('renamed-disk')
      await click('保存修改')
      await visible('renamed-disk')
    }
  }
  const readsBeforeDomains=await page.evaluate(()=>window.resourceCalls.length)
  const nav=page.getByRole('navigation',{name:'VMRack 资源导航'})
  const domains=['域名管理','DNS 解析','SSL 证书']
  assert.deepEqual(await nav.locator('h2').allTextContents(),['计算','存储','安全','域名','交易'])
  assert.deepEqual(await nav.locator('div').filter({has:page.getByRole('heading',{name:'域名',exact:true})}).getByRole('button').allTextContents(),domains)
  for(const name of domains){
    await click(name)
    const panel=page.getByRole('region',{name,exact:true})
    await panel.getByRole('heading',{name,exact:true}).waitFor()
    assert.equal(await nav.locator('[aria-current="page"]').innerText(),name)
    assert.equal(await panel.getByRole('status').innerText(),'VMRack暂未开放')
    assert.equal(await panel.getByRole('table').count(),0)
  }
  assert.equal(await page.getByRole('button',{name:'打开 VMRack 官网控制台'}).count(),0)
  assert.equal(await page.evaluate(()=>window.resourceCalls.length),readsBeforeDomains)
  assert.ok((await page.evaluate(()=>window.resourceCalls)).every(([account])=>account==='first'))
  assert.deepEqual(await page.evaluate(()=>window.calls),['servers first','servers first'])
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
  assert.deepEqual(await page.evaluate(()=>window.calls),['servers first','servers first','servers second','info third','info third'])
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
  console.log('PASS: account verification, masked token, independent errors, firewall rules and bindings, switching accounts')
}finally{await browser?.close();await server.close()}
