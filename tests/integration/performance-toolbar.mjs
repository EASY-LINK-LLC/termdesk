// Exercise the actual terminal toolbar with a simulated SSH bridge and no remote host.
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { createServer } from 'vite'
const { chromium } = await import(process.env.TERMDESK_PLAYWRIGHT_MODULE
  ? pathToFileURL(process.env.TERMDESK_PLAYWRIGHT_MODULE).href : 'playwright')
const entry = `
import {createApp} from 'vue'
import ConnectionView from '/src/components/ConnectionView.vue'
import '/src/styles.css'
import '/src/components/operations/operations.css'
import {applySkin} from '/src/terminalPreferences.ts'
import {securityState} from '/src/security.ts'
securityState.locked=false
window.security=securityState
window.applySkin=applySkin
applySkin('light')
const host={id:'fixture',name:'Fixture',address:'127.0.0.1',port:22,username:'devops',auth:'password',tags:[],group:'',note:'',favorite:false}
window.sftp=[]
createApp(ConnectionView,{host,active:true,visible:true,initialCredentialId:'fixture-credential',
  onFile:path=>window.sftp.push(['file',path]),onDirectory:path=>window.sftp.push(['directory',path])}).mount('#fixture')
`
const server=await createServer({configFile:'config/vite.web.config.ts',server:{host:'127.0.0.1',port:5190,strictPort:false},plugins:[{
  name:'performance-toolbar-fixture',
  resolveId(id){ if(id==='/fixture.js')return id },
  load(id){ if(id==='/fixture.js')return entry },
  configureServer(server){server.middlewares.use('/fixture.html',(_req,res)=>{
    res.setHeader('Content-Type','text/html')
    res.end('<div id="terminal-title-actions"></div><div id="fixture" class="terminal-pane" style="display:flex;height:860px;width:100vw;min-width:0"></div><script type="module" src="/fixture.js"></script>')
  })}
}]})
let browser
try {
  await server.listen()
  browser=await chromium.launch({channel:'chrome',headless:true})
  const page=await browser.newPage({viewport:{width:1280,height:920}, deviceScaleFactor:2})
  page.on('pageerror',error=>console.error('Fixture error:',error.message))
  page.setDefaultTimeout(8000)
  await page.addInitScript(()=>{
    let onEvent
    window.connectionState=state=>onEvent({type:'state',id:'fixture-session',state,message:''})
    window.reads=[];let idle=0,rx=0,tx=0
    window.scans=[];window.mountReads=0;window.cancelled=0
    window.disks=[{path:'/',total:100*2**30,used:61.3*2**30,inodes:7},{path:'/data',total:1024*2**30,used:323*2**30,inodes:12}]
    const credential={id:'fixture-credential',username:'devops',kind:'password',name:'Fixture'}
    window.termdesk={vault:{available:async()=>true,forHost:async()=>credential,list:async()=>[credential]},ssh:{
      create:async()=>'fixture-session',connect:async id=>onEvent({type:'state',id,state:'connected',message:''}),
      resize:async()=>{}, close:async()=>{}, history:async()=>[],
      onEvent:f=>{onEvent=f;return ()=>{}},
      cancelScan:async()=>{window.cancelled++;window.finishScan?.()},
      operation:async(id,kind,input)=>{
  if(kind==='terminalStatus')return {restricted:false,root:false}
        if(kind==='mounts'){window.mountReads++;return structuredClone(window.disks)}
        if(kind==='directories'){
          window.scans.push(input.path)
          if(window.holdScan)await new Promise(resolve=>window.finishScan=resolve)
          return input.path==='/data'?[{path:'/data/logs',size:1024,kind:'directory'},...Array.from({length:25},(_,i)=>({path:'/data/'+i,size:512,kind:'file'}))]
            :[{path:input.path.replace(/\/$/,'')+'/example.log',size:1024,kind:'file'}]
        }
        if(kind!=='performance')throw new Error('Unexpected operation')
        window.reads.push(id)
        const n=window.reads.length
        idle+= 1000-Math.round(240+90*Math.sin(n*.52)+55*Math.cos(n*1.7)+(n%7===0?380:0))
        rx+=Math.round(2e6*(8+5*Math.sin(n*.83)+2*Math.cos(n*2.3)))
        tx+=Math.round(2e6*(3+2*Math.cos(n*.45)+Math.sin(n*1.7)))
        return {
          cpu:{cores:8,total:n*1000,idle},
          memory:{used:(9+Math.sin(n*.34)*.7+n*.04)*2**30,total:16*2**30},
          disks:structuredClone(window.disks),
          network:{time:n*2,defaultName:'eth0',interfaces:[
            {name:'lo',index:1,rx:'0',tx:'0'},
            {name:'eth0',index:2,rx:String(rx),tx:String(tx)},
          ]},
        }
      }
    }}
  })
  await page.clock.install()
  await page.goto(server.resolvedUrls.local[0]+'fixture.html')
  const tool=name=>page.getByRole('button',{name,exact:true})
  const panel=page.locator('.performance')
  const reads=()=>page.evaluate(()=>window.reads.length)
  await panel.getByText('采样中',{exact:true}).waitFor()
  const toolbar=page.locator('.terminal-tool-tabs button')
  assert.deepEqual(await toolbar.evaluateAll(items=>items.slice(-2).map(item=>item.getAttribute('aria-label'))),['机器性能','运维工具'])
  assert.equal(await tool('机器性能').getAttribute('aria-pressed'),'true')
  await page.clock.runFor(2100)
  await panel.getByText('实时',{exact:true}).waitFor()
  assert.match(await panel.innerText(),/MiB\/s/)
  assert.match(await panel.innerText(),/61.3%/)
  assert.equal(await page.evaluate(()=>window.reads.every(id=>id==='fixture-session')),true)
  if(process.env.TERMDESK_PREVIEW)await page.clock.runFor(60000)
  const aside=page.locator('.terminal-tools')
  for (const [width,theme] of [[504,'light'],[260,'dark'],[300,'light']]) {
    await aside.evaluate((el,[width,theme])=>{el.style.width=width+'px';window.applySkin(theme)},[width,theme])
    await page.mouse.move(0,0)
    await page.waitForTimeout(350)
    await page.clock.runFor(400)
    const metrics=await aside.evaluate(el=>{
      const nav=el.querySelector('nav'),btn=nav.querySelector('.selected'),body=el.querySelector('.performance')
      const style=getComputedStyle(nav,'::before')
      return [el.getBoundingClientRect().right-innerWidth,body.querySelectorAll("h3")[1].offsetHeight-22,nav.scrollWidth-nav.clientWidth,body.scrollWidth-body.clientWidth,
        Math.abs(btn.offsetLeft-parseFloat(style.left)-new DOMMatrix(style.transform).m41)]
    })
    assert.ok(metrics.every(v=>v<=1),JSON.stringify(metrics))
    if(process.env.TERMDESK_PREVIEW)await aside.screenshot({path:process.env.TERMDESK_PREVIEW+'/performance-'+width+'.png'})
  }
  async function checkStopped() {
    const count=await reads()
    await page.clock.runFor(4500)
    assert.equal(await reads(),count)
  }
  assert.deepEqual(await page.evaluate(()=>[window.scans,window.mountReads]),[[],0])
  await panel.locator('.mount-row').filter({hasText:'/data'}).click()
  const list=panel.locator('.directory-list')
  const diskToolbar=panel.locator('.disk-toolbar')
  await list.waitFor()
  assert.deepEqual((await diskToolbar.locator('button').allTextContents()).map(label=>label.trim()),['在 SFTP 中打开','扫描目录'])
  await page.evaluate(()=>{window.holdScan=true})
  const position=()=>panel.evaluate(el=>[el.scrollTop,el.querySelector('.network').getBoundingClientRect().top,el.querySelector('.directory-list').getBoundingClientRect().top])
  await panel.evaluate(el=>el.scrollTop=el.scrollHeight)
  const before=await position()
  assert.ok(before[0]>0)
  const graph=await panel.locator('.network .graph').elementHandle()
  await panel.locator('.dir-select[title="/data/logs"]').dblclick()
  await tool('取消扫描').waitFor()
  assert.deepEqual(await position(),before)
  assert.equal(await list.locator('.dir-row').count(),26)
  await page.evaluate(()=>{window.holdScan=false;window.finishScan()})
  const file=panel.locator('.dir-select[title="/data/logs/example.log"]')
  await file.waitFor()
  assert.deepEqual(await position(),before)
  assert.ok(await graph.evaluate(el=>el.isConnected))
  assert.equal(await list.evaluate(el=>el.scrollTop),0)
  await aside.evaluate(el=>el.style.width='260px')
  assert.ok(await diskToolbar.evaluate(el=>el.scrollWidth<=el.clientWidth && el.querySelector('.sftp-button').offsetTop===el.querySelector('.scan-button').offsetTop))
  await file.click()
  await page.evaluate(()=>window.disks[1].used=512*2**30)
  await page.clock.runFor(4300)
  assert.deepEqual(await page.evaluate(()=>window.scans),['/data','/data/logs'])
  assert.equal(await file.getAttribute('aria-pressed'),'true')
  await panel.locator('.mount-row[aria-pressed=true]').getByText('50.0%').waitFor()
  await tool('在 SFTP 中打开').click()
  await tool('上一级').click()
  await tool('在 SFTP 中打开').click()
  assert.deepEqual(await page.evaluate(()=>window.sftp),[['file','/data/logs/example.log'],['directory','/data']])
  await page.evaluate(()=>{window.holdScan=true})
  await tool('扫描目录').click()
  await tool('取消扫描').waitFor()
  await page.evaluate(()=>{window.disks.pop()})
  await page.clock.runFor(2100)
  await panel.locator('.mount-card').waitFor()
  assert.equal(await page.evaluate(()=>window.cancelled),1)
  assert.equal(await panel.locator('.directory-path').innerText(),'/')
  assert.equal(await panel.locator('.dir-row').count(),0)
  assert.match(await panel.locator('.mount-card').innerText(),/inode 使用率 7%/)
  await page.evaluate(()=>{window.holdScan=false})
  await tool('扫描目录').click()
  await panel.locator('.dir-select[title="/example.log"]').waitFor()
  await aside.evaluate(el=>{el.style.width='482px';window.applySkin('dark');el.querySelector('.performance').scrollTop=0})
  if(process.env.TERMDESK_PREVIEW){
    await page.setViewportSize({width:1280,height:1060})
    await page.locator('#fixture').evaluate(el=>el.style.height='1020px')
    await page.mouse.move(0,0)
    await page.clock.runFor(500)
    await page.waitForTimeout(350)
    await aside.screenshot({path:process.env.TERMDESK_PREVIEW+'/disk-performance.png',scale:'css'})
  }
  const nic=page.getByRole('combobox',{name:'选择网卡'})
  await nic.click()
  await page.getByRole('option',{name:'lo',exact:true}).click()
  await panel.getByText('0 B/s',{exact:true}).first().waitFor()
  await tool('暂停采样').click()
  await checkStopped()
  await tool('继续采样').click()
  await page.clock.runFor(2100)
  await panel.getByText('实时',{exact:true}).waitFor()
  await page.evaluate(()=>window.security.locked=true)
  await checkStopped()
  await page.evaluate(()=>window.security.locked=false)
  await page.clock.runFor(2100)
  await panel.getByText('实时',{exact:true}).waitFor()
  await tool('收起终端工具').click()
  await checkStopped()
  await tool('展开终端工具').click()
  await page.clock.runFor(2100)
  await panel.getByText('实时',{exact:true}).waitFor()
  await panel.locator('.dir-select[title="/example.log"]').waitFor()
  assert.deepEqual(await page.evaluate(()=>window.scans),['/data','/data/logs','/data','/data','/'])
  await tool('运维工具').click()
  await page.getByText('常用功能',{exact:true}).waitFor()
  assert.equal(await page.evaluate(()=>window.mountReads),0)
  assert.equal(await tool('磁盘占用').count(),0)
  await page.evaluate(()=>window.connectionState('connected'))
  await checkStopped()
  assert.equal(await tool('运维工具').getAttribute('aria-pressed'),'true')
  await tool('收起终端工具').click()
  await page.evaluate(()=>window.connectionState('closed'))
  await tool('重新连接').click()
  await panel.getByText('采样中',{exact:true}).waitFor()
  assert.equal(await tool('机器性能').getAttribute('aria-pressed'),'true')
  await page.clock.runFor(2100)
  await panel.getByText('实时',{exact:true}).waitFor()
  console.log('PASS: SSH performance toolbar, narrow layouts, sampling lifecycle')
} finally {await browser?.close();await server.close()}
