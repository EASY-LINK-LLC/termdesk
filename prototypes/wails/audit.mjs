// Run during packaging and on unpacked payloads. No audit code is shipped.
import {readdirSync,lstatSync,existsSync} from 'node:fs'
import {join,resolve,relative} from 'node:path'
import {fileURLToPath} from 'node:url'
import {verifyWindowsExe} from './windows-resources.mjs'
export function audit(root){
  const windows=existsSync(join(root,'TermDesk.exe'))
  const app=windows?root:join(root,'TermDesk Wails.app','Contents')
  const exe=join(app,windows?'TermDesk.exe':'MacOS/TermDeskWails')
  const res=join(app,windows?'resources':'Resources')
  const helpers=windows?['portal/login.exe','security/termdesk-security.exe','rdp/termdesk-rdp-host.exe','fido2/termdesk-yubikey.exe']:['portal/login','security/termdesk-security','rdp/termdesk-freerdp']
  for(const file of [exe,...helpers.map(f=>join(res,f))]){
    if(!lstatSync(file).isFile())throw Error('Missing helper '+file)
  }
  if(windows)verifyWindowsExe(exe)
  let bytes=0,files=0
  const visit=dir=>{
    for(const name of readdirSync(dir)){
      const path=join(dir,name)
      if(/^(?:node(?:js)?(?:\.exe)?|node_modules|npm|electron(?:\.exe| framework.*)?|app\.asar.*|libnode.*|node\.dll)$|\.(?:node|[cm]?js|asar)$/i.test(name))
        throw Error('Unexpected runtime file '+relative(root,path))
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
