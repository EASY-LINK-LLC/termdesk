import {buildWindowsHost} from './windows.mjs'
import {buildLogin} from '../portal/build.mjs'
// Build-time only. The app launches Go and fixed native helpers.
import {readdirSync, cpSync, mkdirSync} from 'node:fs'
import {dirname, join, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {createRequire} from 'node:module'
const here=dirname(fileURLToPath(import.meta.url))
const project=resolve(here,'../../..')
const require=createRequire(import.meta.url)
export async function buildService(target,res){
  const mac=target==='darwin'
  const copy=(name,to=name)=>cpSync(join(project,name),join(res,to),{recursive:true})
  mkdirSync(res,{recursive:true})
  buildLogin(mac,join(res,'portal'))
  copy('native/resources/'+(mac?'darwin-arm64':'win32-x64'),'security')
  copy('native/fido2/credentials.py','fido2/credentials.py')
  copy('prototypes/rdp/file-plugin/TermDeskFiles.exe','rdp/TermDeskFiles.exe')
  copy('native/rdp-gateway/TermDeskGateway.exe','rdp/gateway/TermDeskGateway.exe')
  for(const name of readdirSync(join(project,'native/rdp-gateway'))){
    if(/-LICENSE$|^LICENSE-|\.ps1$/.test(name))copy('native/rdp-gateway/'+name,'rdp/gateway/'+name)
  }
  if(mac){
    for(const name of ['termdesk-freerdp','lib','FreeRDP-LICENSE','OpenSSL-LICENSE']){
      copy('prototypes/rdp/native/macos/out/'+name,'rdp/'+name)
    }
  }else{
    buildWindowsHost(join(res,'rdp/termdesk-rdp-host.exe'))
    copy('native/fido2/windows_reader.py','fido2/windows_reader.py')
    await require('../../../scripts/pack-windows-fido.cjs')({
      electronPlatformName:'win32',appOutDir:dirname(res),wailsPreview:true
    })
  }
}
