// Requires compiled Electron output and the local postgres:17-alpine fixture image.
import { createRequire } from 'node:module'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { setTimeout as wait } from 'node:timers/promises'
import assert from 'node:assert/strict'
const {_electron} = await import(process.env.TERMDESK_PLAYWRIGHT_MODULE
  ? pathToFileURL(process.env.TERMDESK_PLAYWRIGHT_MODULE).href : 'playwright')
const directory = await mkdtemp(join(tmpdir(),'termdesk-sources-'))
const docker = (...args)=>execFileSync('docker',args,{encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim()
const password = randomUUID()
let container,desktop,page
try {
  container=docker('run','--pull=never','--rm','-d','-p','127.0.0.1::5432','-e','POSTGRES_PASSWORD='+password,'postgres:17-alpine')
  const port=docker('port',container,'5432').split(':').at(-1)
  const launcher=join(directory,'launch.cjs')
  const main=join(process.env.TERMDESK_TEST_OUT || join(process.cwd(),'out'),'main/index.js')
  await writeFile(launcher,`
    const {app}=require('electron')
    app.setPath('userData',${JSON.stringify(directory)})
    app.setAppPath(${JSON.stringify(process.cwd())})
    import(${JSON.stringify(pathToFileURL(main).href)}).catch(error=>{console.error(error);app.exit(1)})
  `)
  const env={...process.env}
  delete env.ELECTRON_RUN_AS_NODE
  delete env.ELECTRON_RENDERER_URL
  desktop=await _electron.launch({executablePath:createRequire(import.meta.url)('electron'),args:[launcher],env,timeout:20000})
  assert.equal(await desktop.evaluate(({app})=>app.getPath('userData')),directory)
  page=await desktop.firstWindow()
  page.setDefaultTimeout(6500)
  const errors=[]
  page.on('pageerror',e=>errors.push(e.message))
  const click=name=>page.getByRole('button',{name,exact:true}).click()
  const field=name=>page.getByLabel(name,{exact:true})
  await page.locator('.security-form').waitFor()
  const master=randomUUID()
  await page.evaluate(value=>window.termdesk.security.setup(value,5),master)
  await click('数据库')
  await page.locator('.choices button').filter({hasText:'PostgreSQL'}).click()
  await click('Redis')
  assert.equal(await field('库编号').inputValue(),'0')
  assert.equal(await field('端口').inputValue(),'6379')
  await click('MySQL')
  assert.equal(await field('端口').inputValue(),'3306')
  await click('PostgreSQL')
  await field('连接名称').fill('demo')
  await field('端口').fill(port)
  assert.equal(await field('用户名').inputValue(),'postgres')
  await field('密码').fill(password)
  for(let i=0;;i++){
    try{
      docker('exec',container,'psql','-h','127.0.0.1','-U','postgres','-c','CREATE TABLE records AS SELECT generate_series(1,105) AS n; CREATE SCHEMA archive; CREATE TABLE archive.events(id integer);')
      break
    }catch(e){if(i>30)throw e;await wait(400)}
  }
  await field('密码').fill('invalid-test-password')
  await click('测试连接')
  await page.getByText(/认证失败/).waitFor()
  await field('密码').fill(password)
  await click('测试连接')
  await page.getByText('连接测试成功',{exact:true}).waitFor()
  await click('保存并连接')
  const schema=(name,expanded)=>page.locator('.catalog').getByRole('button',{name,exact:true,expanded}).waitFor()
  await schema('public',false)
  await schema('archive',false)
  assert.equal(await page.locator('.catalog .nested').count(),0)
  await click('archive')
  await page.getByRole('button',{name:'events',exact:true}).waitFor()
  await schema('public',false)
  await click('archive')
  await schema('archive',false)
  await field('搜索对象').fill('record')
  await field('搜索对象').press('Enter')
  await schema('public',true)
  await field('搜索对象').fill('')
  await field('搜索对象').press('Enter')
  await schema('public',false)
  await click('public')
  await click('records')
  await page.locator('.grid tbody tr').nth(99).waitFor()
  await click('下一页')
  await page.getByText('第 2 页').waitFor()
  assert.equal(await page.locator('.grid tbody tr').count(),5)
  await field('查询语句').fill('SELECT 12345 AS answer')
  await click('运行')
  await page.getByText('12345',{exact:true}).waitFor()
  await click('API 调试')
  await page.getByText('等待发送请求').waitFor()
  await click('数据库')
  await page.getByText('12345',{exact:true}).waitFor()
  await desktop.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setContentSize(900,630))
  await wait(300)
  assert.equal(await page.locator('.sources').evaluate(el=>el.scrollWidth>el.clientWidth),false)
  if(process.env.TERMDESK_TEST_OUT)await page.screenshot({path:join(process.env.TERMDESK_TEST_OUT,'db.png'),scale:'css'})
  await click('断开连接')
  await click('编辑 demo')
  assert.equal(await field('密码').inputValue(),'')
  assert.equal(await page.getByRole('dialog').evaluate(el=>el.scrollWidth>el.clientWidth),false)
  await field('连接名称').fill('test')
  await click('保存')
  await click('连接 test')
  await schema('public',false)
  await click('public')
  await click('records')
  await page.evaluate(()=>window.termdesk.security.lock())
  await page.locator('.security-form').waitFor()
  await assert.rejects(page.evaluate(()=>window.termdesk.dataSources.list()))
  await page.evaluate(value=>window.termdesk.security.unlock(value),master)
  await click('数据库')
  await click('移除 test')
  await click('移除连接')
  await page.getByText('尚未保存连接').waitFor()
  assert.deepEqual(errors,[])
  console.log('Passed desktop connection, table paging, SQL, navigation, edit, lock and removal.')
} catch(error) {
  if(page&&!page.isClosed())console.error((await page.locator('body').innerText()).slice(-420))
  throw error
} finally {
  await desktop?.close().catch(()=>{})
  if(container)docker('stop','-t','1',container)
  await rm(directory,{recursive:true,force:true})
}
