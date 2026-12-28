import { createServer } from 'node:http'
import { once } from 'node:events'
import { describe, expect, it } from 'vitest'
import { ApiSession } from '../src/main/apiClient'
import { ApiLibrary, apiDocument, normalizeRequest } from '../src/main/apiLibrary'
import { extractVariables } from '../src/shared/apiExtraction'
import { newRequest } from '../src/shared/apiClient'
import { importCurl, prettyJson, queryRows, withQuery } from '../src/renderer/src/apiRequest'
import type { DocumentStore } from '../src/main/workspaceDatabase'

function documents(): DocumentStore {
  const content = new Map<string, string>()
  return {
    read: (name) => content.get(name),
    write(name, data) {
      content.set(name, data)
    },
  }
}
const request = { ...newRequest(), url: 'https://localhost/demo' }

describe('API request library', () => {
  it('keeps saved requests on group removal, detects stale edits and restores saved fields', () => {
    const store = documents()
    const library = new ApiLibrary(store)
    library.change({ kind: 'group', previous: '', name: 'Demo' })
    const item = library.change({
      kind: 'save',
      item: { id: '', revision: '', name: '示例', group: 'Demo', request },
    }).saved[0]
    library.change({ kind: 'group', previous: 'Demo', name: 'Test' })
    expect(new ApiLibrary(store).list().saved[0].group).toBe('Test')
    expect(() => library.change({ kind: 'save', item })).toThrow()
    expect(library.change({ kind: 'removeGroup', name: 'Test' }).saved[0]).toMatchObject({ group: '', request })
  })
  it('rejects invalid destinations and conflicting authorization', () => {
    for (const url of ['file:///tmp/example', 'https://user:password@localhost/']) {
      expect(() => normalizeRequest({ ...request, url })).toThrow()
    }
    expect(() =>
      normalizeRequest({ ...request, auth: 'bearer', headers: [{ key: 'Authorization', value: 'test' }] }),
    ).toThrow()
  })
  it('preserves repeated query values and literal JSON when editing', () => {
    const url = 'https://localhost?a=1&a=2#test'
    expect(withQuery(url, queryRows(url))).toBe(url)
    const data = importCurl(
      "curl 'https://localhost/' -H 'Content-Type: application/json' --data-raw '{\"id\":9007199254740993}'",
    )
    expect(data.method).toBe('POST')
    expect(prettyJson(data.body)).toContain('9007199254740993')
    expect(() => importCurl('curl https://localhost/ --data @file')).toThrow()
  })
  it('persists only explicitly saved interfaces and leaves them unchanged on send', async () => {
    const server = createServer((req, res) => {
      if (req.url === '/redirect') {
        res.writeHead(302, { Location: '/demo' }).end()
        return
      }
      let body = ''
      req.on('data', (bytes) => {
        body += bytes
      })
      req.on('end', () =>
        res.end(JSON.stringify({ body, auth: req.headers.authorization, message: 'response-only' })),
      )
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    try {
      const address = server.address()
      if (!address || typeof address === 'string') throw Error('No port')
      const root = 'http://127.0.0.1:' + address.port
      const store = documents()
      const client = new ApiSession(store)
      const input = {
        ...request,
        url: root + '/demo',
        method: 'POST',
        auth: 'bearer',
        secret: 'example',
        bodyType: 'json',
        body: '{}',
      } as const
      const result = await client.send(input)
      expect(JSON.parse(result.body)).toMatchObject({ body: '{}', auth: 'Bearer example' })
      expect(store.read(apiDocument)).toBeUndefined()
      client.library.change({
        kind: 'save',
        item: { id: '', revision: '', name: 'Demo', group: '', request: input },
      })
      const saved = store.read(apiDocument)
      expect(saved).not.toContain('response-only')
      const data = new ApiLibrary(store).list()
      expect((await client.send(data.saved[0].request)).body).toBe(result.body)
      expect((await client.send({ ...request, url: root + '/redirect' })).status).toBe(302)
      expect(store.read(apiDocument)).toBe(saved)
    } finally {
      server.closeAllConnections()
      server.close()
    }
  })
})

describe('API variables', () => {
  it('extracts, rotates and resolves variables without rewriting saved templates or leaking them across origins', async () => {
    let hits = 0
    const server = createServer((req, res) => {
      hits++
      if (req.url === '/auth/login') {
        res.setHeader('X-Region', 'east')
        return res.end(JSON.stringify({ data: { accessToken: 'first', items: [{ id: 42 }] } }))
      }
      if (req.url === '/refresh') return res.end('{"access_token":"second"}')
      if (req.url === '/login') return res.writeHead(403).end('{"token":"bad"}')
      res.end(JSON.stringify({ auth: req.headers.authorization, meta: req.headers['x-meta'] }))
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    try {
      const address = server.address()
      if (!address || typeof address === 'string') throw Error('No port')
      const root = 'http://127.0.0.1:' + address.port
      const store = documents()
      const client = new ApiSession(store)
      const input = {
        ...request,
        url: root + '/me',
        auth: 'bearer' as const,
        secret: '{{ token }}',
        headers: [{ key: 'X-Meta', value: '{{region}}-{{id}}' }],
      }
      await expect(client.send(input)).rejects.toThrow('未赋值')
      expect(hits).toBe(0)
      const login = normalizeRequest({
        ...request,
        url: root + '/auth/login',
        extract: [
          { name: 'region', source: 'header', path: 'x-region' },
          { name: 'id', source: 'json', path: '$.data.items[0].id' },
        ],
      })
      const item = client.library.change({
        kind: 'save',
        item: { id: '', revision: '', name: 'Login', group: '', request: login },
      }).saved[0]
      expect((await client.send(item.request)).cached).toEqual(['region', 'id', 'token'])
      expect(client.variables.list()).toHaveLength(3)
      expect(JSON.stringify(client.variables.list())).not.toContain('first')
      const restored = new ApiSession(store)
      const me = restored.library
        .change({ kind: 'save', item: { id: '', revision: '', name: 'Me', group: '', request: input } })
        .saved.find((s) => s.name === 'Me')!
      expect(JSON.parse((await restored.send(me.request)).body)).toEqual({
        auth: 'Bearer first',
        meta: 'east-42',
      })
      expect(me.request.secret).toBe('{{ token }}')
      expect(store.read(apiDocument)).not.toContain('first')
      await restored.send({ ...request, url: root + '/refresh', autoToken: false })
      await restored.send({ ...request, url: root + '/login' })
      expect(restored.variables.resolve(input).secret).toBe('first')
      await restored.send({ ...request, url: root + '/refresh' })
      const headerOnly = {
        ...request,
        url: root + '/me',
        headers: [{ key: 'Authorization', value: 'Bearer {{token}}' }],
      }
      expect(JSON.parse((await restored.send(headerOnly)).body).auth).toBe('Bearer second')
      const missing = await restored.send({
        ...login,
        extract: [{ name: 'missing', source: 'json', path: 'absent' }],
      })
      expect(missing.status).toBe(200)
      expect(missing.cacheError).toContain('未提取')
      expect(restored.variables.resolve(input).secret).toBe('second')
      for (const url of [
        root.replace('http:', 'https:'),
        root.replace('127.0.0.1', 'localhost'),
        'http://127.0.0.1',
      ]) {
        await expect(restored.send({ ...input, url })).rejects.toThrow('未赋值')
      }
      expect(() => restored.variables.update(root, [{ key: 'token', value: 'bad\nheader' }])).toThrow()
      restored.variables.update(root, [{ key: 'token', value: '' }])
      await expect(restored.send(headerOnly)).rejects.toThrow('未赋值')
    } finally {
      server.closeAllConnections()
      server.close()
    }
  })
})

describe('API variables during login', () => {
  const login = { ...request, url: 'https://example.test/sign-in' }
  const response = {
    status: 200,
    statusText: 'OK',
    body: '',
    error: '',
    bytes: 0,
    duration: 0,
    truncated: false,
    headers: [{ key: 'authorization', value: 'Bearer sample' }],
  }
  it('handles response headers and custom token paths while respecting opt-out and unsuccessful responses', () => {
    expect(extractVariables(login, response)).toEqual([{ key: 'token', value: 'sample' }])
    expect(extractVariables({ ...login, autoToken: false }, response)).toEqual([])
    expect(extractVariables(request, response)).toEqual([])
    expect(extractVariables(request, response, true)).toEqual([{ key: 'token', value: 'sample' }])
    expect(extractVariables(login, { ...response, body: '{"success":false,"token":"error"}' })).toEqual([])
    expect(
      extractVariables(login, { ...response, headers: [], truncated: true, body: '{"token":"partial"}' }),
    ).toEqual([])
    expect(
      extractVariables(
        { ...login, extract: [{ name: 'token', source: 'json', path: 'result.session' }] },
        { ...response, body: '{"result":{"session":"custom"}}' },
      ),
    ).toEqual([{ key: 'token', value: 'custom' }])
    expect(() =>
      normalizeRequest({ ...login, extract: [{ name: 'bad name', source: 'json', path: 'id' }] }),
    ).toThrow()
    expect(() =>
      normalizeRequest({ ...login, extract: [{ name: 'valid', source: 'json', path: 'data..id' }] }),
    ).toThrow()
  })
  it('discards an in-flight login response on session disposal', async () => {
    const client = new ApiSession(documents())
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'X-Auth-Token': 'discarded' })
      res.write('{"token":"discarded"}')
      client.dispose()
      res.end()
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    try {
      const address = server.address()
      if (!address || typeof address === 'string') throw Error('No port')
      await expect(client.send({ ...login, url: 'http://127.0.0.1:' + address.port + '/login' })).rejects.toThrow(
        '会话已结束',
      )
      expect(client.variables.list()).toEqual([])
    } finally {
      server.closeAllConnections()
      server.close()
    }
  })
})
