export const methods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']
export type GrpcConfig = { rpc: string; protos: string[] }
export type GrpcMethod = {
  path: string
  kind: 'unary' | 'server_streaming' | 'client_streaming' | 'bidi_streaming'
  input: string
  output: string
}
// gRPC has its own credential scope even when HTTP shares the same port.
export function grpcTarget(address: string) {
  const raw = address.trim()
  if (!raw || /[\s\\?#@]/.test(raw)) throw Error('请填写 gRPC 主机和端口')
  const secure = /^grpcs:\/\//i.test(raw)
  const host = raw.replace(/^grpcs?:\/\//i, '').replace(/\/$/, '')
  if (!host || host.includes('/') || host.endsWith(':'))
    throw Error('请使用 grpc://主机:端口 或 grpcs://主机:端口')
  let target: URL
  try {
    target = new URL((secure ? 'https://' : 'http://') + host)
  } catch {
    throw Error('gRPC 地址或端口无效')
  }
  const port = target.port || (secure ? '443' : '80')
  if (port === '0') throw Error('gRPC 端口无效')
  const authority = target.hostname + ':' + port
  return { authority, secure, origin: (secure ? 'grpcs://' : 'grpc://') + authority }
}
export type Pair = { key: string; value: string }
export type ApiExtraction = { name: string; source: 'json' | 'header'; path: string }
export type ApiVariableInfo = { origin: string; name: string; updatedAt: number }
export const variablePattern = /\{\{\s*([a-zA-Z_][\w.-]{0,63})\s*\}\}/g
export function variableNames(value: string) {
  return Array.from(new Set(Array.from(value.matchAll(variablePattern), (m) => m[1])))
}
export function apiOrigin(url: string, method?: string) {
  try {
    if (method === 'gRPC' || /^grpcs?:\/\//i.test(url)) return grpcTarget(url).origin
    const target = new URL(url)
    if (/^https?:$/.test(target.protocol) && !target.username && !target.password) return target.origin
  } catch {
    /* Incomplete address in the editor. */
  }
  return ''
}
export interface ApiRequest {
  method: string
  grpc?: GrpcConfig
  url: string
  headers: Pair[]
  bodyType: 'json' | 'text' | 'form' | 'none'
  body: string
  auth: 'none' | 'bearer' | 'basic'
  username: string
  secret: string
  autoToken?: boolean
  extract?: ApiExtraction[]
}
export function newRequest(): ApiRequest {
  return {
    method: 'GET',
    url: '',
    headers: [],
    bodyType: 'none',
    body: '',
    auth: 'none',
    username: '',
    secret: '',
  }
}
export interface SavedRequest {
  id: string
  revision: string
  name: string
  group: string
  request: ApiRequest
}
export interface RequestLibrary {
  version: 1
  groups: string[]
  saved: SavedRequest[]
}
export type LibraryChange =
  | { kind: 'save'; item: SavedRequest }
  | { kind: 'delete'; id: string; revision: string }
  | { kind: 'group'; previous: string; name: string }
  | { kind: 'removeGroup'; name: string }
export interface ApiResult {
  grpc?: boolean
  trailers?: Pair[]
  status: number
  statusText: string
  duration: number
  headers: Pair[]
  body: string
  bytes: number
  truncated: boolean
  error: string
  origin?: string
  cached?: string[]
  cacheError?: string
}
export function successful(response: ApiResult) {
  return (
    !response.error && (response.grpc ? response.status === 0 : response.status >= 200 && response.status < 300)
  )
}
export interface ApiClient {
  grpcMethods(request: ApiRequest): Promise<GrpcMethod[]>
  onGrpcMessage(callback: (message: string) => void): () => void
  list(): Promise<RequestLibrary>
  change(change: LibraryChange): Promise<RequestLibrary>
  send(request: ApiRequest): Promise<ApiResult>
  cancel(): Promise<void>
  variables(): Promise<ApiVariableInfo[]>
  updateVariables(origin: string, values: Pair[]): Promise<ApiVariableInfo[]>
}
