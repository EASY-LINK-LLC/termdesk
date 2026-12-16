import { expect,it } from 'vitest'
import { nginxSiteDefaults, inspectSite, nginxTemplate, variableError, previewNginxSite, type NginxSiteForm } from '../src/shared/nginxSiteConfig'
import { previewSupervisorConfig, supervisorTemplate } from '../src/shared/supervisorConfig'
import { managedTerminalScript, requestBody } from '../src/main/operations'
import { generateSoftwareConfig } from '../src/shared/softwareConfig'

it('generates native configuration formats with the selected values',()=>{
  expect(JSON.parse(generateSoftwareConfig('docker','25').text)['log-opts']['max-size']).toBe('25m')
  for(const product of ['nginx','mysql','postgresql','redis'] as const){
    const result=generateSoftwareConfig(product,'5433')
    expect(result.text).toContain('5433')
    expect(result.text).toMatch(/localhost|127\.0\.0\.1/)
    expect(()=>generateSoftwareConfig(product,'65536')).toThrow()
  }
})


const program = supervisorTemplate.replace('{{程序名称}}','pingpong')
  .replace('{{启动命令}}','/opt/pingpong/pingpong -listen 127.0.0.1:8080')
  .replace('{{工作目录}}','/opt/pingpong')
  .replace('{{运行用户}}','devops')
  .replace('{{日志文件路径}}','/var/log/supervisor/pingpong.log')

it('allows template placeholders but requires all five settings for deployment',()=>{
  const preview=previewSupervisorConfig(supervisorTemplate)
  expect(preview.file).toBeUndefined()
  expect(preview.issues.every(i=>i.placeholder)).toBe(true)
  for(const value of ['','{{}}','{{未完成','../bad']){
    expect(previewSupervisorConfig(supervisorTemplate.replace('{{工作目录}}',value)).issues[0].placeholder).toBeFalsy()
  }
  expect(preview.issues.map(i=>i.line)).toEqual([1,2,3,4,25])
  const edited=program.replace('startsecs=10','startsecs=8')+'; custom\nexitcodes=0,2\n'
  expect(previewSupervisorConfig(edited).file).toEqual({filename:'pingpong.conf',text:edited})
  expect(previewSupervisorConfig(program.replace('program:pingpong','program:api-2')).filename).toBe('api-2.conf')
})

it('binds existing Supervisor file edits to a process, path and revision',()=>{
  const target={process:'workers:pingpong_00',path:'/etc/supervisord.d/10-api.ini'}
  const input={...target,revision:'a'.repeat(64),text:program}
  expect(JSON.parse(requestBody('readSupervisorConfig',input)).input).toEqual(target)
  expect(JSON.parse(requestBody('updateSupervisorConfig',input)).input).toEqual(input)
  expect(managedTerminalScript('updateSupervisorConfig',input)).toContain(requestBody('updateSupervisorConfig',input))
  for(const change of [{path:'../other'},{process:''},{revision:''},{text:'  '},{text:'\0'}]){
    expect(()=>requestBody('updateSupervisorConfig',{...input,...change})).toThrow()
  }
})

it('restricts Docker controls and logs to a single full container ID',()=>{
  const id='1'.repeat(64)
  for(const action of ['start','stop','restart']){
    const data=requestBody('dockerContainerAction',{id,action,extra:true})
    expect(JSON.parse(data).input).toEqual({id,action})
    expect(managedTerminalScript('dockerContainerAction',{id,action})).toContain(data)
  }
  for(const bad of ['-a','all',id.slice(0,12),id+'x']){
    expect(()=>requestBody('dockerContainerAction',{id:bad,action:'start'})).toThrow()
    expect(()=>requestBody('logs',{id:bad,lines:100})).toThrow()
  }
  expect(()=>requestBody('dockerContainerAction',{id,action:'remove'})).toThrow()
  expect(()=>requestBody('logs',{id,lines:500})).toThrow()
  expect(JSON.parse(requestBody('logs',{id,lines:100,token:'local'})).input).toEqual({id,lines:100})
})

it('only sends a single named Supervisor instance and a supported action or stream',()=>{
  const process='jobs:worker_02'
  const action={process,action:'restart'},logs={process,stream:'stdout'}
  expect(JSON.parse(requestBody('supervisorProcessAction',action)).input).toEqual(action)
  expect(JSON.parse(requestBody('supervisorLog',logs)).input).toEqual(logs)
  expect(JSON.parse(requestBody('supervisorLog',{...logs,logFile:'/tmp/ignore'})).input).toEqual(logs)
  expect(managedTerminalScript('supervisorLog',logs)).toContain(requestBody('supervisorLog',logs))
  for(const invalid of ['all','jobs:*','jobs:','one two','-f','x\n','a:b:c','']){
    expect(()=>requestBody('supervisorProcessAction',{...action,process:invalid})).toThrow()
    expect(()=>requestBody('supervisorLog',{...logs,process:invalid})).toThrow()
  }
  expect(()=>requestBody('supervisorProcessAction',{process,action:'reload'})).toThrow()
  expect(()=>requestBody('supervisorLog',{process,stream:'other'})).toThrow()
})

