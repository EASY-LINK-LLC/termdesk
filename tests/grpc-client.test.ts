import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import grpc from '@grpc/grpc-js'
import protobuf from 'protobufjs'
import descriptor from 'protobufjs/ext/descriptor/index.js'
import { ApiSession } from '../src/main/apiClient'
import { apiOrigin, newRequest, type ApiRequest } from '../src/shared/apiClient'
import { normalizeRequest } from '../src/main/apiLibrary'
import { localSchema } from '../src/main/grpcSchema'
import { fromJson, toBinary, fromBinary, toJson } from '@bufbuild/protobuf'

const proto =
  'syntax="proto3"; package demo; message Msg { string token=1; } service Test { rpc Login(Msg) returns (Msg); rpc Fail(Msg) returns (Msg); rpc Many(Msg) returns (stream Msg); rpc Collect(stream Msg) returns (Msg); rpc Chat(stream Msg) returns (stream Msg); rpc Wait(Msg) returns (Msg); }'
const root = protobuf.parse(proto).root.resolveAll()
const msg = root.lookupType('demo.Msg')
const token = (value: string) => Buffer.from(msg.encode({ token: value }).finish())
const read = (data: Buffer) => String(msg.toObject(msg.decode(data)).token)
const identity = (data: Buffer) => data
const definition = (path: string, requestStream = false, responseStream = false) => ({
  path,
  requestStream,
  responseStream,
  requestSerialize: identity,
  requestDeserialize: identity,
  responseSerialize: identity,
  responseDeserialize: identity,
})
const server = new grpc.Server()
const reflection = protobuf.parse(
  'syntax="proto3";message Request {string symbol=4;string list=7;} message Response {Files files=4;Services services=6;}message Services {repeated Service service=1;}message Service {string name=1;}message Files {repeated bytes file=1;}',
).root
const describeFile = () =>
  descriptor.FileDescriptorProto.encode(
    (root as unknown as { toDescriptor(s: string): { file: object[] } }).toDescriptor('proto3').file[0],
  ).finish()
