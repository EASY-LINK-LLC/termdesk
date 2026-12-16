export const nginxModes = [
  { value: 'redirect', label: 'HTTP 301 跳转到 HTTPS' },
  { value: 'both', label: 'HTTP 和 HTTPS 同时提供服务' },
  { value: 'http', label: '仅 HTTP' },
  { value: 'https', label: '仅 HTTPS' },
] as const

export const assetLifetimes = [
  { value: 'off', label: '跟随上层配置' },
  { value: '1h', label: '1 小时' },
  { value: '1d', label: '1 天' },
  { value: '7d', label: '7 天' },
  { value: '30d', label: '30 天' },
] as const

export interface NginxSiteForm {
  mode: typeof nginxModes[number]['value']
  domain: string
  httpPort: string
  httpsPort: string
  certificate: string
  privateKey: string
  siteType: 'static' | 'proxy'
  root: string
  upstream: string
  assetLifetime: typeof assetLifetimes[number]['value']
  gzipStaticText: boolean
  cachePublicResponses: boolean
}

export const nginxSiteDefaults: NginxSiteForm = {
  mode: 'redirect', domain: '', httpPort: '80', httpsPort: '443',
  certificate: '', privateKey: '', siteType: 'static', root: '/usr/share/nginx/html', upstream: '',
  assetLifetime: '1d', gzipStaticText: true, cachePublicResponses: false,
}

function validDomain(value: string) {
  return value.length <= 253 && value.split('.').every(label =>
    /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))
}

function validPort(value: string) {
  return /^\d{1,5}$/.test(value) && Number(value) > 0 && Number(value) <= 65535
}

function validPath(value: string) {
  return /^\/(?:[\p{L}\p{N}._ +@-]+\/)*[\p{L}\p{N}._ +@-]+$/u.test(value)
    && !value.split('/').some(part => part === '.' || part === '..')
}

function validUpstream(value: string) {
  const match = /^http:\/\/([a-z0-9.-]+)(?::(\d+))?\/?$/i.exec(value)
  return !!match && validDomain(match[1]!) && (!match[2] || validPort(match[2]))
}

// Nginx variable names must stay short even for a fully qualified 253-character domain.
function siteZone(identity: string) {
  let hash = 0xcbf29ce484222325n
  for (const char of identity) hash = BigInt.asUintN(64, (hash ^ BigInt(char.charCodeAt(0))) * 0x100000001b3n)
  return 'td_' + hash.toString(16)
}

export function previewNginxSite(form: NginxSiteForm) {
  const http = form.mode !== 'https', tls = form.mode !== 'http'
  const domain = form.domain.trim().toLowerCase()
  const errors: Partial<Record<keyof NginxSiteForm, string>> = {}
  if (!validDomain(domain)) errors.domain = '请输入单个域名，例如 www.example.com'
  if (http && !validPort(form.httpPort)) errors.httpPort = '端口范围为 1–65535'
  if (tls && !validPort(form.httpsPort)) errors.httpsPort = '端口范围为 1–65535'
  if (http && tls && !errors.httpPort && Number(form.httpPort) === Number(form.httpsPort))
    errors.httpsPort = 'HTTPS 和 HTTP 需要不同的监听端口'
  if (tls && !validPath(form.certificate)) errors.certificate = '请输入服务器上完整证书链文件的绝对路径'
  if (tls && !validPath(form.privateKey)) errors.privateKey = '请输入服务器上私钥文件的绝对路径'
  if (form.siteType === 'static' && !validPath(form.root.replace(/\/+$/, '')))
    errors.root = '请输入站点目录的绝对路径'
  if (form.siteType === 'proxy' && !validUpstream(form.upstream))
    errors.upstream = '请输入 HTTP 后端地址，例如 http://127.0.0.1:3000'
  if (Object.keys(errors).length) return { errors, file: undefined }

  const zone = siteZone([domain, http ? Number(form.httpPort) : '', tls ? Number(form.httpsPort) : ''].join(':'))
  return {errors, file: {filename: domain.length <= 250 ? domain + '.conf' : 'site.conf', text: renderSite(form,domain,zone)}}
}

export type NginxPreset = `${NginxSiteForm['mode']}-${NginxSiteForm['siteType']}`
export function nginxTemplate(mode:NginxSiteForm['mode'],siteType:NginxSiteForm['siteType']) {
  return renderSite({...nginxSiteDefaults,mode,siteType,root:'{{站点目录}}',upstream:'{{后端地址}}',
    certificate:'{{证书链路径}}',privateKey:'{{私钥路径}}'},'{{站点域名}}','td_sites')
}

