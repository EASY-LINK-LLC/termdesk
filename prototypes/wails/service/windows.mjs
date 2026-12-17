import {execFileSync} from 'node:child_process'
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname,join,resolve} from 'node:path'
import {fileURLToPath} from 'node:url'

// Keep the original helper and Electron build untouched. Compile a private
// host with the extra Wails window geometry callback in its bounds handler.
export function buildWindowsHost(output){
 const here=dirname(fileURLToPath(import.meta.url))
 const native=resolve(here,'../../rdp/native/windows')
 const source=readFileSync(join(native,'RdpHost.cs'),'utf8')
 const anchor='requestedBounds = rectangle; requestedVisible = visible;'
 if(source.split(anchor).length!==2)throw Error('Review the RDP bounds handler before packaging')
 const staging=mkdtempSync(join(tmpdir(),'termdesk-rdp-'))
 try{
  const host=join(staging,'RdpHost.cs')
  writeFileSync(host,source.replace(anchor,'Overlay.Apply(this, rectangle, value);\n                '+anchor))
  const tools=resolve(process.env.TERMDESK_RDP_TOOLCHAIN||'.')
  const root=join(tools,'dotnet')
  const refs=['mscorlib','System','System.Core','Microsoft.CSharp','System.Windows.Forms','System.Drawing','System.Web.Extensions']
  execFileSync(join(root,process.platform==='win32'?'dotnet.exe':'dotnet'),[
   join(tools,'compiler/tasks/netcore/bincore/csc.dll'),'/noconfig','/nostdlib+','/nologo','/langversion:5',
   '/optimize+','/target:exe','/platform:x64','/deterministic+','/out:'+output,'/win32manifest:'+join(native,'app.manifest'),
   ...refs.map(name=>'/reference:'+join(tools,'references/build/.NETFramework/v4.8',name+'.dll')),
   host,join(here,'Overlay.cs'),...['DisplaySize.cs','ClipboardSync.cs','ClipboardFiles.cs'].map(name=>join(native,name))
  ],{stdio:'inherit',env:{...process.env,DOTNET_ROOT:root,DOTNET_ROLL_FORWARD:'Major',DOTNET_CLI_TELEMETRY_OPTOUT:'1',DOTNET_NOLOGO:'1'}})
 }finally{rmSync(staging,{recursive:true,force:true})}
}
