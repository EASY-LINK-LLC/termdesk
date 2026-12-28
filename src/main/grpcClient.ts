import grpc from '@grpc/grpc-js'
import protobuf from 'protobufjs'
import { fromBinary, fromJson, toBinary, toJsonString, type JsonValue } from '@bufbuild/protobuf'
import { grpcTarget, type ApiRequest, type ApiResult, type GrpcMethod, type Pair } from '../shared/apiClient'
import { describeMethods, findMethod, localSchema, reflectedSchema } from './grpcSchema'

const limit = 2 * 1024 * 1024
function metadata(headers: Pair[]) {
  const meta = new grpc.Metadata()
  for (const { key, value } of headers) {
    const binary = key.toLowerCase().endsWith('-bin')
    if (binary && !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}(?:==)?|[A-Za-z0-9+/]{3}=?)?$/.test(value))
      throw Error('以 -bin 结尾的元数据值需要 Base64 编码')
    try {
      meta.add(key, binary ? Buffer.from(value, 'base64') : value)
    } catch {
      throw Error('请检查 gRPC 元数据名称和内容，普通值仅支持可打印 ASCII 字符')
    }
  }
  return meta
}
function pairs(meta: grpc.Metadata): Pair[] {
  return Object.keys(meta.getMap()).flatMap((key) =>
    meta.get(key).map((value) => ({
      key,
      value: Buffer.isBuffer(value) ? value.toString('base64') : value,
    })),
  )
}
const identity = (value: Buffer) => value

// All four RPC shapes share one HTTP/2 stream. For client streams the JSON array
// is written in order, followed by a half-close. Response messages arrive individually.
class Transport {
  private client: grpc.Client
  private meta: grpc.Metadata
  constructor(
    address: string,
    headers: Pair[],
    private signal: AbortSignal,
  ) {
    const target = grpcTarget(address)
    this.meta = metadata(headers)
    this.client = new grpc.Client(
      'dns:///' + target.authority,
      target.secure ? grpc.credentials.createSsl() : grpc.credentials.createInsecure(),
      {
        'grpc.enable_http_proxy': 0,
        'grpc.enable_retries': 0,
        'grpc.service_config_disable_resolution': 1,
        'grpc.use_local_subchannel_pool': 1,
        'grpc.max_receive_message_length': limit,
        'grpc.max_send_message_length': limit,
      },
    )
  }
  close() {
    this.client.close()
  }
  call(
    path: string,
    messages: Buffer[],
    onMessage: (message: Buffer) => void,
    onHeaders?: (meta: Pair[]) => void,
  ) {
    this.signal.throwIfAborted()
    return new Promise<grpc.StatusObject>((resolve, reject) => {
      const call = this.client.makeBidiStreamRequest('/' + path, identity, identity, this.meta.clone())
      const cancel = () => call.cancel()
      this.signal.addEventListener('abort', cancel, { once: true })
      let failed = false
      call.on('metadata', (meta) => onHeaders?.(pairs(meta)))
      call.on('data', (message: Buffer) => {
        if (failed || this.signal.aborted) return
        try {
          onMessage(message)
        } catch (error) {
          failed = true
          reject(error)
          cancel()
        }
      })
      // grpc-js also emits a status event with the numeric code and trailing metadata.
      call.on('error', () => {})
      call.once('status', (status) => {
        this.signal.removeEventListener('abort', cancel)
        resolve(status)
      })
      for (const message of messages) call.write(message)
      call.end()
    })
  }
}

