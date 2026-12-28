import { createRequire } from 'node:module'
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { createServer as createTlsServer } from 'node:tls'
import { createServer } from 'node:http'
import { WebSocketServer } from 'ws'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'

import assert from 'node:assert/strict'
const { _electron } = await import(
  process.env.TERMDESK_PLAYWRIGHT_MODULE
    ? pathToFileURL(process.env.TERMDESK_PLAYWRIGHT_MODULE).href
    : 'playwright'
)
const directory = await mkdtemp(join(tmpdir(), 'termdesk-tools-'))
const server = createServer((_req, res) => res.writeHead(204).end())
const ws = new WebSocketServer({ server })
ws.on('connection', (socket) => socket.on('message', (msg) => socket.send('echo:' + msg)))
let desktop, page, tls
try {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = String(server.address().port)
  const launcher = join(directory, 'launch.cjs')
  const main = join(process.env.TERMDESK_TEST_OUT || join(process.cwd(), 'out'), 'main/index.js')
  await writeFile(
    launcher,
    `
    const {app}=require('electron')
    app.setPath('userData',${JSON.stringify(directory)})
    app.setAppPath(${JSON.stringify(process.cwd())})
    import(${JSON.stringify(pathToFileURL(main).href)}).catch(error=>{console.error(error);app.exit(1)})
  `,
  )
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.ELECTRON_RENDERER_URL
  desktop = await _electron.launch({
    executablePath: createRequire(import.meta.url)('electron'),
    args: [launcher],
    env,
    timeout: 20000,
  })
  assert.equal(await desktop.evaluate(({ app }) => app.getPath('userData')), directory)
  page = await desktop.firstWindow()
  page.setDefaultTimeout(6500)
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  const click = (name) => page.getByRole('button', { name, exact: true }).click()
  const field = (name) => page.getByLabel(name, { exact: true })
  await page.locator('.security-form').waitFor()
  const master = randomUUID()
  await page.evaluate((value) => window.termdesk.security.setup(value, 5), master)
  await click('工具集')
  const tools = page.locator('.toolbox')
  assert.equal(await tools.locator('.saved-card').count(), 48)
  if (process.env.TERMDESK_TEST_OUT)
    await tools.screenshot({ path: join(process.env.TERMDESK_TEST_OUT, 'tools.png'), scale: 'css' })
  const open = (name) => tools.getByRole('button', { name, exact: true }).click()
  const back = () => open('返回列表')
  const run = async (name, values, expected) => {
    await open(name)
    const inputs = tools.locator('form input,form textarea')
    for (const [i, value] of values.entries()) await inputs.nth(i).fill(value)
    await tools.locator('button[type=submit]').click()
    const output = tools.locator('.result,.markdown')
    await output.waitFor({ timeout: 12000 })
    if (name === 'JSON 格式化' && process.env.TERMDESK_TEST_OUT)
      await tools.screenshot({ path: join(process.env.TERMDESK_TEST_OUT, 'json.png'), scale: 'css' })
    assert.match(await output.textContent(), expected, name)
    await back()
  }
  await field('搜索工具').fill('JSON')
  assert.equal(await tools.locator('.saved-card').count(), 1)
  await field('搜索工具').fill('')
  await run('JSON 格式化', ['{"a":9007199254740993}'], /9007199254740993/)
  await run('XML 格式化', ['<a><b>ok</b></a>'], /\n  <b>ok/)
  await run('HTML 格式化', ['<section><h1>Hi</h1></section>'], /Hi/)
  await run('YAML 格式化', ['a:   1'], /a: 1/)
  await run('JavaScript 格式化', ['const x=1'], /const x = 1/)
  await run('CSS 格式化', ['a{color:red}'], /color: red/)
  await run('SQL 格式化', ['select * from users'], /\n/)
  await run('Base64 编解码', ['hello'], /aGVsbG8=/)
  await open('Base64 编解码')
  await field('方向').click()
  await page.getByRole('option', { name: '解码', exact: true }).click()
  await field('输入文本').fill('aGVsbG8=')
  await open('转换')
  assert.equal(await tools.locator('.result').innerText(), 'hello')
  await back()
  await run('URL 编解码', ['x y'], /x%20y/)
  await run('Unicode 编解码', ['你'], /\\u4f60/)
  await run('HTML 转义', ['<b>'], /&lt;b&gt;/)
  await run('进制转换', ['255'], /ff/)
  await run('时间戳转换', ['0'], /1970/)
  await run('时区转换', ['0'], /UTC/)
  await run('Cron 解析', [], /下次执行/)
  await run('Chmod 计算器', ['755'], /rwxr-xr-x/)
  await run('子网计算器', ['192.168.0.42/24'], /254/)
  await run('磁盘容量换算', ['1'], /1000000000/)
  await run('密码生成', [], /^.{24}$/)
  await run('UUID 生成', [], /^[\da-f-]{36}$/)
  await run('Hash 计算', ['abc'], /^ba7816/)
  await run('JWT 解析', ['e30.eyJhIjoxfQ.x'], /"a": 1/)
  await run('AES 加解密', ['example', 'hello'], /^TD1\./)
  await run('RSA 密钥生成', [], /BEGIN PRIVATE KEY/)
  await run('文本对比', ['a', 'b'], /- a\n\+ b/)
  await run('正则测试', ['(ab)', 'gi', 'ABC'], /AB/)
  await run('文本去重', ['a\na\nb'], /^a\nb$/)
  await run('文本统计', ['你好'], /字节  6/)
  await run('大小写转换', ['abc'], /ABC/)
  await run('MIME 类型', ['png'], /image\/png/)
  await run('URL 解析', ['https://example.test/path?q=1'], /example.test/)
  await run('Markdown 预览', ['# Hello'], /Hello/)
  for (const name of ['Git 速查', 'Linux 命令速查', 'Docker 命令速查', 'HTTP 状态码']) {
    await open(name)
    const first = await tools.locator('.entry code').first().innerText()
    await field('筛选条目').fill(first)
    assert.ok((await tools.locator('.entry').count()) >= 1)
    await back()
  }
  await open('二维码生成')
  await field('文本或链接').fill('TermDesk 工具集')
  await open('生成二维码')
  const src = await tools.locator('.output img').getAttribute('src')
  const png = { name: 'qr.png', mimeType: 'image/png', buffer: Buffer.from(src.split(',')[1], 'base64') }
  await back()
  for (const [name, pattern] of [
    ['二维码识别', /TermDesk 工具集/],
    ['图片压缩', /KiB/],
    ['文件校验', /^[\da-f]{64}$/],
  ]) {
    await open(name)
    await tools.locator('input[type=file]').setInputFiles(png)
    await tools.locator('button[type=submit]').click()
    assert.match(await tools.locator('.result').innerText(), pattern)
    await back()
  }
  await run('TCP 连通性', ['127.0.0.1', port], /TCP 连接成功/)
  await run('HTTP 检测', ['http://127.0.0.1:' + port], /HTTP 204/)
  await run('端口占用查询', [port], new RegExp(port))
  if (process.platform === 'darwin') {
    const key = join(directory, 'temporary.key'),
      cert = join(directory, 'temporary.crt')
    execFileSync(
      '/usr/bin/openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-days',
        '1',
        '-subj',
        '/CN=localhost',
        '-keyout',
        key,
        '-out',
        cert,
      ],
      { stdio: 'ignore' },
    )
    tls = createTlsServer({ key: await readFile(key), cert: await readFile(cert) }, (socket) => socket.end())
    await new Promise((resolve) => tls.listen(0, '127.0.0.1', resolve))
    await run('SSL 证书检查', ['127.0.0.1', String(tls.address().port)], /未通过验证[\s\S]*localhost/)
    await run('Ping', ['127.0.0.1'], /0\.0% packet loss/)
    await run('Traceroute', ['127.0.0.1'], /127\.0\.0\.1/)
  }
  await desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(900, 630))
  await open('网络诊断')
  await open('DNS 查询')
  await open('切换工具分类')
  assert(await tools.evaluate((el) => el.scrollWidth <= el.clientWidth))
  await open('切换工具分类')
  await open('全部工具')
  await open('WebSocket 调试')
  await field('WebSocket 地址').fill('ws://127.0.0.1:' + port)
  await open('连接')
  await tools.locator('.summary strong').getByText('已连接').waitFor()
  await field('发送内容').fill('test')
  await open('发送')
  await tools.getByText('echo:test').waitFor()
  const closed = new Promise((resolve) => [...ws.clients][0].once('close', resolve))
  await page.evaluate(() => window.termdesk.security.lock())
  await Promise.race([closed, new Promise((_, reject) => setTimeout(() => reject(Error('锁屏后连接仍未关闭')), 3000).unref())])
  await page.locator('.security-form').waitFor()
  await assert.rejects(page.evaluate(() => window.termdesk.toolbox.probe('port', { port: '80' })))
  assert.deepEqual(errors, [])
  console.log('Toolbox: catalog, local processing, loopback probes, WebSocket and lock passed.')
} catch (error) {
  if (page && !page.isClosed())
    console.error(await page.locator('.tool-heading,.operation-tip').allTextContents())
  throw error
} finally {
  await desktop?.close().catch(() => {})
  tls?.close()
  for (const socket of ws.clients) socket.terminate()
  ws.close()
  server.close()
  await rm(directory, { recursive: true, force: true })
}
