import { expect,it } from 'vitest'
import { nginxSiteDefaults, previewNginxSite, type NginxSiteForm } from '../src/shared/nginxSiteConfig'
import { generateSoftwareConfig } from '../src/shared/softwareConfig'

it('generates native configuration formats with the selected values',()=>{
  expect(JSON.parse(generateSoftwareConfig('docker','25').text)['log-opts']['max-size']).toBe('25m')
  for(const product of ['nginx','mysql','postgresql','redis'] as const){
    const result=generateSoftwareConfig(product,'5433')
    expect(result.text).toContain('5433')
    expect(result.text).toMatch(/localhost|127\.0\.0\.1/)
    expect(()=>generateSoftwareConfig(product,'65536')).toThrow()
  }
  expect(generateSoftwareConfig('supervisor','worker','/opt/bin/worker').text).toContain('[program:worker]\ncommand=/opt/bin/worker')
  expect(()=>generateSoftwareConfig('supervisor','worker','/opt/bin/worker\nuser=root')).toThrow()
})


const site = {...nginxSiteDefaults, domain:'www.example.test',
  certificate:'/etc/nginx/ssl/site chain.pem', privateKey:'/etc/nginx/ssl/site.key'}

it.each([
  ['http', true, false, false], ['https', false, true, false],
  ['both', true, true, false], ['redirect', true, true, true],
] as const)('generates the requested listeners for %s', (mode, http, tls, redirect) => {
  const {file, errors} = previewNginxSite({...site, mode})
  expect(errors).toEqual({})
  expect(file!.filename).toBe('www.example.test.conf')
  expect(file!.text.includes('listen 80;')).toBe(http)
  expect(file!.text.includes('listen 443 ssl;')).toBe(tls)
  expect(file!.text.includes('ssl_certificate "/etc/nginx/ssl/site chain.pem";')).toBe(tls)
  expect(file!.text.includes('return 301 https://www.example.test$request_uri;')).toBe(redirect)
  expect(file!.text.match(/server \{/g)).toHaveLength(redirect ? 2 : 1)
})

it('uses the configured HTTPS port in redirects and preserves proxy request paths', () => {
  const {file} = previewNginxSite({...site, httpPort:'8080', httpsPort:'8443',siteType:'proxy', upstream:'http://localhost:3000/'})
  expect(file!.text).toContain('return 301 https://www.example.test:8443$request_uri;')
  expect(file!.text).toContain('proxy_pass http://localhost:3000;')
  expect(file!.text).not.toContain('try_files')
})

it.each<Partial<NginxSiteForm>>([
  {domain:'example.test;'}, {certificate:'/etc/a"b'}, {privateKey:'relative.key'},
  {httpPort:'443'}, {httpsPort:'65536'}, {root:'/tmp/$host'}, {root:'/var/www/../..'},
  {siteType:'proxy',upstream:'http://backend;'}, {siteType:'proxy',upstream:'http://host:65536'},
])('blocks invalid site configuration %o', overrides => {
  expect(previewNginxSite({...site, ...overrides}).file).toBeUndefined()
})

it('validates only the fields used by the active mode and site type', () => {
  expect(previewNginxSite({...site, mode:'http',certificate:'',privateKey:'',httpsPort:''}).file).toBeDefined()
  expect(previewNginxSite({...site, mode:'https',httpPort:'',siteType:'proxy',root:'',upstream:'http://backend'}).file).toBeDefined()
})

it('scopes the browser TTL to static assets and keeps HTML revalidatable', () => {
  const config = previewNginxSite({...site, assetLifetime: '7d'}).file!.text
  expect(config).toContain('expires -1;')
  expect(config).toContain('expires 7d;')
  expect(config).toContain('gzip_vary on;')
  expect(config).toContain('ssl_session_cache shared:')
  const inherited = previewNginxSite({...site, mode: 'http', assetLifetime: 'off', gzipStaticText: false}).file!.text
  expect(inherited).not.toMatch(/expires |ssl_session_cache/)
  expect(inherited).toContain('gzip off;')
})

it('only enables shared response caching when selected for a proxy site', () => {
  const proxy = {...site, siteType: 'proxy' as const, upstream: 'http://backend'}
  expect(previewNginxSite(proxy).file!.text).toContain('proxy_cache off;')
  expect(previewNginxSite({...site, cachePublicResponses: true}).file!.text).not.toContain('proxy_cache_path')
  const config = previewNginxSite({...proxy, cachePublicResponses: true}).file!.text
  expect(config.indexOf('proxy_cache_path')).toBeLessThan(config.indexOf('server {'))
  expect(config).toContain('$http_authorization:$http_cookie')
  expect(config).toContain('map $upstream_http_cache_control')
  expect(config).toContain('proxy_no_cache ')
  expect(config).not.toContain('proxy_ignore_headers')
})
