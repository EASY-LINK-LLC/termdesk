import { successful, type ApiExtraction, type ApiRequest, type ApiResult, type Pair } from './apiClient'

export function variableKey(name: string) {
  if (typeof name !== 'string' || !/^[a-zA-Z_][\w.-]{0,63}$/.test(name))
    throw Error('变量名以字母或下划线开头，可含数字、点和短横线，最多 64 个字符')
  return name
}
export function normalizeRules(rules: ApiExtraction[]) {
  if (!Array.isArray(rules) || rules.length > 20) throw Error('每个请求最多设置 20 个变量')
  const seen = new Set<string>()
  return rules.map((rule) => {
    if (typeof rule?.name !== 'string' || typeof rule.path !== 'string') throw Error('提取规则格式无效')
    const name = variableKey(rule.name.trim())
    if (seen.has(name)) throw Error('提取变量名重复：' + name)
    seen.add(name)
    const path = rule.path.trim(),
      source = rule.source
    if (!path || path.length > 256 || !['json', 'header'].includes(source))
      throw Error('请填写提取路径或响应头名称')
    if (source === 'json' && !/^(?:\$\.)?[\w-]+(?:\[\d+\]|\.[\w-]+)*$/.test(path))
      throw Error('请使用 data.token 或 data.items[0].id 这样的 JSON 路径')
    return { name, path, source }
  })
}

function scalar(value: unknown) {
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return ''
}
function field(root: unknown, path: string) {
  let current = root
  for (const key of path
    .replace(/^\$\./, '')
    .replace(/\[(\d+)\]/g, '.$1')
    .split('.')) {
    if (!current || typeof current !== 'object' || !Object.hasOwn(current, key)) return ''
    current = (current as Record<string, unknown>)[key]
  }
  return current
}

function autoLogin(request: ApiRequest) {
  if (request.autoToken === false) return false
  try {
    return /(?:^|[\/._-])(?:log[-_]?in|sign[-_]?in|auth|authenticate|token|refresh)(?:[\/._-]|$)/i.test(
      request.grpc?.rpc ?? new URL(request.url).pathname,
    )
  } catch {
    return false
  }
}
export function extractVariables(request: ApiRequest, response: ApiResult, manual = false): Pair[] {
  if (!successful(response)) return []
  const rules = normalizeRules(request.extract ?? [])
  const auto =
    (manual ? request.autoToken !== false : autoLogin(request)) && !rules.some((r) => r.name === 'token')
  if (!auto && !rules.length) return []
  let body: unknown
  if (!response.truncated && /^\s*[\[{]/.test(response.body)) {
    try {
      // Retain large numeric identifiers exactly when the runtime provides the JSON source.
      body = JSON.parse(response.body, (_key, value, context?: { source?: string }) =>
        typeof value === 'number' && !Number.isSafeInteger(value) && context?.source ? context.source : value,
      )
    } catch {
      /* Only response headers are available. */
    }
  }
  const header = (name: string) =>
    [...response.headers, ...(response.trailers ?? [])]
      .find((h) => h.key.toLowerCase() === name.toLowerCase())
      ?.value.trim() ?? ''
  const values = rules.map(({ name, source, path }) => {
    const raw = source === 'header' ? header(path) : scalar(field(body, path))
    const value = name === 'token' ? raw.replace(/^Bearer\s+/i, '') : raw
    if (!value) throw Error('未提取到 ' + name + '，本次未更新变量，请检查响应字段')
    return { key: name, value }
  })
  if (auto && field(body, 'success') !== false && field(body, 'ok') !== false) {
    const paths = ['', 'data.', 'result.', 'payload.'].flatMap((prefix) =>
      ['access_token', 'accessToken', 'token'].map((key) => prefix + key),
    )
    const token =
      paths
        .map((path) => field(body, path))
        .find((value): value is string => typeof value === 'string' && !!value.trim()) ||
      header('X-Auth-Token') ||
      header('X-Access-Token') ||
      header('Authorization').match(/^Bearer\s+(\S+)$/i)?.[1]
    if (token) values.push({ key: 'token', value: token.trim().replace(/^Bearer\s+/i, '') })
  }
  return values
}
