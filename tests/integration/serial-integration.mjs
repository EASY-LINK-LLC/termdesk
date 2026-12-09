// macOS: run after npm run build. Only the disposable PTY is exposed to the test window.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = fileURLToPath(new URL('../../', import.meta.url)), require = createRequire(import.meta.url)
const {_electron} = await import(pathToFileURL(process.env.TERMDESK_PLAYWRIGHT_MODULE || join(root, 'node_modules/playwright/index.mjs')).href)
const dir = await mkdtemp(join(tmpdir(), 'termdesk-serial-'))
const online = join(dir, 'online'), launcher = join(dir, 'launcher.cjs')
let application, peer
try {
  assert.equal(process.platform, 'darwin')
  peer = spawn('python3', ['-u', '-c', [
    'import os, pty, tty', 'master, slave = pty.openpty()', 'tty.setraw(slave)',
    'print(os.ttyname(slave))', 'while True:', ' data = os.read(master, 4096)', ' os.write(master, data.upper())'
  ].join('\n')])
  const lines = createInterface({input:peer.stdout})
  const device = (await lines[Symbol.asyncIterator]().next()).value
  assert.match(device, /^\/dev\/tty/)
  await writeFile(online, '')
  await writeFile(launcher, `
    const {app, safeStorage} = require('electron')
    app.setPath('userData', ${JSON.stringify(dir)})
    app.setAppPath(${JSON.stringify(root)})
    safeStorage.isAsyncEncryptionAvailable = async () => true
    safeStorage.encryptStringAsync = async value => Buffer.from(value)
    safeStorage.decryptStringAsync = async value => ({result:value.toString()})
    const binding = require(${JSON.stringify(require.resolve('@serialport/bindings-cpp'))}).autoDetect()
    binding.list = async () => require('node:fs').existsSync(${JSON.stringify(online)}) ? [{path:${JSON.stringify(device)}}] : []
    import(${JSON.stringify(pathToFileURL(join(root, 'out/main/index.js')).href)})
  `)
  const env = {...process.env}
  delete env.ELECTRON_RUN_AS_NODE
  delete env.ELECTRON_RENDERER_URL
  application = await _electron.launch({executablePath:require('electron'),args:[launcher],env})
  const page = await application.firstWindow(), errors = []
  page.setDefaultTimeout(8000)
  page.on('pageerror', error => errors.push(error.message))
  await page.locator('.security-form').waitFor()
  const password = randomBytes(24).toString('hex')
  await page.evaluate(value => window.termdesk.security.setup(value,5),password)
  await page.getByRole('button',{name:'新增串口',exact:true}).click()
  await page.getByRole('dialog',{name:'新增串口',exact:true}).waitFor()
  assert.equal(await page.getByLabel('连接协议',{exact:true}).count(),0)
  await page.getByLabel('检测到的串口').click()
  await page.getByRole('option',{name:device,exact:true}).click()
  await page.getByLabel('主机名称',{exact:true}).fill('串口回环')
  await page.getByLabel('波特率',{exact:true}).fill('9600')
  assert.equal(await page.getByLabel('用户名',{exact:true}).count(),0)
  await page.getByRole('button',{name:'保存主机'}).click()
  const card = page.locator('.host-library-card').filter({hasText:'串口回环'})
  await card.waitFor()
  assert.match(await card.textContent(),/9600 baud/)
  await page.reload()
  await card.press('e')
  assert.equal(await page.getByLabel('串口设备',{exact:true}).inputValue(),device)
  assert.equal(await page.getByLabel('波特率',{exact:true}).inputValue(),'9600')
  await page.getByRole('button',{name:'取消',exact:true}).click()
  await page.getByRole('tab',{name:'SFTP',exact:true}).click()
  await page.getByRole('button',{name:'选择主机',exact:true}).first().click()
  await page.locator('.sftp-host-picker:visible').waitFor()
  assert.equal(await page.locator('.sftp-host-picker:visible').getByText('串口回环').count(),0)
  await page.getByRole('tab',{name:'主机库',exact:true}).click()
  await rm(online)
  await card.dblclick()
  await page.getByText(/未找到串口设备/).waitFor()
  await writeFile(online,'')
  await page.getByRole('button',{name:'重新连接',exact:true}).click()
  await page.locator('.top-session-tab.online').waitFor()
  const event = page.evaluate(() => new Promise(resolve => {
    const stop = window.termdesk.serial.onEvent(event => { if (event.type==='data') { stop(); resolve(event.id) } })
  }))
  await page.keyboard.type('hello')
  await page.waitForFunction(()=>document.querySelector('.serial-session .xterm-rows')?.textContent.includes('HELLO'))
  const session = await event
  await page.evaluate(()=>window.termdesk.security.lock())
  const denied = await page.evaluate(async id=>{
    try { await window.termdesk.serial.write(id,'locked'); return false }
    catch { return true }
  }, session)
  assert.equal(denied,true)
  await page.evaluate(value=>window.termdesk.security.unlock(value),password)
  await page.locator('.serial-session .xterm-helper-textarea').focus()
  await page.keyboard.type('again')
  await page.waitForFunction(()=>document.querySelector('.serial-session .xterm-rows')?.textContent.includes('AGAIN'))
  await page.getByRole('button',{name:'关闭 串口回环 标签'}).click()
  await card.dblclick()
  await page.locator('.top-session-tab.online').waitFor()
  await rm(online)
  peer.kill()
  await page.getByRole('button',{name:'重新连接',exact:true}).waitFor()
  assert.deepEqual(errors,[])
  console.log('Serial host save/edit/reload, SFTP exclusion, missing-device retry, native PTY I/O, lock/unlock, reopen and disconnect passed')
} finally {
  try { await application?.close() }
  finally { peer?.kill(); await rm(dir,{force:true,recursive:true}) }
}