// Wire fields shared by the v1 and v1alpha reflection services.
const reflection = protobuf.parse(String.raw`syntax="proto3";
  message Request { string fileContainingSymbol=4; string listServices=7; }
  message Reply { Files fileDescriptorResponse=4; Services listServicesResponse=6; Failure errorResponse=7; }
  message Files { repeated bytes fileDescriptorProto=1; }
  message Services { repeated Service service=1; }
  message Service { string name=1; }
  message Failure { int32 errorCode=1; }
`).root
const reflectRequest = reflection.lookupType('Request')
const reflectReply = reflection.lookupType('Reply')
type Reply = {
  fileDescriptorResponse?: { fileDescriptorProto: Uint8Array[] }
  listServicesResponse?: { service: { name: string }[] }
  errorResponse?: { errorCode: number }
}
class Reflection {
  private version = 'v1'
  private remaining = 4 * 1024 * 1024
  constructor(private transport: Transport) {}
  private async query(input: { fileContainingSymbol: string } | { listServices: string }): Promise<Reply> {
    let reply: Reply | undefined
    const status = await this.transport.call(
      'grpc.reflection.' + this.version + '.ServerReflection/ServerReflectionInfo',
      [Buffer.from(reflectRequest.encode(input).finish())],
      (bytes) => {
        this.remaining -= bytes.length
        if (this.remaining < 0 || reply) throw Error('服务定义过大或格式错误，请导入 .proto 文件')
        try {
          reply = reflectReply.decode(bytes) as Reply
        } catch {
          throw Error('无法解析服务反射响应')
        }
      },
    )
    const code = status.code || reply?.errorResponse?.errorCode
    if (code === grpc.status.UNIMPLEMENTED && this.version === 'v1') {
      this.version = 'v1alpha'
      return this.query(input)
    }
    if (code || !reply)
      throw Error(
        '服务反射失败（' +
          (grpc.status[code ?? 2] ?? 'UNKNOWN') +
          '），请检查地址、TLS 和授权，或导入 .proto 文件',
      )
    return reply
  }
  async schema(service: string) {
    const reply = await this.query({ fileContainingSymbol: service })
    const files = reply.fileDescriptorResponse?.fileDescriptorProto
    if (!files?.length) throw Error('服务未返回方法定义，请导入 .proto 文件')
    return reflectedSchema(files)
  }
  async list() {
    const reply = await this.query({ listServices: '' })
    const names =
      reply.listServicesResponse?.service.map((s) => s.name).filter((n) => !n.startsWith('grpc.reflection.')) ??
      []
    if (names.length > 128) throw Error('服务过多，请输入完整方法名调用或导入 .proto 文件')
    const methods = new Map<string, GrpcMethod>()
    const loaded = new Set<string>()
    for (const name of names) {
      if (loaded.has(name)) continue
      const registry = await this.schema(name)
      for (const method of describeMethods(registry)) {
        const service = method.path.split('/')[0]
        if (names.includes(service)) {
          loaded.add(service)
          methods.set(method.path, method)
        }
      }
    }
    return [...methods.values()]
  }
}

export async function grpcMethods(request: ApiRequest, headers: Pair[], signal: AbortSignal) {
  const protos = request.grpc!.protos
  if (protos.length) return describeMethods(localSchema(protos))
  const transport = new Transport(request.url, headers, signal)
  try {
    return await new Reflection(transport).list()
  } finally {
    transport.close()
  }
}

export async function runGrpc(
  request: ApiRequest,
  headers: Pair[],
  signal: AbortSignal,
  result: ApiResult,
  emit: (text: string) => void,
) {
  const { rpc, protos } = request.grpc!
  if (!rpc) throw Error('请先选择或填写 gRPC 方法')
  let input: JsonValue
  try {
    input = JSON.parse(request.body.trim() || '{}', (_key, value, context?: { source?: string }) => {
      if (typeof value === 'number' && Number.isInteger(value) && !Number.isSafeInteger(value)) {
        if (!context?.source) throw Error()
        return context.source
      }
      return value
    })
  } catch {
    throw Error('请检查 gRPC 消息的 JSON 格式，64 位整数建议用字符串表示')
  }
  const transport = new Transport(request.url, headers, signal)
  try {
    const registry = protos.length
      ? localSchema(protos)
      : await new Reflection(transport).schema(rpc.split('/')[0])
    const method = findMethod(registry, rpc)
    const clientStream = method.methodKind === 'client_streaming' || method.methodKind === 'bidi_streaming'
    const serverStream = method.methodKind === 'server_streaming' || method.methodKind === 'bidi_streaming'
    const values = clientStream ? input : [input]
    if (!Array.isArray(values) || values.length > 1000)
      throw Error('客户端流和双向流请填写 JSON 数组，最多 1000 条消息')
    const packets = values.map((value, index) => {
      try {
        const message = fromJson(method.input, value, { registry })
        return Buffer.from(toBinary(method.input, message))
      } catch {
        throw Error('第 ' + (index + 1) + ' 条消息与 ' + method.input.typeName + ' 不匹配，请检查字段名和类型')
      }
    })
    const messages: string[] = []
    let size = 0
    const status = await transport.call(
      rpc,
      packets,
      (bytes) => {
        if (messages.length >= 1000 || result.bytes + bytes.length > limit)
          throw Error('gRPC 响应超过 1000 条或 2 MiB，已停止接收')
        result.bytes += bytes.length
        let text: string
        try {
          text = toJsonString(method.output, fromBinary(method.output, bytes), { registry })
        } catch {
          throw Error('无法解析 gRPC 响应，请检查消息定义')
        }
        size += Buffer.byteLength(text)
        if (size > limit) throw Error('解码后的 gRPC 响应超过 2 MiB，已停止接收')
        messages.push(text)
        if (serverStream) emit(text)
      },
      (meta) => {
        result.headers = meta
      },
    )
    result.grpc = true
    result.status = status.code
    result.statusText = grpc.status[status.code] ?? 'UNKNOWN'
    result.trailers = pairs(status.metadata)
    if (status.code !== grpc.status.OK) result.error = status.details.slice(0, 1024) || result.statusText
    else if (!serverStream && messages.length !== 1) result.error = 'gRPC 响应消息数量与方法定义不符'
    result.body = serverStream ? '[' + messages.join(',') + ']' : (messages[0] ?? '')
  } finally {
    transport.close()
  }
}
