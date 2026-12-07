import { createHash, randomUUID } from 'node:crypto'
import type { Client, ClientChannel } from 'ssh2'
import { execute } from './linuxAccount'
import officialSources from './official-software.py?raw'
import { softwareNames, type SoftwareCatalog, type SoftwareId, type SoftwareSelection, type SoftwareInventory, type SoftwareRemoval } from '../shared/software'

const primaryPackages: Record<SoftwareId,RegExp> = {
  docker: /^(docker-ce|docker\.io|moby-engine)$/, nginx: /^nginx$/,
  mysql: /^(mysql-server|mysql-community-server)$/, postgresql: /^(postgresql-\d+|postgresql(?:\d+)?-server)$/,
  redis: /^(redis-server|redis)$/, supervisor: /^supervisor$/
}
const composePackages = ['docker-compose-plugin','docker-compose-v2','docker-compose']

export function softwareProduct(input:unknown): SoftwareId {
  const product=(input as {product?:unknown}|null)?.product
  if(typeof product!=='string'||!Object.hasOwn(softwareNames,product))throw new Error('请选择目录内的软件')
  return product as SoftwareId
}

export function reviewedInstall(selection:SoftwareSelection,current:SoftwareCatalog) {
  const product=softwareProduct(selection)
  const chosen=selection.choice
  const row=current.choices.find(r=>r.name===chosen?.name&&r.version===chosen.version)
  if(!row||current.manager!==selection.manager||!['apt','dnf'].includes(current.manager)
    ||row.action!==chosen.action||row.action==='same'
    ||JSON.stringify(row.packages)!==JSON.stringify(chosen.packages))
    throw new Error('软件包状态或版本已变化，请刷新后重新确认')
  const specs=Object.entries(row.packages)
  if(/[^a-z0-9.-]/.test(row.name)||!primaryPackages[product].test(row.name)||row.packages[row.name]!==row.version
    ||(product==='docker'&&!composePackages.some(n=>Object.hasOwn(row.packages,n))))
    throw new Error('软件源返回了无效的软件组合')
  for(const [name,version] of specs){
    if(name!==row.name&&!(product==='docker'&&(composePackages.includes(name)||name==='docker-ce-cli')))
      throw new Error('软件包不在所选软件的安装范围内')
    if(typeof version!=='string'||!version||version.length>200||/[^A-Za-z0-9:.+~_^-]/.test(version))
      throw new Error('软件源返回的版本格式无效')
  }
  return {product,manager:current.manager,packages:row.packages,downgrade:row.action==='downgrade'}
}

export async function submitOfficialInstall(client:Client, plan:ReturnType<typeof reviewedInstall>,
  submit:(command:string)=>Promise<void>) {
  const data=JSON.stringify(plan)
  const script=officialSources+'\nimport json\ntry:\n    install_official(**json.loads('+JSON.stringify(data)+'))\nexcept Exception as exc:\n    raise SystemExit(str(exc))\n'
  const bytes=Buffer.byteLength(script)
  const hash=createHash('sha256').update(script).digest('hex')
  const staged=await execute(client,'umask 077; f=$(mktemp /tmp/termdesk-software.XXXXXXXXXXXX) || exit 1; cat > "$f" && printf "%s" "$f" || { rm -f -- "$f"; exit 1; }',Buffer.from(script))
  if(staged.code||!/^\/tmp\/termdesk-software\.[A-Za-z0-9]{12}$/.test(staged.output))throw new Error('无法准备官方源安装程序')
  const file=staged.output
  // Read once into memory and verify exactly those bytes before running with administrator privileges.
  const loader=[
    'import os,sys,hashlib,stat',
    'p=sys.argv[1]',
    'f=os.fdopen(os.open(p,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK),"rb")',
    'stat.S_ISREG(os.fstat(f.fileno()).st_mode) or sys.exit("安装程序不是普通文件")',
    'b=f.read('+String(bytes+1)+')',
    'f.close()', 'os.unlink(p)',
    'hashlib.sha256(b).hexdigest()=="'+hash+'" or sys.exit("安装程序校验失败")',
    'exec(compile(b,"<TermDesk>","exec"))'
  ].join(';')
  try{await submit("/usr/bin/python3 -I -c '"+loader+"' "+file)}
  catch(e){await execute(client,'rm -f -- '+file,Buffer.alloc(0)).catch(()=>{});throw e}
}

export function waitForInstall(channel:ClientChannel,command:string,write:(line:string)=>void,signal:AbortSignal) {
  signal.throwIfAborted()
  const marker='TD_INSTALL_'+randomUUID().replaceAll('-','')
  const shell=command+'; printf "\\n%s:%d\\n" '+marker+' "$?"'
  const status=new RegExp('[\\r\\n]'+marker+':(\\d{1,3})\\r?\\n')
  return new Promise<void>((resolve,reject)=>{
    let tail=''
    const finish=(error?:Error)=>{
      clearTimeout(timer)
      channel.off('data',read);channel.off('close',closed);channel.off('error',closed)
      signal.removeEventListener('abort',closed)
      if(error)reject(error);else resolve()
    }
    const closed=()=>finish(new Error('安装回执中断，请在终端核对安装结果'))
    const read=(chunk:Buffer)=>{
      const text=tail+chunk.toString('latin1')
      const result=status.exec(text)
      if(result){finish(result[1]==='0'?undefined:new Error('软件安装失败，请查看终端中的包管理器输出'));return}
      tail=text.slice(-100)
    }
    const timer=setTimeout(closed,30*60*1000)
    channel.on('data',read);channel.once('close',closed);channel.once('error',closed)
    signal.addEventListener('abort',closed,{once:true})
    try{write("/bin/sh -c '"+shell.replaceAll("'","'\\''")+"'")}
    catch(e){finish(e instanceof Error?e:new Error('无法提交安装'))}
  })
}

export const managedPackages: Record<SoftwareId,string> = {
  docker: 'docker-ce|docker[.]io|moby-engine|docker-ce-cli|docker-cli|docker-compose(?:-plugin|-v2)?',
  nginx: 'nginx(?:-core|-full|-light|-extras)?',
  mysql: 'mysql-(?:community-)?server(?:-core)?(?:-[0-9]+[.][0-9]+)?',
  postgresql: 'postgresql|postgresql-[0-9]+|postgresql(?:[0-9]+)?-server',
  redis: 'redis(?:-server)?', supervisor: 'supervisor'
}

export function removeCommand(selection:SoftwareRemoval, current:SoftwareInventory) {
  const product=softwareProduct(selection)
  const entries=Object.entries(selection.packages??{})
  if(!entries.length||selection.manager!==current.manager||!['apt','dnf'].includes(current.manager))
    throw new Error('请选择已安装的软件包')
  const allowed=new RegExp('^(?:'+managedPackages[product]+')$')
  const names=entries.map(([name,version])=>{
    if(/[^a-z0-9.-]/.test(name)||!allowed.test(name)||typeof version!=='string'
      ||!Object.hasOwn(current.products[product],name)||current.products[product][name]!==version)
      throw new Error('已安装的软件包发生变化，请刷新后重新确认')
    return "'"+name+"'"
  })
  const command=current.manager==='apt'
    ? '/usr/bin/apt-get -o APT::Get::AutomaticRemove=false -o APT::Get::Assume-Yes=false remove'
    : '/usr/bin/dnf --setopt=clean_requirements_on_remove=False --setopt=assumeyes=False remove'
  return command+' '+names.join(' ')
}
