import { randomUUID } from 'node:crypto'
import { validateHeaderName, validateHeaderValue } from 'node:http'
import { normalizeRules } from '../shared/apiExtraction'
import {
  grpcTarget,
  methods,
  variablePattern,
  type ApiRequest,
  type LibraryChange,
  type RequestLibrary,
} from '../shared/apiClient'
import type { DocumentStore } from './workspaceDatabase'

export const apiDocument = 'api-requests-v1.json'
const size = (data: unknown) => Buffer.byteLength(JSON.stringify(data))
const maxRequests = 500
const maxGroups = 100

function label(value: string) {
  if (typeof value !== 'string' || !value.trim() || value.length > 100 || /[\0-\x1f\x7f]/.test(value))
    throw Error('名称应为 1 至 100 个字符')
  return value.trim()
}

export function normalizeRequest(input: ApiRequest): ApiRequest {
  const grpc = input?.method === 'gRPC'
  if (!grpc && !methods.includes(input?.method)) throw Error('不支持的请求方法')
  if (typeof input.url !== 'string' || input.url.length > 16384 || /[\r\n\0]/.test(input.url))
    throw Error('请求地址无效')
  const url = input.url.trim()
  if (grpc) grpcTarget(url)
  else {
    if (!/^https?:\/\/[^/\s]/i.test(url)) throw Error('请输入完整的 HTTP 或 HTTPS 地址')
    let target: URL
    try {
      target = new URL(url)
    } catch {
      throw Error('请求地址无效')
    }
    if (target.username || target.password) throw Error('请在授权栏填写账号和密码')
  }
  if (!Array.isArray(input.headers) || input.headers.length > 100) throw Error('最多设置 100 个请求头')
  const headers = input.headers
    .filter((row) => row?.key !== '' || row?.value !== '')
    .map((row) => {
      if (typeof row?.key !== 'string' || typeof row.value !== 'string') throw Error('请求头格式无效')
      const key = row.key.trim()
      try {
        validateHeaderName(key)
        validateHeaderValue(key, row.value)
      } catch {
        throw Error('请检查请求头名称、字符和换行')
      }
      if (
        /^(host|connection|content-length|transfer-encoding|upgrade|expect|proxy-.*|trailer|keep-alive|te)$/i.test(
          key,
        )
      )
        throw Error('请移除由客户端管理的连接、代理或长度请求头')
      if (grpc && (!/^[a-z0-9_.-]+$/i.test(key) || /^(grpc-|content-type$|user-agent$)/i.test(key)))
        throw Error('请检查 gRPC 元数据名称，移除协议保留字段')
      return { key, value: row.value }
    })
  if (size(headers) > 65536) throw Error('请求头超过 64 KiB')
  const { method, auth } = input
  if (
    !['none', 'basic', 'bearer'].includes(auth) ||
    !['none', 'text', 'json', 'form'].includes(input.bodyType) ||
    typeof input.body !== 'string' ||
    typeof input.username !== 'string' ||
    typeof input.secret !== 'string'
  )
    throw Error('请求配置无效')
  if (auth !== 'none' && headers.some((row) => /^authorization$/i.test(row.key)))
    throw Error('请只在授权栏或请求头中设置一次 Authorization')
  const username = auth === 'basic' ? input.username : ''
  const secret = auth === 'none' ? '' : input.secret
  if (username.includes(':') || username.length > 1024 || secret.length > 16384)
    throw Error('授权信息格式无效或过长')
  if (auth === 'bearer' && /[^\x21-\x7e]/.test(secret.replace(variablePattern, 'x')))
    throw Error('Bearer Token 不能包含空格、换行或非 ASCII 字符')
  const bodyType = grpc ? 'json' : ['GET', 'HEAD'].includes(method) ? 'none' : input.bodyType
  const request: ApiRequest = {
    method,
    url,
    headers,
    auth,
    username,
    secret,
    bodyType,
    body: bodyType === 'none' ? '' : input.body,
  }
  if (grpc) {
    const config = input.grpc
    if (
      !config ||
      typeof config.rpc !== 'string' ||
      config.rpc.length > 512 ||
      !Array.isArray(config.protos) ||
      config.protos.length > 32 ||
      config.protos.some((text) => typeof text !== 'string' || !text.trim() || text.length > 1048576)
    )
      throw Error('请检查 gRPC 方法和 .proto 定义，最多支持 32 个文件')
    const rpc = config.rpc.trim().replace(/^\//, '')
    if (rpc && !/^[a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*)*\/[a-zA-Z_]\w*$/.test(rpc))
      throw Error('请使用 package.Service/Method 格式填写 gRPC 方法')
    request.grpc = { rpc, protos: config.protos }
  }
  if (input.autoToken !== undefined && typeof input.autoToken !== 'boolean') throw Error('自动提取设置无效')
  if (input.autoToken === false) request.autoToken = false
  if (input.extract !== undefined) {
    const rules = normalizeRules(input.extract)
    if (rules.length) request.extract = rules
  }
  if (size(request) > 1024 * 1024) throw Error('单个请求不能超过 1 MiB')
  return request
}

function validId(value: string) {
  return typeof value === 'string' && /^[0-9a-f-]{36}$/.test(value)
}
function validate(data: RequestLibrary) {
  if (data?.version !== 1 || !Array.isArray(data.groups) || !Array.isArray(data.saved))
    throw Error('API 请求库格式无效')
  if (data.groups.length > maxGroups || data.saved.length > maxRequests || size(data.saved) > 8 * 1024 * 1024)
    throw Error('最多保存 100 个分组、500 个请求，已保存请求合计不能超过 8 MiB')
  const groups = new Set(data.groups)
  if (groups.size !== data.groups.length || groups.has('未分组') || data.groups.some((g) => label(g) !== g))
    throw Error('分组名称重复或无效')
  const ids = new Set<string>()
  for (const item of data.saved) {
    if (!validId(item?.id) || ids.has(item.id)) throw Error('请求标识无效')
    ids.add(item.id)
    item.request = normalizeRequest(item.request)
    if (
      !validId(item.revision) ||
      label(item.name) !== item.name ||
      (item.group !== '' && !groups.has(item.group))
    )
      throw Error('请求名称或分组无效，请刷新后重试')
  }
  return { version: data.version, groups: data.groups, saved: data.saved }
}

export function readApiLibrary(text?: string): RequestLibrary {
  return text === undefined ? { version: 1, groups: [], saved: [] } : validate(JSON.parse(text))
}

export class ApiLibrary {
  constructor(private store: DocumentStore) {}
  list() {
    return readApiLibrary(this.store.read(apiDocument))
  }
  private write(data: RequestLibrary) {
    this.store.write(apiDocument, JSON.stringify(validate(data)))
    return data
  }
  change(change: LibraryChange) {
    const data = this.list()
    switch (change.kind) {
      case 'save':
      case 'delete': {
        const { id, revision } = change.kind === 'save' ? change.item : change
        if (id || change.kind === 'delete') {
          const index = data.saved.findIndex((row) => row.id === id && row.revision === revision)
          if (index < 0) throw Error('请求已被修改或删除，请重新打开或另存为')
          data.saved.splice(index, 1)
        }
        if (change.kind === 'save') {
          const { name, group, request } = change.item
          data.saved.unshift({
            id: id || randomUUID(),
            revision: randomUUID(),
            name: label(name),
            group,
            request,
          })
        }
        break
      }
      case 'group':
      case 'removeGroup': {
        const previous = change.kind === 'group' ? change.previous : change.name
        const next = change.kind === 'group' ? label(change.name) : ''
        if (previous && !data.groups.includes(previous)) throw Error('分组已变更，请刷新后重试')
        if (next && next !== previous && data.groups.includes(next)) throw Error('分组名称已存在')
        if (!previous && next) data.groups.push(next)
        else if (previous) {
          data.groups = data.groups.map((g) => (g === previous ? next : g)).filter(Boolean)
          for (const row of data.saved)
            if (row.group === previous) {
              row.group = next
              row.revision = randomUUID()
            }
        }
        break
      }
      default:
        throw Error('请求库操作无效')
    }
    return this.write(data)
  }
}
