import { ApiLibrary, normalizeRequest } from './apiLibrary'
import { ApiVariables } from './apiVariables'
import { extractVariables } from '../shared/apiExtraction'
import { apiOrigin, type ApiRequest, type ApiResult, type Pair } from '../shared/apiClient'
import type { DocumentStore } from './workspaceDatabase'

const maxResponse = 2 * 1024 * 1024
function authorizedHeaders(request: ApiRequest): Pair[] {
  const headers = [...request.headers]
  if (request.auth === 'basic') {
    const credentials = Buffer.from(request.username + ':' + request.secret).toString('base64')
    headers.push({ key: 'authorization', value: 'Basic ' + credentials })
  }
  if (request.auth === 'bearer') {
    if (!request.secret) throw Error('请输入 Bearer Token')
    if (/[^\x21-\x7e]/.test(request.secret)) throw Error('Bearer Token 包含无效字符')
    headers.push({ key: 'authorization', value: 'Bearer ' + request.secret })
  }
  return headers
}
function httpHeaders(request: ApiRequest) {
  const headers = new Headers()
  for (const { key, value } of authorizedHeaders(request)) headers.append(key, value)
  if (request.bodyType === 'json') {
    try {
      JSON.parse(request.body)
    } catch {
      throw Error('请求体的 JSON 格式无效')
    }
  }
  if (request.bodyType !== 'none' && !headers.has('content-type')) {
    const types = {
      json: 'application/json',
      text: 'text/plain; charset=utf-8',
      form: 'application/x-www-form-urlencoded',
    }
    headers.set('Content-Type', types[request.bodyType])
  }
  return headers
}

async function readResponse(response: Response, result: ApiResult) {
  result.status = response.status
  result.statusText = response.statusText
  response.headers.forEach((value, key) => result.headers.push({ key, value }))
  if (!response.body) return
  const reader = response.body.getReader()
  const chunks: Buffer[] = []
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      const take = Math.min(maxResponse - result.bytes, value.length)
      chunks.push(Buffer.from(value.subarray(0, take)))
      result.bytes += take
      if (take < value.length) {
        result.truncated = true
        await reader.cancel()
        break
      }
    }
  } finally {
    reader.releaseLock()
  }
  const charset = /charset\s*=\s*["']?([\w-]+)/i.exec(response.headers.get('content-type') ?? '')?.[1]
  const bytes = Buffer.concat(chunks)
  try {
    result.body = new TextDecoder(charset).decode(bytes)
  } catch {
    result.body = bytes.toString('utf8')
  }
}

function networkError(error: unknown) {
  const code = (error as { cause?: { code?: string } })?.cause?.code ?? ''
  if (/CERT|TLS|SSL|SELF_SIGNED/.test(code)) return 'TLS 连接失败，请检查证书和域名'
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return '无法解析主机地址'
  if (code === 'ECONNREFUSED') return '连接被拒绝'
  if (code.includes('TIMEOUT')) return '请求超时'
  return '请求失败，请检查地址、网络和服务状态'
}

// One active request per window. A lock or window teardown invalidates late responses.
export class ApiSession {
  readonly library: ApiLibrary
  readonly variables: ApiVariables
  private active?: AbortController
  constructor(
    store: DocumentStore,
    private emitGrpc: (text: string) => void = () => {},
  ) {
    this.library = new ApiLibrary(store)
    this.variables = new ApiVariables(store)
  }
  cancel() {
    this.active?.abort()
  }
  dispose() {
    this.cancel()
    this.active = undefined
  }
  private expand(template: ApiRequest) {
    const expanded = this.variables.resolve(template)
    return expanded === template ? template : normalizeRequest(expanded)
  }
  async grpcMethods(input: ApiRequest) {
    if (this.active) throw Error('请先取消正在发送的请求')
    if (input?.method !== 'gRPC') throw Error('请选择 gRPC')
    const local = !!input.grpc?.protos?.length
    const template = normalizeRequest({
      ...input,
      grpc: { protos: input.grpc?.protos ?? [], rpc: '' },
      ...(local ? { url: 'grpc://localhost', auth: 'none', headers: [] } : {}),
    })
    const request = this.expand(template)
    const controller = (this.active = new AbortController())
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30000)])
    try {
      const { grpcMethods } = await import('./grpcClient')
      const methods = await grpcMethods(request, authorizedHeaders(request), signal)
      if (signal.aborted || controller !== this.active) throw Error('请求已取消')
      if (!methods.length) throw Error('未发现可用的 gRPC 方法，请检查服务定义')
      return methods
    } catch (error) {
      if (signal.aborted) throw Error(controller.signal.aborted ? '请求已取消' : '读取服务超时')
      throw error
    } finally {
      if (this.active === controller) this.active = undefined
    }
  }
  async send(input: ApiRequest): Promise<ApiResult> {
    if (this.active) throw Error('请先取消正在发送的请求')
    const template = normalizeRequest(input)
    const request = this.expand(template)
    const headers = request.grpc ? undefined : httpHeaders(request)
    const controller = (this.active = new AbortController())
    const timeout = AbortSignal.timeout(30000)
    const signal = AbortSignal.any([controller.signal, timeout])
    const result: ApiResult = {
      status: 0,
      statusText: '',
      duration: 0,
      headers: [],
      body: '',
      bytes: 0,
      truncated: false,
      error: '',
    }
    const started = performance.now()
    try {
      try {
        if (request.grpc) {
          const { runGrpc } = await import('./grpcClient')
          await runGrpc(request, authorizedHeaders(request), signal, result, this.emitGrpc)
          signal.throwIfAborted()
        } else {
          // Independent of the browser cookie jar. Never forward credentials through a redirect.
          const response = await fetch(request.url, {
            method: request.method,
            headers,
            signal,
            redirect: 'manual',
            credentials: 'omit',
            body: request.bodyType === 'none' ? undefined : request.body,
          })
          await readResponse(response, result)
        }
      } catch (error) {
        result.error = controller.signal.aborted
          ? '请求已取消'
          : timeout.aborted
            ? '请求超时（30 秒）'
            : request.grpc && error instanceof Error
              ? error.message
              : networkError(error)
      }
      if (this.active !== controller) throw Error('会话已结束')
      result.duration = Math.round(performance.now() - started)
      result.origin = apiOrigin(request.url, request.method)
      if (!signal.aborted && !result.error) {
        try {
          const pairs = extractVariables(template, result)
          if (pairs.length) {
            this.variables.update(result.origin, pairs)
            result.cached = pairs.map((p) => p.key)
          }
        } catch (error) {
          result.cacheError = error instanceof Error ? error.message : '变量缓存失败'
        }
      }
      return result
    } finally {
      if (this.active === controller) this.active = undefined
    }
  }
}
