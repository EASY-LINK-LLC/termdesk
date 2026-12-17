// Transitional backend for the real Wails desktop. Compile the production
// handlers from source without reading Electron's mutable out/ directory.
import {build} from 'esbuild'
import {createHash} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {existsSync, readFileSync, writeFileSync, mkdirSync, cpSync, readdirSync, chmodSync} from 'node:fs'
import {dirname, join, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {createRequire} from 'node:module'

const here=dirname(fileURLToPath(import.meta.url))
const project=resolve(here,'../../..')
const require=createRequire(import.meta.url)
const version='24.24.0'
const checksums={
  darwin:'a729e07b7a04780eaf657544ab0a6d6c25a64a06f835cbc4caf50d9fe4126e14',
  win32:'97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc'
}

function runtime(target,res) {
  const mac=target==='darwin'
  const base='node-v'+version+(mac?'-darwin-arm64':'-win-x64')
  const name=base+(mac?'.tar.gz':'.zip')
  const cache=join(project,'release/wails/runtime-cache')
  const file=join(cache,name)
  mkdirSync(cache,{recursive:true})
  if(!existsSync(file))execFileSync('curl',['-fsSL','--retry','2','https://nodejs.org/dist/v'+version+'/'+name,'-o',file])
  if(createHash('sha256').update(readFileSync(file)).digest('hex')!==checksums[target])throw Error('Node 运行时校验失败')
  const dir=join(res,'runtime')
  mkdirSync(dir,{recursive:true})
  const exe=mac?'node':'node.exe'
  const binary=mac?'bin/node':exe
  const extract=member=>execFileSync('tar',['-xOf',file,base+'/'+member],{maxBuffer:180*1024*1024})
  writeFileSync(join(dir,exe),extract(binary),{mode:0o755})
  if(mac)chmodSync(join(dir,exe),0o755)
  writeFileSync(join(dir,'LICENSE'),extract('LICENSE'))
}

// Match the production Node dependencies, including the patched JS-only ssh2.
// No Chromium, Electron, user workspace, tests or development files are copied.
function modules(target,res){
  const prebuild=target==='darwin'?'darwin-x64+arm64':'win32-x64'
  const installed=new Map()
  function install(name,from){
    let dir=dirname(require.resolve(name,{paths:[from]}))
    while(!existsSync(join(dir,'package.json'))){
      if(dirname(dir)===dir)throw Error('Missing package '+name)
      dir=dirname(dir)
    }
    const pkg=JSON.parse(readFileSync(join(dir,'package.json'),'utf8'))
    if(installed.has(name)){
      if(installed.get(name)!==pkg.version)throw Error('Conflicting runtime package '+name)
      return
    }
    installed.set(name,pkg.version)
    cpSync(dir,join(res,'node_modules',name),{recursive:true,filter:file=>{
      const rel=file.slice(dir.length+1).replaceAll('\\','/')
      return !/^(node_modules|tests?|examples?|build)\//.test(rel+'/') &&
        !rel.startsWith('lib/protocol/crypto/build') && !rel.endsWith('.map') &&
        (!rel.startsWith('prebuilds/') || rel.startsWith('prebuilds/'+prebuild))
    }})
    for(const dep of Object.keys(pkg.dependencies||{}))install(dep,dir)
  }
  for(const name of Object.keys(require('../../../package.json').dependencies))install(name,project)
}

export async function buildService(target,res){
  const mac=target==='darwin'
  const copy=(name,to=name)=>cpSync(join(project,name),join(res,to),{recursive:true})
  execFileSync(process.execPath,[join(project,'scripts/prepare-ssh2.mjs')],{cwd:project})
  runtime(target,res)
  modules(target,res)
  copy('prototypes/wails/service/desktop.cjs','node_modules/electron/index.js')
  copy('prototypes/wails/service/ssh-client.cjs','out/main/ssh-client.cjs')
  copy('native/resources/'+(mac?'darwin-arm64':'win32-x64'),'security')
  copy('native/fido2/credentials.py','fido2/credentials.py')
  copy('prototypes/rdp/file-plugin/TermDeskFiles.exe','rdp/TermDeskFiles.exe')
  copy('native/rdp-gateway/TermDeskGateway.exe','rdp/gateway/TermDeskGateway.exe')
  for(const name of readdirSync(join(project,'native/rdp-gateway'))){
    if(/-LICENSE$|^LICENSE-|\.ps1$/.test(name))copy('native/rdp-gateway/'+name,'rdp/gateway/'+name)
  }
  if(mac){
    for(const name of ['termdesk-freerdp','pasteboard.node','lib','FreeRDP-LICENSE','OpenSSL-LICENSE']){
      copy('prototypes/rdp/native/macos/out/'+name,'rdp/'+name)
    }
  }else{
    copy('prototypes/rdp/native/windows/out/termdesk-rdp-host.exe','rdp/termdesk-rdp-host.exe')
    copy('native/fido2/windows_reader.py','fido2/windows_reader.py')
    await require('../../../scripts/pack-windows-fido.cjs')({
      electronPlatformName:'win32',appOutDir:dirname(res),wailsPreview:true
    })
    copy('prototypes/wails/service/relay.cjs','out/main/relay.cjs')
  }
  for(const name of readdirSync(join(project,'prototypes/rdp'))){
    if(name.endsWith('.cjs')&&!['main.cjs','preload.cjs'].includes(name))copy('prototypes/rdp/'+name)
  }
  if(!mac)copy('prototypes/wails/service/inline-controls.cjs','prototypes/rdp/controls-window.cjs')
  await build({
    absWorkingDir:project,entryPoints:['src/main/index.ts'],bundle:true,platform:'node',target:'node24',
    format:'esm',packages:'external',outfile:join(res,'out/main/index.mjs'),
    banner:{js:"const __dirname=import.meta.dirname;"},
    define:{__VMRACK_DEV__:'false'},
    plugins:[{name:'termdesk-service',setup(builder){
      // Only normal workspace sessions opt into Go. Gateways and migration
      // checks retain their independently pinned authentication flows.
      builder.onResolve({filter:/^ssh2$/},args=>
        /[\\/]ssh\.ts$/.test(args.importer)?{path:'./ssh-client.cjs',external:true}:undefined)
      if(!mac)builder.onResolve({filter:/^node:child_process$/},args=>
        args.importer.endsWith('/fido.ts')||args.importer.endsWith('\\fido.ts')?{path:'./relay.cjs',external:true}:undefined)
      builder.onResolve({filter:/\?(raw|asset)$/},args=>({path:resolve(args.resolveDir,args.path.split('?')[0]),namespace:'resource'}))
      builder.onLoad({filter:/.*/,namespace:'resource'},args=>({contents:readFileSync(args.path,'utf8'),loader:'text'}))
    }}]
  })
}
