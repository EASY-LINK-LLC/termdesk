import { CronExpressionParser } from 'cron-parser'
import { diffLines } from 'diff'
import { decodeHTML, escapeText } from 'entities'
import mime from 'mime'
import type { ToolFields } from '../../../shared/toolbox'
import { securityTool } from './security'

function chmod(value: string) {
  const flags = 'rwxrwxrwx'
  if (/^[0-7]{3,4}$/.test(value)) {
    const mode = parseInt(value, 8)
    return [...flags]
      .map((c, i) => {
        const enabled = !!(mode & (256 >> i))
        if (i % 3 === 2 && mode & (2048 >> Math.floor(i / 3))) {
          const special = i === 8 ? 't' : 's'
          return enabled ? special : special.toUpperCase()
        }
        return enabled ? c : '-'
      })
      .join('')
  }
  if (!/^[r-][w-][xsS-][r-][w-][xsS-][r-][w-][xtT-]$/.test(value))
    throw Error('请输入 3–4 位八进制或 9 位权限字符串')
  let mode = 0
  for (const [i, c] of [...value].entries()) {
    if (/[st]/i.test(c)) mode |= 2048 >> Math.floor(i / 3)
    if (/[rwxst]/.test(c)) mode |= 256 >> i
  }
  return mode.toString(8).padStart(3, '0')
}
function subnet(value: string) {
  const [address, bits, ...extra] = value.split('/')
  const parts = address.split('.')
  if (
    extra.length ||
    !/^\d{1,2}$/.test(bits) ||
    +bits > 32 ||
    parts.length !== 4 ||
    parts.some((v) => !/^\d{1,3}$/.test(v) || +v > 255)
  )
    throw Error('请输入有效 IPv4 CIDR，例如 192.168.0.1/24')
  const ip = parts.reduce((a, b) => a * 256 + Number(b), 0)
  const size = 2 ** (32 - Number(bits))
  const first = ip - (ip % size),
    last = first + size - 1
  const str = (n: number) => [24, 16, 8, 0].map((b) => (n >>> b) & 255).join('.')
  const skip = size > 2 ? 1 : 0
  return [
    '网络地址  ' + str(first) + '/' + bits,
    '子网掩码  ' + str(2 ** 32 - size),
    '广播地址  ' + (skip ? str(last) : '无'),
    '可用范围  ' + str(first + skip) + ' – ' + str(last - skip),
    '可用地址  ' + (size - 2 * skip),
  ].join('\n')
}
const units: Record<string, number> = { B: 1 }
for (const [i, p] of ['K', 'M', 'G', 'T', 'P'].entries()) {
  units[p + 'B'] = 1000 ** (i + 1)
  units[p + 'iB'] = 1024 ** (i + 1)
}
function radix(value: string, base: string) {
  const digits = value.replace(/^[+-]/, '').toLowerCase()
  if (!digits || digits.length > 4096 || [...digits].some((c) => !'0123456789abcdef'.slice(0, +base).includes(c)))
    throw Error('输入的数字与所选进制不符或过长')
  const n =
    BigInt((base === '10' ? '' : base === '16' ? '0x' : base === '2' ? '0b' : '0o') + digits) *
    (value.startsWith('-') ? -1n : 1n)
  return [2, 8, 10, 16].map((b) => b + ' 进制  ' + n.toString(b)).join('\n')
}
function dateTime(value: string, zone: string) {
  const date = !value
    ? new Date()
    : /^-?\d+$/.test(value)
      ? new Date(Number(value) * (value.replace('-', '').length <= 10 ? 1000 : 1))
      : new Date(value)
  if (!Number.isFinite(+date)) throw Error('日期或时间戳无效')
  const display = (timeZone: string) =>
    date.toLocaleString('zh-CN', { timeZone, hourCycle: 'h23', dateStyle: 'medium', timeStyle: 'long' })
  const local = Intl.DateTimeFormat().resolvedOptions().timeZone
  return [
    ...(zone ? [zone + '  ' + display(zone)] : []),
    '本地  ' + display(local),
    'UTC  ' + date.toISOString(),
    'Unix 秒  ' + Math.floor(+date / 1000),
    'Unix 毫秒  ' + Number(date),
  ].join('\n')
}
function matchRegex(f: ToolFields) {
  if (!f.pattern) throw Error('请输入正则表达式')
  const regex = new RegExp(f.pattern, f.flags)
  const matches = regex.global ? f.input.matchAll(regex) : [regex.exec(f.input)]
  const result: string[] = []
  let length = 0
  for (const m of matches) {
    if (!m) break
    const row = JSON.stringify({ 位置: m.index, 匹配: m[0], 分组: m.slice(1), 命名分组: m.groups }, null, 2)
    length += row.length
    if (result.length >= 1000 || length > 1024 * 1024) {
      result.push('更多匹配已省略')
      break
    }
    result.push(row)
  }
  return result.join('\n') || '没有匹配项'
}
export async function transform(id: string, f: ToolFields, file?: File): Promise<string> {
  const input = f.input ?? '',
    value = input.trim()
  switch (id) {
    case 'chmod':
      return chmod(value)
    case 'subnet':
      return subnet(value)
    case 'capacity': {
      const bytes = Number(value) * units[f.unit]
      if (!value || !Number.isFinite(bytes) || bytes < 0) throw Error('请输入非负容量')
      return Object.entries(units)
        .map(([unit, n]) => unit + '  ' + Number((bytes / n).toPrecision(12)))
        .join('\n')
    }
    case 'cron': {
      if (![5, 6].includes(value.split(/\s+/).length)) throw Error('请输入五段或六段 Cron 表达式')
      const cron = CronExpressionParser.parse(value)
      const labels = ['秒', '分', '时', '日', '月', '星期']
      const parts = value.split(/\s+/)
      if (parts.length === 5) parts.unshift('0')
      return (
        parts.map((p, i) => labels[i] + '  ' + (p === '*' ? '任意' : p)).join('   ') +
        '\n\n下次执行（本地时间）\n' +
        cron
          .take(5)
          .map((t) =>
            t
              .toDate()
              .toLocaleString('zh-CN', {
                hour12: false,
                weekday: 'short',
                year: 'numeric',
                month: '2-digit',
                day: '2-digit',
                hour: '2-digit',
                minute: '2-digit',
                second: '2-digit',
              }),
          )
          .join('\n')
      )
    }
    case 'radix':
      return radix(value, f.base)
    case 'timestamp':
    case 'timezone':
      return dateTime(value, f.zone)
    case 'url':
      return f.mode === '编码' ? encodeURIComponent(input) : decodeURIComponent(input)
    case 'entities':
      return f.mode === '编码'
        ? escapeText(input).replace(/"/g, '&quot;').replace(/'/g, '&#39;')
        : decodeHTML(input)
    case 'unicode':
      return f.mode === '编码'
        ? input
            .split('')
            .map((c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'))
            .join('')
        : input.replace(/\\u(?:\{([0-9a-f]{1,6})\}|([0-9a-f]{4}))/gi, (_, a, b) =>
            String.fromCodePoint(parseInt(a || b, 16)),
          )
    case 'parseUrl': {
      const url = new URL(value)
      return JSON.stringify(
        {
          协议: url.protocol,
          主机: url.hostname,
          端口: url.port || '默认',
          路径: url.pathname,
          参数: [...url.searchParams],
          片段: url.hash,
        },
        null,
        2,
      )
    }
    case 'mime': {
      const type = value.includes('/') ? value.split(';')[0].trim().toLowerCase() : mime.getType(value)
      if (!type || !mime.getAllExtensions(type)) throw Error('未找到匹配的 MIME 类型')
      return type + '\n' + Array.from(mime.getAllExtensions(type)!, (s) => '.' + s).join('  ')
    }
    case 'regex':
      return matchRegex(f)
    case 'stats':
      return [
        '字符  ' + [...input].length,
        '非空白字符  ' + [...input.replace(/\s/g, '')].length,
        '行数  ' + (input ? input.split(/\r\n?|\n/).length : 0),
        'UTF-8 字节  ' + new TextEncoder().encode(input).length,
      ].join('\n')
    case 'case':
      return f.mode === '大写'
        ? input.toUpperCase()
        : f.mode === '小写'
          ? input.toLowerCase()
          : input.toLowerCase().replace(/(^|[^\p{L}\p{N}])\p{L}/gu, (c) => c.toUpperCase())
    case 'unique':
      return [...new Set(input.split(/\r\n?|\n/))].join('\n')
    case 'diff': {
      const changes = diffLines(input, f.other, { timeout: 2000 })
      if (!changes) throw Error('差异过多，请缩小比较范围')
      if (!changes.some((c) => c.added || c.removed)) return '两段文本相同'
      return changes
        .map((c) =>
          c.value
            .replace(/\n$/, '')
            .split('\n')
            .map((line) => (c.added ? '+ ' : c.removed ? '- ' : '  ') + line)
            .join('\n'),
        )
        .join('\n')
    }
    default:
      return securityTool(id, f, file)
  }
}