function renderSite(form:NginxSiteForm,domain:string,zone:string) {
  const http = form.mode !== 'https', tls = form.mode !== 'http'
  const serverName = '    server_name ' + domain + ';'
  const proxyCache = form.siteType === 'proxy' && form.cachePublicResponses
  const lines: string[] = []
  if (proxyCache) {
    lines.push('# 在 nginx.conf 的 http 块中 include 此文件。',
      'proxy_cache_path /var/cache/nginx/' + zone + ' levels=1:2 keys_zone=' + zone + ':2m max_size=128m inactive=1h use_temp_path=off;', '',
      'map "$http_authorization:$http_cookie" $' + zone + '_bypass {',
      '    ":" 0;', '    default 1;', '}', '',
      'map $upstream_http_cache_control $' + zone + '_skip_store {',
      '    "~*(^|,) *public *(,|$)" 0;', '    default 1;', '}', '')
  }
  if (form.mode === 'redirect') {
    const port = Number(form.httpsPort)
    const origin = 'https://' + domain + (port === 443 ? '' : ':' + port)
    lines.push('server {', '    listen ' + Number(form.httpPort) + ';', serverName,
      '    return 301 ' + origin + '$request_uri;', '}', '')
  }
  lines.push('server {')
  if (http && form.mode !== 'redirect') lines.push('    listen ' + Number(form.httpPort) + ';')
  if (tls) lines.push('    listen ' + Number(form.httpsPort) + ' ssl;')
  lines.push(serverName, '    server_tokens off;', '')
  if (tls) lines.push('    ssl_certificate "' + form.certificate + '";',
    '    ssl_certificate_key "' + form.privateKey + '";', '    ssl_protocols TLSv1.2 TLSv1.3;',
    '    ssl_ciphers ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-RSA-AES128-GCM-SHA256:ECDHE-ECDSA-CHACHA20-POLY1305:ECDHE-RSA-CHACHA20-POLY1305:ECDHE-ECDSA-AES256-GCM-SHA384:ECDHE-RSA-AES256-GCM-SHA384;',
    '    ssl_prefer_server_ciphers off;', '    ssl_session_cache shared:tls_' + zone + ':1m;',
    '    ssl_session_timeout 1d;', '    ssl_session_tickets off;', '')
  if (form.siteType === 'static') {
    lines.push('    root "' + form.root + '";', '    index index.html;', '    sendfile on;', '    etag on;', '')
    if (form.gzipStaticText) {
      lines.push('    gzip on;', '    gzip_vary on;', '    gzip_comp_level 4;', '    gzip_min_length 1024;',
        '    gzip_types text/css text/plain text/javascript application/javascript application/json image/svg+xml;', '')
    } else lines.push('    gzip off;', '')
    lines.push('    location ~ /\\.(?!well-known/) {', '        deny all;', '    }', '')
    const lifetime = assetLifetimes.find(option => option.value === form.assetLifetime)?.value
    if (lifetime && lifetime !== 'off') {
      lines.push('    # 静态资源按有效期复用，HTML 等入口每次重新验证。',
        '    expires -1;', '    location ~* \\.(?:css|js|mjs|png|jpe?g|webp|avif|gif|ico|svg|woff2?)$ {',
        '        expires ' + lifetime + ';', '        try_files $uri =404;', '    }', '')
    }
    lines.push('    location / {', '        try_files $uri $uri/ =404;', '    }')
  } else {
    lines.push('    location / {', '        proxy_pass ' + form.upstream.replace(/\/$/, '') + ';',
      '        proxy_connect_timeout 5s;', '        proxy_read_timeout 60s;', '        proxy_send_timeout 60s;',
        '        proxy_http_version 1.1;', '        proxy_set_header Connection "";',
      '        proxy_set_header Host $host;', '        proxy_set_header X-Real-IP $remote_addr;',
      '        proxy_set_header X-Forwarded-For $remote_addr;',
      '        proxy_set_header X-Forwarded-Proto $scheme;')
    if (proxyCache) {
      lines.push('', '        proxy_cache ' + zone + ';',
        '        proxy_cache_key "$proxy_host|$scheme://$host:$server_port$request_uri";',
        '        proxy_cache_methods GET HEAD;', '        proxy_cache_lock on;',
        '        proxy_cache_bypass $' + zone + '_bypass;',
        '        proxy_no_cache $' + zone + '_bypass $' + zone + '_skip_store;',
        '        proxy_cache_valid 200 5m;')
    } else lines.push('        proxy_cache off;')
    lines.push('    }')
  }
  lines.push('}', '')
  return lines.join('\n')
}

export function nginxFilename(name:string) {
  const filename = name.endsWith('.conf') ? name : name+'.conf'
  return filename.length<=255 && /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*\.conf$/.test(filename) && !filename.includes('..') ? filename : ''
}

export function inspectSite(text:string) {
  const issues:{line:number;message:string;placeholder?:boolean}[]=[]
  const domain = text.match(/^\s*server_name\s+([a-zA-Z0-9.-]+)[\s;]/m)?.[1] ?? ''
  const variable = text.match(/\{\{([^{}\n]+)\}\}/)?.[1]
  if(text.length>65536 || text.includes('\0')) issues.push({line:0,message:'配置不能包含空字符或超过 65536 个字符'})
  if(!/\bserver\s*\{/.test(text.replace(/^\s*#.*$/gm,''))) issues.push({line:0,message:'需要包含 server 配置块'})
  text.split('\n').forEach((line,i)=>{
    const tokens=line.match(/\{\{[^{}\n]+\}\}/g)
    if(tokens){
      for(const token of tokens)issues.push({line:i+1,message:'请填写'+token.slice(2,-2),placeholder:true})
    }else if(line.includes('{{') || /^\s*(?:server_name|root|ssl_certificate(?:_key)?|proxy_pass|listen)\s*(?:""|'')?\s*;/.test(line)){
      issues.push({line:i+1,message:'请补全配置值'})
    }else if(/^\s*listen\s+\d+(?=[\s;])/.test(line) && !validPort(line.trim().split(/\s+/)[1].replace(/;$/, ''))){
      issues.push({line:i+1,message:'端口范围为 1–65535'})
    }
  })
  return {issues,domain,variable}
}

export function variableError(key:string,value:string) {
  if(!value.trim() || /[\r\n\0;{}"]/.test(value))return '请填写有效的变量值'
  if(key==='站点域名' && !validDomain(value))return '请输入单个域名，例如 www.example.com'
  if(key==='后端地址' && !validUpstream(value))return '例如 http://127.0.0.1:8080'
  if(['站点目录','证书链路径','私钥路径'].includes(key) && !validPath(value))return '请输入服务器上的绝对路径'
  return ''
}
