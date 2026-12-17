// Run during packaging and on unpacked payloads. No audit code is shipped.
import {readdirSync,lstatSync,existsSync,readFileSync} from 'node:fs'
import {join,resolve,relative} from 'node:path'
import {fileURLToPath} from 'node:url'
import {verifyWindowsExe} from './windows-resources.mjs'
export function audit(root,{testing=false,version}={}){
  const windows=existsSync(join(root,'TermDesk.exe'))
  const app=windows?root:join(root,'TermDesk.app','Contents')
  const exe=join(app,windows?'TermDesk.exe':'MacOS/TermDesk')
  const res=join(app,windows?'resources':'Resources')
  const helpers=windows?['portal/login.exe','security/termdesk-security.exe','rdp/termdesk-rdp-host.exe','fido2/termdesk-yubikey.exe']:['portal/login','security/termdesk-security','rdp/termdesk-freerdp']
  for(const file of [exe,...helpers.map(f=>join(res,f))]){
    if(!lstatSync(file).isFile())throw Error('Missing helper '+file)
  }
  if(windows)verifyWindowsExe(exe,version)
  const binary=readFileSync(exe)
  for(const marker of ['main.Desktop.Invoke','desktop:ready','SourceCodeVF-Italic','SourceCodeVF-Upright','licenses/renderer.md','licenses/source-code-pro.txt',version?.split('.').slice(0,3).join('.')]){
    if(marker&&!binary.includes(marker))throw Error('Missing application resource '+marker)
  }
  if(!testing){
    for(const marker of ['lab.invalid','TermDesk Lab','lab:finish','Desktop check stage=','TERMDESK_CHECK_COMPACT','com.laya.termdesk.wailspreview','TermDesk Wails']){
      if(binary.includes(marker))throw Error('Test code found in production application: '+marker)
    }
  }
  let bytes=0,files=0
  const visit=dir=>{
    for(const name of readdirSync(dir)){
      const path=join(dir,name)
      if(/^(?:node(?:js)?(?:\.exe)?|node_modules|npm|electron(?:\.exe| framework.*)?|app\.asar.*|libnode.*|node\.dll)$|\.(?:node|[cm]?js|asar)$/i.test(name))
        throw Error('Unexpected runtime file '+relative(root,path))
      if(/^(?:\.env(?:\..*)?|termdesk\.db(?:-.*)?|id_rsa|id_ed25519)$|\.(?:pfx|p12|key|ppk|db|sqlite|log|map)$/i.test(name))
        throw Error('Unexpected data file '+relative(root,path))
      const stat=lstatSync(path)
      if(stat.isDirectory())visit(path)
      if(stat.isFile()){files++;bytes+=stat.size}
    }
  }
  visit(root)
  console.log(JSON.stringify({root,files,bytes,executableBytes:lstatSync(exe).size}))
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  if(process.argv.length<3)throw Error('Pass one or more unpacked platform directories')
  for(const dir of process.argv.slice(2))audit(dir)
}
