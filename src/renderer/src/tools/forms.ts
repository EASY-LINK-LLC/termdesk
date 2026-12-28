export interface Field {
  key: string
  label: string
  type: 'select' | 'text' | 'area' | 'password' | 'file'
  placeholder?: string
  options?: string[]
  initial?: string
}
const text = (key: string, label: string, placeholder = '', initial = ''): Field => ({
  key,
  label,
  type: 'text',
  placeholder,
  initial,
})
const area = (label = '输入文本', placeholder = '', key = 'input'): Field => ({
  key,
  label,
  type: 'area',
  placeholder,
})
const pick = (key: string, label: string, options: string[]): Field => ({
  key,
  label,
  type: 'select',
  options,
  initial: options[0],
})
const file: Field = { key: 'file', label: '选择文件', type: 'file' }
const target = text('target', '主机或 IP', 'localhost')
const port = text('port', '端口', '1–65535', '443')
const digest = pick('algorithm', '摘要算法', ['SHA-256', 'SHA-384', 'SHA-512'])
const encode = [pick('mode', '方向', ['编码', '解码']), area()]
const indent = pick('indent', '缩进', ['2', '4'])
const format = [indent, area('源代码')]
const zone = pick(
  'zone',
  '目标时区',
  Array.from(
    new Set([
      'UTC',
      Intl.DateTimeFormat().resolvedOptions().timeZone,
      'Asia/Shanghai',
      'Asia/Tokyo',
      'Europe/London',
      'America/New_York',
      ...Intl.supportedValuesOf('timeZone'),
    ]),
  ),
)
const date = text('input', '日期时间或 Unix 时间戳', '留空取当前时间，也可输入 2026-01-01T00:00:00Z')
const charset = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789!@#$%^&*_-+='
export const forms: Record<string, { action: string; fields: Field[]; note?: string }> = {
  ping: { action: '开始检测', fields: [target] },
  trace: { action: '跟踪路由', fields: [target], note: '最多 20 跳，每跳一次探测。部分路由器不会响应。' },
  tcp: { action: '测试连接', fields: [target, port] },
  tls: { action: '查看证书', fields: [target, port] },
  http: {
    action: '检测',
    fields: [text('target', '地址', 'https://example.com'), pick('method', '方法', ['HEAD', 'GET'])],
    note: '仅显示响应头，不跟随重定向。',
  },
  dns: {
    action: '查询',
    fields: [
      text('target', '域名或反向查询 IP', 'example.com'),
      pick('record', '记录类型', ['A', 'AAAA', 'CNAME', 'MX', 'TXT', 'NS', 'SOA', 'SRV', 'PTR']),
    ],
  },
  port: {
    action: '查询',
    fields: [text('port', '本机端口', '例如 8080')],
    note: '仅显示当前用户可查看的本机 TCP 和 UDP 进程。',
  },
  cron: {
    action: '解析',
    fields: [text('input', 'Cron 表达式', '分 时 日 月 星期', '0 9 * * 1-5')],
    note: '支持五段或带秒的六段表达式，按本地时区计算。',
  },
  chmod: { action: '转换', fields: [text('input', '八进制或权限字符串', '755 或 rwxr-xr-x')] },
  subnet: { action: '计算', fields: [text('input', 'IPv4 地址 / 前缀长度', '192.168.1.10/24')] },
  capacity: {
    action: '换算',
    fields: [
      text('input', '容量', '例如 100'),
      pick('unit', '单位', ['GB', 'GiB', 'TB', 'TiB', 'MB', 'MiB', 'KB', 'KiB', 'B', 'PB', 'PiB']),
    ],
  },
  json: { action: '处理', fields: [pick('mode', '操作', ['格式化', '压缩']), ...format] },
  sql: { action: '格式化', fields: [pick('dialect', '方言', ['sql', 'mysql', 'postgresql']), ...format] },
  xml: { action: '格式化', fields: format },
  yaml: { action: '格式化', fields: format },
  html: { action: '格式化', fields: format },
  css: { action: '格式化', fields: format },
  js: { action: '格式化', fields: format },
  base64: { action: '转换', fields: encode },
  url: { action: '转换', fields: encode },
  unicode: { action: '转换', fields: encode },
  entities: { action: '转换', fields: encode },
  radix: {
    action: '转换',
    fields: [pick('base', '输入进制', ['10', '2', '8', '16']), text('input', '整数', '可带负号')],
  },
  timestamp: { action: '转换', fields: [date], note: '支持秒或毫秒。未指定时区的日期时间按本地时间解析。' },
  timezone: {
    action: '转换',
    fields: [date, zone],
    note: '源时间可带时区偏移，例如 2026-01-01T08:00:00+08:00。',
  },
  password: {
    action: '生成密码',
    fields: [text('length', '长度（8–256）', '', '24'), text('chars', '可用字符', '', charset)],
  },
  uuid: { action: '生成', fields: [text('count', '生成数量（1–100）', '', '1')] },
  hash: { action: '计算摘要', fields: [digest, area()] },
  jwt: { action: '解析', fields: [area('JWT', 'eyJ…')], note: '仅解码头部和载荷，不验证签名或可信性。' },
  aes: {
    action: '执行',
    fields: [
      pick('mode', '操作', ['加密', '解密']),
      { key: 'secret', type: 'password', label: '口令' },
      area('明文或密文'),
    ],
    note: 'AES-256-GCM，使用 PBKDF2-SHA256 和随机盐。解密时需提供完整密文和相同口令。',
  },
  rsa: {
    action: '生成密钥对',
    fields: [pick('bits', '密钥长度', ['3072', '2048', '4096'])],
    note: '输出 PEM 格式的 SPKI 公钥和未加密 PKCS#8 私钥。请妥善保管私钥。',
  },
  diff: { action: '对比', fields: [area('原文'), area('新文本', '', 'other')] },
  regex: {
    action: '匹配',
    fields: [
      text('pattern', '正则表达式', '例如 (\\w+)'),
      text('flags', '标志', '例如 gi', 'g'),
      area('待匹配文本'),
    ],
  },
  unique: { action: '去重', fields: [area()] },
  stats: { action: '统计', fields: [area()] },
  case: { action: '转换', fields: [pick('mode', '转换为', ['大写', '小写', '单词首字母大写']), area()] },
  mime: {
    action: '查询',
    fields: [text('input', '扩展名、文件名或 MIME 类型', '例如 png、report.pdf、text/plain')],
  },
  parseUrl: { action: '解析', fields: [text('input', '完整 URL', 'https://example.com/path?q=1')] },
  markdown: {
    action: '预览',
    fields: [area('Markdown 源文', '# 标题')],
    note: '不执行 HTML，不加载远程图片或打开链接。',
  },
  qr: { action: '生成二维码', fields: [area('文本或链接')] },
  scan: { action: '识别', fields: [file] },
  compress: {
    action: '压缩',
    fields: [file, pick('format', '输出格式', ['WebP', 'JPEG']), text('quality', '质量（1–100）', '', '80')],
  },
  checksum: {
    action: '校验',
    fields: [file, digest, text('expected', '预期摘要（可选）', '十六进制')],
    note: '本地计算，支持最大 128 MiB 文件。',
  },
}
