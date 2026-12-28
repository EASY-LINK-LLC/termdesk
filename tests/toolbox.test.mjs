import { describe, expect, it, vi } from 'vitest'
import { Resolver } from 'node:dns/promises'
import { createSocket } from 'node:dgram'
import { createServer } from 'node:http'
import { ToolSession } from '../src/main/toolbox'
import { transform } from '../src/renderer/src/tools/transform'
import { formatDocument } from '../src/renderer/src/tools/format'
import { forms } from '../src/renderer/src/tools/forms'
import { references } from '../src/renderer/src/tools/reference'

describe('local toolbox', () => {
  it('exposes only offline or direct target tools', () => {
    expect(Object.keys(forms).length + Object.keys(references).length + 1).toBe(48)
  })
  it('converts special permission bits and checks invalid modes', async () => {
    for (const input of ['7777', '4755', '2600', '000']) {
      const text = await transform('chmod', { input })
      expect(await transform('chmod', { input: text })).toBe(input)
    }
    await expect(transform('chmod', { input: '888' })).rejects.toThrow()
  })
  it('computes IPv4 edge prefixes', async () => {
    for (const [input, hosts] of [
      ['0.0.0.0/0', 4294967294],
      ['10.0.0.4/31', 2],
      ['127.0.0.1/32', 1],
    ]) {
      expect(await transform('subnet', { input })).toContain('可用地址  ' + hosts)
    }
    await expect(transform('subnet', { input: '1.1.1.256/24' })).rejects.toThrow()
  })
  it('preserves exact integers, UTF-8 and entities', async () => {
    for (const id of ['base64', 'url', 'unicode', 'entities']) {
      const text = '🌊 中文 &<>"> +\n'
      const encoded = await transform(id, { input: text, mode: '编码' })
      expect(await transform(id, { input: encoded, mode: '解码' })).toBe(text)
    }
    const input = '{"a":9007199254740993, "s":"a b"}'
    expect(await formatDocument('json', { input, mode: '压缩' })).toBe(input.replace(', ', ','))
    expect(await transform('radix', { input: 'ffffffffffffffff', base: '16' })).toContain('18446744073709551615')
  })
  it('uses fresh randomness and authenticated round trips', async () => {
    const f = { input: '本地文本', mode: '加密', secret: 'temporary' }
    const encrypted = await transform('aes', f)
    expect(await transform('aes', f)).not.toBe(encrypted)
    expect(await transform('aes', { ...f, input: encrypted, mode: '解密' })).toBe(f.input)
    await expect(transform('aes', { input: encrypted, secret: 'other', mode: '解密' })).rejects.toThrow()
    expect(await transform('password', { length: '100', chars: 'ab' })).toMatch(/^[ab]{100}$/)
  })
  it('does not render remote content or executable HTML from Markdown', async () => {
    const result = await formatDocument('markdown', {
      input: '# Title\n\n<script>bad()</script>\n\n![x](https://example.test/a.png) [go](https://example.test)',
    })
    expect(result).toContain('<h1>Title</h1>')
    expect(result).not.toMatch(/<script|<img|href=|src=/)
  })
  it('rejects invalid input and unsupported destinations', async () => {
    const session = new ToolSession(() => {})
    for (const target of ['-c', 'a b', 'a;echo', '127.0.0.1:22', '--help']) {
      await expect(session.probe('ping', { target })).rejects.toThrow()
    }
    await expect(session.probe('tcp', { target: 'localhost', port: '99999' })).rejects.toThrow()
    await expect(session.probe('http', { target: 'file:///tmp/a' })).rejects.toThrow()
    expect(() => session.connect('http://localhost')).toThrow()
    expect(() => session.connect('ws://user:secret@localhost')).toThrow()
    expect(() => session.send('x')).toThrow()
    await expect(transform('regex', { pattern: '[', input: 'abc', flags: 'g' })).rejects.toThrow()
    await expect(formatDocument('xml', { input: '<a></b>' })).rejects.toThrow()
  })
  it('passes SRV records to the configured resolver without external API calls', async () => {
    const resolve = vi
      .spyOn(Resolver.prototype, 'resolve')
      .mockResolvedValue([{ name: 'test.local', port: 1234 }])
    try {
      const result = await new ToolSession(() => {}).probe('dns', {
        target: '_test._tcp.example.test',
        record: 'SRV',
      })
      expect(resolve).toHaveBeenCalledWith('_test._tcp.example.test', 'SRV')
      expect(result).toContain('test.local')
    } finally {
      resolve.mockRestore()
    }
  })
  it('queries a loopback DNS server for a single A record', async () => {
    const server = createSocket('udp4')
    await new Promise((resolve, reject) => server.once('error', reject).bind(0, '127.0.0.1', resolve))
    const original = Resolver.prototype.resolve
    const resolve = vi.spyOn(Resolver.prototype, 'resolve').mockImplementation(function (name, type) {
      this.setServers(['127.0.0.1:' + server.address().port])
      return original.call(this, name, type)
    })
    // One question, one A answer, no upstream resolver.
    server.on('message', (packet, from) => {
      const header = packet.subarray(0, 12)
      header.writeUInt16BE(0x8180, 2)
      header.writeUInt16BE(1, 6)
      header.writeUInt32BE(0, 8)
      const question = packet.subarray(12, packet.indexOf(0, 12) + 5)
      const answer = Buffer.from('c00c000100010000003c00047f000001', 'hex')
      server.send(Buffer.concat([header, question, answer]), from.port, from.address)
    })
    try {
      expect(await new ToolSession(() => {}).probe('dns', { target: 'host.test', record: 'A' })).toContain(
        '127.0.0.1',
      )
    } finally {
      resolve.mockRestore()
      server.close()
    }
  })
  it('cancels a pending HTTP check and releases the session for the next probe', async () => {
    const server = createServer()
    await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
    const session = new ToolSession(() => {})
    const port = String(server.address().port)
    try {
      const started = new Promise((resolve) => server.once('request', resolve))
      const pending = session.probe('http', { target: 'http://127.0.0.1:' + port })
      await started
      session.cancel()
      await expect(pending).rejects.toThrow('检测已取消')
      expect(await session.probe('tcp', { target: '127.0.0.1', port })).toContain('连接成功')
    } finally {
      session.dispose()
      server.closeAllConnections()
      server.close()
    }
  })
})