it('allows only Supervisor to reload managed program configurations',()=>{
  const input={product:'supervisor',action:'reload'}
  expect(JSON.parse(requestBody('serviceAction',input))).toEqual({kind:'serviceAction',input})
  expect(()=>requestBody('serviceAction',{...input,product:'docker'})).toThrow('未知服务操作')
})

it('sends only validated Supervisor text and the optional overwrite revision',()=>{
  const kind='writeSupervisorConfig'
  const text=program+'; config\n; TD_OPERATION_INPUT\n'
  const body=requestBody(kind,{text,path:'/tmp/ignored',overwrite:true})
  expect(JSON.parse(body)).toEqual({kind,input:{text}})
  for(const filename of ['10-api','api.v2.conf','代理_01.ini']){
    expect(JSON.parse(requestBody(kind,{text,filename})).input).toEqual({text,filename})
  }
  for(const filename of ['../api','/tmp/test.conf','x\\y','a.ini.conf','bad\n','a'.repeat(251),false]){
    expect(()=>requestBody(kind,{text,filename})).toThrow()
  }
  expect(managedTerminalScript(kind,{text})).toContain("\n"+body+"\nTD_OPERATION_INPUT\n")
  expect(()=>requestBody(kind,{text:supervisorTemplate})).toThrow('程序名称')
  expect(()=>requestBody(kind,{text:program,revision:'invalid'})).toThrow('确认覆盖')
})

it('combines manual startup and production limits with process and timezone settings',()=>{
  const edited=program.replace('program:pingpong','program:app-proxy')
    .replace('/opt/pingpong/pingpong -listen 127.0.0.1:8080','/opt/app/current/proxy -config /opt/app/conf.yaml')
  const {file}=previewSupervisorConfig(edited)
  expect(file?.filename).toBe('app-proxy.conf')
  for(const line of ['command=/opt/app/current/proxy -config /opt/app/conf.yaml','autostart=false','autorestart=false',
    'startsecs=10','startretries=0','numprocs=1','priority=999','umask=027','stopsignal=TERM','stopwaitsecs=60',
    'stopasgroup=true','killasgroup=true','redirect_stderr=true','stdout_logfile_maxbytes=20MB',
    'stdout_logfile_backups=5','environment=TZ="Asia/Shanghai"']){
    expect(file?.text.split('\n')).toContain(line)
  }
})

it.each(['command','directory','user','stdout_logfile'])('requires an active, nonempty %s setting',key=>{
  const line=program.split('\n').find(line=>line.startsWith(key+'='))!
  for(const replacement of ['', '; '+line, key+'=  ',key+'= ; blank',key+'={{未填写}}',line+'\n'+line]){
    expect(previewSupervisorConfig(program.replace(line,replacement)).file).toBeUndefined()
  }
})

it.each([
  ['[program:pingpong]','[program:../foo]'], ['[program:pingpong]','[program:]'],
  ['[program:pingpong]',''],['/opt/pingpong/pingpong','bin/server'],['/opt/pingpong/pingpong','/opt/../bin/server'],
  ['user=devops','user=devops\nuser=root'],['directory=/opt/pingpong','directory=../bin'],
  ['/var/log/supervisor/pingpong.log','log/foo.log'],['TZ="Asia/Shanghai"','TZ="{{时区}}"'],
  ['startsecs=10','[program:second]'],['startsecs=10','broken']
])('rejects incomplete Supervisor edits to %s', (from,to)=>{
  expect(previewSupervisorConfig(program.replace(from,to)).file).toBeUndefined()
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

it('renders deployable templates for each site and listener combination',()=>{
  for(const mode of ['http','redirect','https','both'] as const)for(const type of ['static','proxy'] as const){
    const template=nginxTemplate(mode,type)
    expect(inspectSite(template).issues.every(i=>i.placeholder)).toBe(true)
    const text=template.replaceAll('{{站点域名}}','shop.test').replace('{{证书链路径}}','/ssl/fullchain.pem')
      .replace('{{私钥路径}}','/ssl/key.pem').replace('{{站点目录}}','/srv/www').replace('{{后端地址}}','http://127.0.0.1:8080')
    expect(inspectSite(text)).toMatchObject({domain:'shop.test',issues:[]})
    expect(text.includes('return 301 https://shop.test$request_uri;')).toBe(mode==='redirect')
    expect(text.includes('listen 443 ssl;')).toBe(mode!=='http')
    expect(text.includes('proxy_pass http://127.0.0.1:8080;')).toBe(type==='proxy')
    expect(text.includes('try_files $uri')).toBe(type==='static')
    const path='/etc/nginx/conf.d/site.conf'
    expect(()=>requestBody('nginxSiteWrite',{path,text:template})).toThrow()
    expect(()=>requestBody('nginxSiteWrite',{path:'/etc/nginx/conf.d/../site.conf',text})).toThrow()
    expect(JSON.parse(requestBody('nginxSiteWrite',{path,text})).input).toEqual({path,text})
  }
  expect(variableError('后端地址','http://example;')).toBeTruthy()
  expect(variableError('证书链路径','../key')).toBeTruthy()
  expect(variableError('站点域名','shop.test')).toBe('')
})
