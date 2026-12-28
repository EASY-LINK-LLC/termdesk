import grpc from '@grpc/grpc-js'
import { join } from 'node:path'
import assert from 'node:assert/strict'

export async function verifyGrpc(page, desktop) {
  const server = new grpc.Server()
  const proto =
    'syntax = "proto3";\npackage demo;\n\nmessage Data { string token = 1; }\nservice Auth {\n  rpc Login (Data) returns (Data);\n  rpc Watch (Data) returns (stream Data);\n}'
  const passthrough = (b) => b
  const method = {
    requestStream: false,
    responseStream: false,
    requestSerialize: passthrough,
    requestDeserialize: passthrough,
    responseSerialize: passthrough,
    responseDeserialize: passthrough,
  }
  let auth
  server.addService(
    {
      login: { ...method, path: '/demo.Auth/Login' },
      watch: { ...method, path: '/demo.Auth/Watch', responseStream: true },
    },
    {
      login(call, cb) {
        const trailers = new grpc.Metadata()
        trailers.set('x-status', 'complete')
        cb(null, call.request, trailers)
      },
      watch(call) {
        auth = call.metadata.get('authorization')[0]
        call.write(call.request)
      },
    },
  )
  const port = await new Promise((resolve, reject) =>
    server.bindAsync('127.0.0.1:0', grpc.ServerCredentials.createInsecure(), (err, p) =>
      err ? reject(err) : resolve(p),
    ),
  )
  const click = (name) => page.getByRole('button', { name, exact: true }).click()
  const field = (name) => page.getByLabel(name, { exact: true })
  const choose = async (label, name) => {
    await field(label).click()
    await page.getByRole('option', { name, exact: true }).click()
  }
  const editor = page.locator('.editor')
  try {
    await click('新建请求')
    await page.getByRole('dialog').getByRole('button', { name: '确认' }).click()
    await field('请求地址').fill('http://127.0.0.1/demo?q=test')
    await choose('请求方法', 'gRPC')
    assert.equal(await field('请求地址').inputValue(), '')
    await choose('请求方法', 'GET')
    assert.equal(await field('请求地址').inputValue(), 'http://127.0.0.1/demo?q=test')
    await choose('请求方法', 'gRPC')
    await field('请求地址').fill('grpc://127.0.0.1:' + port)
    await click('读取方法')
    await page
      .getByText(/服务反射失败/)
      .first()
      .waitFor()
    await field('导入服务定义').setInputFiles({
      name: 'demo.proto',
      mimeType: 'text/plain',
      buffer: Buffer.from(proto),
    })
    await click('解析方法')
    await editor.getByText('一元调用').waitFor()
    assert(await editor.locator('.grpc-service').evaluate((el) => el.scrollWidth <= el.clientWidth))
    await click('消息')
    await field('gRPC 消息').fill('{"token":"stream-test"}')
    await click('发送')
    await editor.getByText('gRPC 0 OK').waitFor()
    await editor.locator('pre').filter({ hasText: 'stream-test' }).waitFor()
    await click('尾部元数据')
    await editor.getByText('x-status: complete').waitFor()
    await click('响应体')
    await click('服务')
    await desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1440, 900))
    if (process.env.TERMDESK_TEST_OUT) {
      await page.locator('.operation-tip').first().waitFor({ state: 'hidden', timeout: 8500 })
      await editor.screenshot({ path: join(process.env.TERMDESK_TEST_OUT, 'grpc.png'), scale: 'css' })
    }
    await choose('gRPC 方法', 'demo.Auth/Watch')
    await click('授权')
    await choose('授权方式', 'Bearer Token')
    await field('授权凭据').fill('{{token}}')
    await click('保存')
    await field('请求名称').fill('stream-test-call')
    await page.getByRole('dialog').getByRole('button', { name: '保存' }).click()
    await page.getByRole('dialog').waitFor({ state: 'hidden' })
    await click('新建请求')
    await page.locator('.entries .open').filter({ hasText: 'stream-test-call' }).click()
    assert.equal(await field('gRPC 方法').inputValue(), 'demo.Auth/Watch')
    await click('发送')
    await editor.getByText('已接收 1 条消息').waitFor()
    assert.equal(auth, 'Bearer stream-test')
    await click('取消')
    await editor.getByText('请求已取消').waitFor()
    await editor.locator('pre').filter({ hasText: 'stream-test' }).waitFor()
    await choose('请求方法', 'GET')
    await editor.getByRole('button', { name: '参数', exact: true }).waitFor()
    console.log(
      'Electron gRPC import, call, metadata, variables, save, stream, cancel and protocol switch passed',
    )
  } finally {
    server.forceShutdown()
  }
}
