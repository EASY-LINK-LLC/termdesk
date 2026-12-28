import { apiOrigin, variablePattern, type ApiRequest, type ApiVariableInfo, type Pair } from '../shared/apiClient'
import { variableKey } from '../shared/apiExtraction'
import type { DocumentStore } from './workspaceDatabase'

export const apiVariablesDocument = 'api-variables-v1.json'
type Entry = ApiVariableInfo & { value: string }

function validateValue(value: string) {
  if (typeof value !== 'string' || !value.trim() || value.length > 16384 || /[\0\r\n]/.test(value))
    throw Error('变量值不能为空、包含换行或超过 16384 个字符')
}
export function readVariables(text?: string): Entry[] {
  if (text === undefined) return []
  const entries: Entry[] = JSON.parse(text)
  if (!Array.isArray(entries) || entries.length > 500 || Buffer.byteLength(text) > 2 * 1024 * 1024)
    throw Error('最多缓存 500 个变量，合计不超过 2 MiB')
  const keys = new Set<string>()
  for (const entry of entries) {
    const key = entry.origin + ' ' + variableKey(entry.name)
    if (
      keys.has(key) ||
      !entry.origin ||
      apiOrigin(entry.origin) !== entry.origin ||
      !Number.isSafeInteger(entry.updatedAt)
    )
      throw Error('API 变量记录无效')
    validateValue(entry.value)
    keys.add(key)
  }
  return entries
}

export class ApiVariables {
  constructor(private store: DocumentStore) {}
  private read() {
    return readVariables(this.store.read(apiVariablesDocument))
  }
  private metadata(entries: Entry[]): ApiVariableInfo[] {
    return entries.map(({ origin, name, updatedAt }) => ({ origin, name, updatedAt }))
  }
  list() {
    return this.metadata(this.read())
  }
  update(origin: string, values: Pair[]) {
    if (!origin || apiOrigin(origin) !== origin || !Array.isArray(values))
      throw Error('请先填写有效的请求地址')
    // Up to 20 explicit rules plus the automatic login token.
    if (!values.length || values.length > 21) throw Error('一次最多更新 21 个变量')
    const entries = this.read()
    for (const { key, value } of values) {
      const name = variableKey(key)
      const index = entries.findIndex((e) => e.origin === origin && e.name === name)
      if (index >= 0) entries.splice(index, 1)
      // An empty value is reserved for deletion in the variable manager.
      if (value !== '') {
        validateValue(value)
        entries.unshift({ origin, name, value, updatedAt: Date.now() })
      }
    }
    const content = JSON.stringify(entries)
    readVariables(content)
    this.store.write(apiVariablesDocument, content)
    return this.metadata(entries)
  }
  resolve(request: ApiRequest): ApiRequest {
    const bearer = request.auth === 'bearer'
    if (!(bearer && request.secret.includes('{{')) && !request.headers.some((h) => h.value.includes('{{')))
      return request
    const origin = apiOrigin(request.url,request.method)
    const fields = new Map(
      this.read()
        .filter((e) => e.origin === origin)
        .map((e) => [e.name, e.value]),
    )
    let size = 0
    function expand(text: string) {
      if (text.replace(variablePattern, '').includes('{{')) throw Error('请检查变量格式，例如 {{token}}')
      return text.replace(variablePattern, (_, name: string) => {
        const value = fields.get(name)
        if (!value) throw Error('当前地址的变量 {{' + name + '}} 未赋值，请先登录或设置变量')
        size += value.length
        if (size > 81920) throw Error('变量替换后的请求头过长')
        return value
      })
    }
    return {
      ...request,
      secret: bearer ? expand(request.secret) : request.secret,
      headers: request.headers.map((h) => ({ key: h.key, value: expand(h.value) })),
    }
  }
}
