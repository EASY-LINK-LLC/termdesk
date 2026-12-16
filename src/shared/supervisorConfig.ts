export const supervisorTemplate = `[program:{{程序名称}}]
command={{启动命令}}
directory={{工作目录}}
user={{运行用户}}

; 启动配置
autostart=false
autorestart=false
startsecs=10
startretries=0

; 进程配置
numprocs=1
priority=999
umask=027

; 停止配置
stopsignal=TERM
stopwaitsecs=60
stopasgroup=true
killasgroup=true

; 日志配置
redirect_stderr=true
stdout_logfile={{日志文件路径}}
stdout_logfile_maxbytes=20MB
stdout_logfile_backups=5

; 环境变量
environment=TZ="Asia/Shanghai"
`

const required = {
  command:'启动命令（绝对路径，可带参数）',
  directory:'工作目录',
  user:'运行用户',
  stdout_logfile:'日志文件路径'
}

export interface ConfigIssue {
  line: number
  message: string
  placeholder?: boolean
}
// The host's [include] rule supplies the suffix, even when a filename is pasted.
export function supervisorFilenameError(filename:unknown):string {
  if(filename===undefined || filename==='')return ''
  if(typeof filename!=='string' || !/^[A-Za-z0-9_\u4e00-\u9fff][A-Za-z0-9_.\u4e00-\u9fff-]*$/.test(filename) || filename.includes('..'))
    return '请填写文件名，不含路径、空格或连续的点'
  const stem=filename.replace(/\.(conf|ini)$/i,'')
  if(stem.endsWith('.') || /\.(conf|ini)$/i.test(stem))return '请去掉多余的点或扩展名'
  return new TextEncoder().encode(stem).length>250 ? '文件名过长，请缩短至 250 字节以内' : ''
}

interface SupervisorPreview {
  filename?: string
  issues: ConfigIssue[]
  file?: { filename:string; text:string }
}

// Validate the editable program block without reformatting the user's INI.
export function previewSupervisorConfig(text:string):SupervisorPreview {
  const issues:ConfigIssue[]=[]
  const keys=new Set<string>()
  let section=0, filename:string|undefined
  const lines=text.split(/\r?\n/)
  for(const [index,raw] of lines.entries()){
    const line=index+1
    const entry=raw.trim().replace(/[ \t]+[;#].*$/,'').trimEnd()
    if(!entry || /^[;#]/.test(entry))continue
    const issue=(message:string)=>issues.push({line,message})
    if(/[\0\r]/.test(raw)){issue('请移除无效控制字符');continue}
    const placeholderIssue=(message:string)=>{
      const rest=entry.replace(/\{\{\s*[^{}\s][^{}]*\}\}|\$\{\s*[^{}\s][^{}]*\}/g,'')
      issues.push({line,message,placeholder:rest!==entry && !/\{\{|\}\}|\$\{/.test(rest)})
    }
    const placeholder=entry.match(/\{\{([^{}]*)\}\}/)
    if(entry.startsWith('[')){
      if(section){issue('每个文件只配置一个程序');continue}
      section=line
      const name=entry.match(/^\[program:([^\]]*)\]$/)?.[1]
      if(name===undefined)issue('请使用 [program:程序名称] 格式')
      else if(placeholder || name.includes('${'))placeholderIssue('请填写程序名称')
      else if(!name.trim())issue('请填写程序名称')
      else if(!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(name))issue('程序名称须以字母或数字开头，最多 64 位，可含下划线和短横线')
      else filename=name+'.conf'
      continue
    }
    if(!section){issue('请先填写 [program:程序名称]');continue}
    const pair=entry.match(/^([a-zA-Z_][a-zA-Z0-9_]*)\s*=\s*(.*)$/)
    if(!pair){issue('请使用 参数名=值 格式');continue}
    const [,key,value]=pair
    if(keys.has(key)){issue(key+' 重复配置');continue}
    keys.add(key)
    const label=Object.hasOwn(required,key)?required[key as keyof typeof required]:undefined
    if(placeholder || /\{\{|\}\}|\$\{/.test(value)){
      placeholderIssue('请填写'+(label||placeholder?.[1]||key))
    }else if(label && (!value || /^(?:[;#]|""$|''$)/.test(value))){
      issue('请填写'+label)
    }else if(key==='command'){
      const match=value.match(/^(?:([^\s'"]+)|"([^"]+)"|'([^']+)')(?:\s|$)/)
      const executable=match?.[1]??match?.[2]??match?.[3]
      if(!executable?.startsWith('/') || executable.endsWith('/') || executable.split('/').includes('..'))
        issue('启动命令须以可执行文件的绝对路径开头，可在后面添加参数')
    }else if(key==='user' && !/^[a-zA-Z_][a-zA-Z0-9_.-]*\$?$|^\d+$/.test(value)){
      issue('请输入运行用户或 UID')
    }else if(key==='directory'||key==='stdout_logfile'){
      if(!value.startsWith('/') || value.split('/').includes('..') || (key==='stdout_logfile' && value.endsWith('/')))
        issue(label+'须为绝对路径')
    }
  }
  if(!section)issues.push({line:1,message:'请填写 [program:程序名称]'})
  for(const [key,label] of Object.entries(required)){
    if(!keys.has(key))issues.push({line:0,message:'缺少'+label+'（'+key+'）'})
  }
  issues.sort((a,b)=>Number(!!a.placeholder)-Number(!!b.placeholder))
  return {filename,issues,file:filename && !issues.length ? {filename,text} : undefined}
}
