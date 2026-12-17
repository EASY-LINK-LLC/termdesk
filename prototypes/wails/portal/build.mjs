import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs'
import {resolve,basename,dirname,join} from 'node:path'
import {fileURLToPath} from 'node:url'
const here=dirname(fileURLToPath(import.meta.url))
export function buildLogin(mac,dir){
 mkdirSync(dir,{recursive:true})
 if(mac){
  const file=join(dir,'login')
  execFileSync('clang',['-Os','-fobjc-arc','-mmacosx-version-min=12.0','-framework','Cocoa','-framework','WebKit',join(here,'login.m'),'-o',file])
  execFileSync('codesign',['--force','--sign','-',file])
  execFileSync(file,['--check'])
  return
 }
 const tools=resolve(process.env.TERMDESK_RDP_TOOLCHAIN||'.')
 const sdk=process.env.TERMDESK_WEBVIEW_SDK||join(tools,'webview2.nupkg')
 if(createHash('sha256').update(readFileSync(sdk)).digest('hex')!=='ef128016dd1e51c59178c827ed5b8aa3322c57afa8675d930f8109505542ad74')throw Error('Expected Microsoft.Web.WebView2 1.0.2903.40')
 const dll=['Microsoft.Web.WebView2.Core.dll','Microsoft.Web.WebView2.WinForms.dll']
 for(const file of ['LICENSE.txt','NOTICE.txt','runtimes/win-x64/native/WebView2Loader.dll',...dll.map(f=>'lib/net462/'+f)]){
   const data=process.platform==='win32'
    ? execFileSync('python',['-I','-c','import sys,zipfile; sys.stdout.buffer.write(zipfile.ZipFile(sys.argv[1]).read(sys.argv[2]))',sdk,file],{maxBuffer:8<<20})
    : execFileSync('unzip',['-p',sdk,file],{maxBuffer:8<<20})
   writeFileSync(join(dir,basename(file)),data)
 }
 const refs=join(tools,'references/build/.NETFramework/v4.8')
 const files=['mscorlib','System','System.Core','System.Windows.Forms','System.Drawing','System.Web.Extensions'].map(n=>join(refs,n+'.dll')).concat(dll.map(n=>join(dir,n)))
 const root=join(tools,'dotnet')
 execFileSync(join(root,process.platform==='win32'?'dotnet.exe':'dotnet'),[join(tools,'compiler/tasks/netcore/bincore/csc.dll'),'/noconfig','/nostdlib+','/nologo','/optimize+','/target:winexe','/platform:x64','/deterministic+','/out:'+join(dir,'login.exe'),...files.map(f=>'/reference:'+f),join(here,'Login.cs')],{stdio:'inherit',env:{...process.env,DOTNET_ROOT:root,DOTNET_ROLL_FORWARD:'Major',DOTNET_CLI_TELEMETRY_OPTOUT:'1',DOTNET_NOLOGO:'1'}})
}