let address = ''
let received = ''
let echoCount = 0
beforeAll(async () => {
  server.addService(
    {
      login: definition('/demo.Test/Login'),
      fail: definition('/demo.Test/Fail'),
      many: definition('/demo.Test/Many', false, true),
      collect: definition('/demo.Test/Collect', true),
      chat: definition('/demo.Test/Chat', true, true),
      wait: definition('/demo.Test/Wait'),
      reflect: definition('/grpc.reflection.v1alpha.ServerReflection/ServerReflectionInfo', true, true),
    },
    {
      login(call: grpc.ServerUnaryCall<Buffer, Buffer>, cb: grpc.sendUnaryData<Buffer>) {
        echoCount++
        received = String(call.metadata.get('authorization')[0])
        const headers = new grpc.Metadata()
        headers.set('x-tenant', 'one')
        call.sendMetadata(headers)
        const trailers = new grpc.Metadata()
        trailers.set('trace-id', 'trace')
        cb(null, call.request, trailers)
      },
      fail(_: unknown, cb: grpc.sendUnaryData<Buffer>) {
        cb({ code: grpc.status.PERMISSION_DENIED, details: 'denied' })
      },
      many(call: grpc.ServerWritableStream<Buffer, Buffer>) {
        call.write(token('first'))
        call.write(token('last'))
        call.end()
      },
      collect(call: grpc.ServerReadableStream<Buffer, Buffer>, cb: grpc.sendUnaryData<Buffer>) {
        const parts: string[] = []
        call.on('data', (chunk) => parts.push(read(chunk)))
        call.on('end', () => cb(null, token(parts.join(''))))
      },
      chat(call: grpc.ServerDuplexStream<Buffer, Buffer>) {
        call.on('data', (chunk) => call.write(chunk))
        call.on('end', () => call.end())
      },
      wait() {},
      reflect(call: grpc.ServerDuplexStream<Buffer, Buffer>) {
        call.on('data', (bytes) => {
          const type = reflection.lookupType('Request')
          const query = type.toObject(type.decode(bytes))
          const answer = query.symbol
            ? { files: { file: [describeFile()] } }
            : { services: { service: [{ name: 'demo.Test' }] } }
          call.write(Buffer.from(reflection.lookupType('Response').encode(answer).finish()))
        })
        call.on('end', () => call.end())
      },
    },
  )
  const port = await new Promise<number>((resolve, reject) =>
    server.bindAsync('127.0.0.1:0', grpc.ServerCredentials.createInsecure(), (err, p) =>
      err ? reject(err) : resolve(p),
    ),
  )
  address = '127.0.0.1:' + port
})
afterAll(() => server.forceShutdown())
function session(emit?: (text: string) => void) {
  const db = new Map<string, string>()
  return new ApiSession(
    {
      read: (key) => db.get(key),
      write: (key, value) => {
        db.set(key, value)
      },
    },
    emit,
  )
}
function request(method = 'Login', body = '{"token":"fixture"}'): ApiRequest {
  return {
    ...newRequest(),
    method: 'gRPC',
    url: address,
    bodyType: 'json',
    body,
    grpc: { rpc: 'demo.Test/' + method, protos: [proto] },
  }
}
describe('gRPC API debugging', () => {
  it('discovers definitions and calls unary RPCs with variable metadata and trailers', async () => {
    const client = session()
    const input = request()
    expect((await client.grpcMethods(input)).length).toBe(6)
    const result = await client.send(input)
    expect(result).toMatchObject({ grpc: true, status: 0, statusText: 'OK', body: input.body, cached: ['token'] })
    expect(result.headers).toContainEqual({ key: 'x-tenant', value: 'one' })
    expect(result.trailers).toContainEqual({ key: 'trace-id', value: 'trace' })
    const saved = client.library.change({
      kind: 'save',
      item: {
        name: 'demo',
        id: '',
        revision: '',
        group: '',
        request: { ...input, auth: 'bearer', secret: '{{token}}' },
      },
    })
    expect(saved.saved[0].request.grpc).toEqual(input.grpc)
    expect((await client.send(saved.saved[0].request)).error).toBe('')
    expect(received).toBe('Bearer fixture')
    expect(apiOrigin(address, 'gRPC')).toBe('grpc://' + address)
    expect(apiOrigin('grpcs://' + address)).not.toBe(apiOrigin(address, 'gRPC'))
    await expect(client.send({ ...saved.saved[0].request, url: 'grpcs://' + address })).rejects.toThrow('未赋值')
  })
  it('can discover and invoke via reflection with v1alpha fallback', async () => {
    const client = session(),
      input = request()
    input.grpc!.protos = []
    expect((await client.grpcMethods(input)).map((m) => m.path)).toContain('demo.Test/Chat')
    expect((await client.send(input)).body).toBe(input.body)
  })
  it('handles server, client and bidirectional streaming', async () => {
    const received: string[] = []
    const client = session((text) => received.push(text))
    const values = [{ token: 'a' }, { token: 'b' }]
    const result = await client.send(request('Many'))
    expect(result.error).toBe('')
    expect(JSON.parse(result.body)).toEqual([{ token: 'first' }, { token: 'last' }])
    expect(received).toHaveLength(2)
    expect((await client.send(request('Collect', JSON.stringify(values)))).body).toBe('{"token":"ab"}')
    expect(JSON.parse((await client.send(request('Chat', JSON.stringify(values)))).body)).toEqual(values)
  })
  it('surfaces RPC status, rejects invalid requests and cancels pending calls', async () => {
    const client = session()
    expect(await client.send(request('Fail'))).toMatchObject({
      grpc: true,
      status: 7,
      statusText: 'PERMISSION_DENIED',
      error: 'denied',
    })
    expect(() => normalizeRequest({ ...request(), url: 'unix:///tmp/socket' })).toThrow()
    const before = echoCount
    expect((await client.send(request('Login', '{"bad":5}'))).error).toContain('不匹配')
    expect(echoCount).toBe(before)
    const pending = client.send(request('Wait'))
    setTimeout(() => client.cancel(), 50)
    expect((await pending).error).toBe('请求已取消')
  })
  it('links local imports, maps, nested types and 64-bit identifiers', () => {
    const registry = localSchema([
      'syntax="proto3";package a;import "child.proto"; import "google/protobuf/timestamp.proto"; message Main {b.Child child=1; map<string,string> props=2; google.protobuf.Timestamp time=3;}',
      'syntax="proto3";package b;message Child{int64 item_id=1;}',
    ])
    const type = registry.getMessage('a.Main')!
    const value = { child: { itemId: '9007199254740993' }, props: { key: 'v' }, time: '2020-01-01T00:00:00Z' }
    expect(toJson(type, fromBinary(type, toBinary(type, fromJson(type, value))))).toEqual(value)
  })
})
