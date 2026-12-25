import type { Client, ClientChannel } from 'ssh2'
import { databaseCompose, isDockerDatabase, type DatabaseAction, type DockerDatabase } from '../shared/dockerDatabase'
import databaseScript from './docker-database.py?raw'
import officialSources from './official-software.py?raw'
import { softwareNames, type SoftwareCatalog, type SoftwareId, type SoftwareSelection, type SoftwareInventory, type SoftwareRemoval } from '../shared/software'

type NativeProduct = Exclude<SoftwareId,DockerDatabase>
const primaryPackages: Record<NativeProduct|'systemd',RegExp> = {
  docker: /^(docker-ce|docker\.io|moby-engine)$/, nginx: /^nginx$/,
  supervisor: /^supervisor$/, systemd: /^systemd$/
}
const composePackages = ['docker-compose-plugin','docker-compose-v2','docker-compose']

export function softwareProduct(input:unknown): NativeProduct|'systemd' {
  const product=(input as {product?:unknown}|null)?.product
  if(product==='systemd')return product
  if(typeof product!=='string'||!Object.hasOwn(softwareNames,product))throw new Error('请选择目录内的软件')
  if(isDockerDatabase(product))throw new Error('此软件仅支持 Docker 部署')
  return product as NativeProduct
}

export function reviewedInstall(selection:SoftwareSelection,current:SoftwareCatalog) {
  const product=softwareProduct(selection)
  const chosen=selection.choice
  const row=current.choices.find(r=>r.name===chosen?.name&&r.version===chosen.version)
  if(!row||current.manager!==selection.manager||!['apt','dnf'].includes(current.manager)
    ||row.action!==chosen.action||row.action==='same'
    ||JSON.stringify(row.packages)!==JSON.stringify(chosen.packages))
    throw new Error('软件包状态或版本已变化，请刷新后重新确认')
  if(product==='systemd' && row.action!=='install')throw new Error('systemd 已安装，请刷新服务状态')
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

export function officialInstallScript(plan:ReturnType<typeof reviewedInstall>) {
  const data=JSON.stringify(plan)
  return officialSources+'\nimport json\ntry:\n    install_official(**json.loads('+JSON.stringify(data)+'))\nexcept Exception as exc:\n    raise SystemExit(str(exc))\n'
}

// A direct root login can run the noninteractive package transaction without
// typing into the user's PTY. The exec channel supplies the actual exit status.
export function runRootInstall(client:Client, script:string, signal:AbortSignal, output:(text:string)=>void,label='软件安装') {
  signal.throwIfAborted()
  return new Promise<void>((resolve,reject)=>{
    let channel:ClientChannel|undefined, settled=false
    const finish=(error?:Error)=>{
      if(settled)return
      settled=true
      clearTimeout(timer)
      signal.removeEventListener('abort',cancel)
      client.off('close',disconnected)
      if(error)reject(error);else resolve()
    }
    const stop=(message:string)=>{
      finish(new Error(message))
      channel?.destroy()
    }
    const cancel=()=>stop(label+'回执中断，请刷新确认状态')
    const disconnected=()=>finish(new Error('SSH 连接中断，请刷新确认软件状态'))
    const timer=setTimeout(()=>stop(label+'超时，请刷新确认状态'),30*60*1000)
    client.once('close',disconnected)
    signal.addEventListener('abort',cancel,{once:true})
    client.exec('exec /usr/bin/python3 -I -u - 2>&1',(error,stream)=>{
      if(error){finish(new Error('SSH 服务器未能打开'+label+'通道'));return}
      channel=stream
      stream.once('error',disconnected)
      if(settled){stream.destroy();return}
      stream.setEncoding('utf8')
      stream.on('data',(text:string)=>{if(!settled)output(text)})
      stream.stderr.resume()
      stream.once('close',(code:number|null)=>finish(code===0?undefined:new Error(
        typeof code==='number'?label+'失败（退出码 '+code+'）'+(label==='软件安装'?'，请查看安装输出':'，请刷新确认状态'):'未收到'+label+'退出状态，请刷新确认状态')))
      stream.end(script)
    })
  })
}

export function databaseActionScript(input:DatabaseAction) {
  if (!isDockerDatabase(input?.product)) throw new Error('请选择支持 Docker 部署的数据库')
  let config=''
  if (input.action==='deploy') config=databaseCompose(input.product,input.port,input.tag).text
  else if (input.action!=='remove' || typeof input.containerId!=='string' || !/^[a-f0-9]{64}$/.test(input.containerId) || input.containerId.length!==64)
    throw new Error('请刷新后重新选择要移除的容器')
  const args=[input.product, input.action, config, input.action==='remove'?input.containerId:'']
  return databaseScript+'\nmanage_database(*'+JSON.stringify(args)+')\n'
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
  if(product==='systemd')throw new Error('systemd 仅支持安装')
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
