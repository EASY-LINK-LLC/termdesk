import type { SoftwareId } from './software'

export const configFields = {
  docker: {label:'单个日志文件上限（MiB）',value:'10'},
  nginx: {label:'监听端口',value:'8080'},
  mysql: {label:'监听端口',value:'3306'},
  postgresql: {label:'监听端口',value:'5432'},
  redis: {label:'监听端口',value:'6379'},
  supervisor: {label:'程序名称',value:'worker'}
} as const

export function generateSoftwareConfig(product:SoftwareId,value:string,executable=''){
  if(product==='supervisor'){
    if(!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(value)||/[\r\n]/.test(value))throw new Error('程序名称可使用字母、数字、下划线和短横线')
    if(!/^\/(?:[a-zA-Z0-9._+-]+\/)*[a-zA-Z0-9._+-]+$/.test(executable)||/[\r\n]/.test(executable)||executable.split('/').includes('..'))
      throw new Error('请输入程序的绝对路径，例如 /usr/local/bin/worker')
    return {filename:value+'.conf',text:['[program:'+value+']','command='+executable,'autostart=false','autorestart=unexpected','redirect_stderr=true',''].join('\n')}
  }
  const number=Number(value)
  if(!/^\d+$/.test(value)||!Number.isSafeInteger(number)||number<1||number>(product==='docker'?1024:65535))
    throw new Error(product==='docker'?'请输入 1 至 1024 MiB':'请输入 1 至 65535 的端口')
  switch(product){
    case 'docker': return {filename:'daemon.json',text:JSON.stringify({'log-driver':'json-file','log-opts':{'max-size':number+'m','max-file':'3'}},null,2)+'\n'}
    case 'nginx': return {filename:'site.conf',text:['server {','    listen 127.0.0.1:'+number+';','    server_name localhost;','    root /usr/share/nginx/html;','    index index.html;','}',''].join('\n')}
    case 'mysql': return {filename:'termdesk.cnf',text:'[mysqld]\nbind-address = 127.0.0.1\nport = '+number+'\n'}
    case 'postgresql': return {filename:'termdesk.conf',text:"listen_addresses = 'localhost'\nport = "+number+'\n'}
    case 'redis': return {filename:'termdesk-redis.conf',text:'bind 127.0.0.1\nprotected-mode yes\nport '+number+'\n'}
  }
}
