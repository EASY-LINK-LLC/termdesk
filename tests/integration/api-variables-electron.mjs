import {verifyGrpc} from './grpc-editor.mjs'
import { createRequire } from 'node:module'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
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
const directory = await mkdtemp(join(tmpdir(), 'termdesk-api-vars-'))
const requests = []
const server = createServer((req, res) => {
  requests.push({ url: req.url, auth: req.headers.authorization, tenant: req.headers['x-tenant'] })
  res.setHeader('Content-Type', 'application/json')
  if (req.url === '/login') return res.end(JSON.stringify({ data: { token: 'demo-only', tenant: 'test' } }))
  res.end('{"ok":true}')
})
let desktop, page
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
  await click('API 调试')
  const root = 'http://127.0.0.1:' + port
  const editor = page.locator('.editor')
  const hover = async (input, expected) => {
    await input.hover()
    await page.locator('.action-tip').filter({ hasText: expected }).first().waitFor()
    assert(!(await page.locator('.action-tip').first().innerText()).includes('demo-only'))
    await page.mouse.move(0, 0)
  }
  await field('请求地址').fill(root + '/login')
  await click('发送')
  await editor.locator('pre').filter({ hasText: 'demo-only' }).waitFor()
  await click('变量 1')
  await click('添加规则')
  await field('提取路径 1').fill('data.tenant')
  await field('变量名 1').fill('tenant')
  await click('从当前响应提取')
  await field('删除变量 tenant').waitFor()
  if (process.env.TERMDESK_TEST_OUT)
    await editor.screenshot({ path: join(process.env.TERMDESK_TEST_OUT, 'api-vars.png'), scale: 'css' })
  await click('移除规则 1')
  await field('请求地址').fill(root + '/me')
  await click('授权')
  await field('授权方式').click()
  await page.getByRole('option', { name: 'Bearer Token', exact: true }).click()
  await field('授权凭据').fill('{{token}}')
  await hover(field('授权凭据'), '{{token}} 已赋值')
  await click('请求头')
  await field('请求头名 1').fill('X-Tenant')
  await field('请求头值 1').fill('org-{{tenant}}')
  await hover(field('请求头值 1'), '{{tenant}} 已赋值')
  await click('发送')
  await editor.locator('pre').filter({ hasText: 'true' }).waitFor()
  assert.deepEqual(requests.at(-1), { url: '/me', auth: 'Bearer demo-only', tenant: 'org-test' })
  await click('变量 2')
  await click('删除变量 token')
  await field('删除变量 token').waitFor({ state: 'detached' })
  await click('授权')
  await hover(field('授权凭据'), '{{token}} 未赋值')
  await click('发送')
  await page
    .getByText(/未赋值，请先登录/)
    .first()
    .waitFor()
  assert.equal(requests.length, 2)
  await click('变量 1')
  await field('本地变量名').fill('token')
  await field('本地变量值').fill('replacement')
  await click('保存变量')
  await field('删除变量 token').waitFor()
  await click('发送')
  await editor.locator('pre').filter({ hasText: 'true' }).waitFor()
  assert.equal(requests.at(-1).auth, 'Bearer replacement')
  await desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(990, 650))
  await page.waitForFunction(() => document.querySelector('.variables')?.clientWidth > 0)
  assert(await editor.locator('.variables').evaluate((el) => el.scrollWidth <= el.clientWidth))
  await verifyGrpc(page,desktop)
  assert.deepEqual(errors, [])
  console.log('Electron API variables passed')
} catch (error) {
  if (page && !page.isClosed())
    console.error(await page.locator('.operation-tip,.api-tabs,.variables,.action-tip,.grpc-service,.stats').allTextContents())
  throw error
} finally {
  await desktop?.close().catch(() => {})
  server.closeAllConnections()
  server.close()
  await rm(directory, { recursive: true, force: true })
}
