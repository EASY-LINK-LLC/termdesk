import { methods, newRequest, type Pair } from '../../shared/apiClient'

export function queryRows(url: string): Pair[] {
  const address = url.split('#')[0]
  const query = address.indexOf('?')
  if (query < 0) return []
  return Array.from(new URLSearchParams(address.slice(query + 1)), ([key,value]) => ({ key, value }))
}

export function withQuery(url: string, rows: Pair[]) {
  const anchor = url.indexOf('#')
  const base = (anchor < 0 ? url : url.slice(0,anchor)).split('?')[0]
  const query = new URLSearchParams()
  for (const row of rows) if (row.key || row.value) query.append(row.key, row.value)
  return base + (query.size ? '?' + query.toString() : '') + (anchor < 0 ? '' : url.slice(anchor))
}

// Parse literal arguments only. No shell, file expansion or execution.
export function importCurl(text: string) {
  const args: string[] = []
  let quote = '', token = '', started = false
  const source = text.trim().replace(/\\\r?\n/g, '')
  for (let i = 0; i < source.length; i++) {
    const ch = source[i]
    if (!quote && /\s/.test(ch)) {
      if (started) args.push(token)
      token = ''
      started = false
      continue
    }
    started = true
    if (quote && ch === quote) quote = ''
    else if (!quote && (ch === '"' || ch === "'")) quote = ch
    else if (ch === '\\' && quote !== "'") {
      if (++i >= source.length) throw Error('cURL 转义不完整')
      token += source[i]
    } else token += ch
  }
  if (quote) throw Error('cURL 引号未闭合')
  if (started) args.push(token)
  if (args.shift() !== 'curl') throw Error('请粘贴以 curl 开头的命令')
  const request = newRequest()
  let method = ''
  const parts: string[] = []
  function next() {
    if (!args.length) throw Error('cURL 参数不完整')
    return args.shift()!
  }
  while (args.length) {
    const key = next()
    if (key === '-X' || key === '--request') method = next().toUpperCase()
    else if (key === '-H' || key === '--header') {
      const header = next(), at = header.indexOf(':')
      if (at <= 0) throw Error('cURL 请求头格式无效')
      request.headers.push({ key: header.slice(0,at).trim(), value: header.slice(at+1).trim() })
    } else if (['-d','--data','--data-raw','--data-binary','--json'].includes(key)) {
      const value = next()
      if (key !== '--data-raw' && value.startsWith('@')) throw Error('不支持读取本地文件')
      parts.push(value)
      if (key === '--json') request.bodyType = 'json'
    } else if (key === '-u' || key === '--user') {
      const [username, ...password] = next().split(':')
      request.auth = 'basic'
      request.username = username
      request.secret = password.join(':')
    } else if (key === '--compressed') continue
    else if (key === '--url' || !key.startsWith('-')) {
      if (request.url) throw Error('每次仅可导入一个请求')
      request.url = key === '--url' ? next() : key
    } else throw Error('包含暂不支持的 cURL 选项，请检查后手动填写')
  }
  request.method = method || (parts.length ? 'POST' : 'GET')
  if (!methods.includes(request.method) || !/^https?:\/\//i.test(request.url)) throw Error('请检查 cURL 方法和地址')
  if (parts.length) {
    if (['GET','HEAD'].includes(request.method)) throw Error('GET 和 HEAD 暂不支持请求体')
    const type = request.headers.find(row => row.key.toLowerCase() === 'content-type')?.value
    request.body = parts.join('&')
    if (request.bodyType !== 'json') request.bodyType = !type || /x-www-form-urlencoded/i.test(type) ? 'form' : /json/i.test(type) ? 'json' : 'text'
  }
  return request
}

// Preserve large integers, duplicate keys and escape sequences when formatting an editable body.
export function prettyJson(text: string) {
  if (text.length > 1024 * 1024) throw Error('JSON 过大')
  JSON.parse(text)
  let depth = 0, previous = '', output = ''
  const newline = () => '\n' + '  '.repeat(depth)
  for (const [token] of text.matchAll(/"(?:\\.|[^"\\])*"|[{}\[\],:]|[^\s{}\[\],:"]+/g)) {
    if (token === '}' || token === ']') {
      depth--
      if (previous !== '[' && previous !== '{') output += newline()
    } else if (previous === '[' || previous === '{' || previous === ',') output += newline()
    if (token === '{' || token === '[') depth++
    output += token === ':' ? ': ' : token
    if (depth > 100 || output.length > 2 * 1024 * 1024) throw Error('JSON 超出格式化限制')
    previous = token
  }
  return output
}
