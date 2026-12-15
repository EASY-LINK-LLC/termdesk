// Cross-compile only: Windows COM/IME/OLE acceptance must still run on Windows.
// Toolchain is externally provisioned; no downloads or project dependencies here.
import {execFileSync} from 'node:child_process'
import {existsSync,mkdirSync} from 'node:fs'
import {join,resolve,dirname} from 'node:path'
import {fileURLToPath} from 'node:url'
const root=resolve(dirname(fileURLToPath(import.meta.url)),'..')
const toolchain=process.argv[2]||process.env.TERMDESK_RDP_TOOLCHAIN
if(!toolchain)throw new Error('Provide a toolchain directory containing dotnet/, compiler/ (Roslyn 4.8.0), references/ (Microsoft.NETFramework.ReferenceAssemblies.net48 1.0.3).')
const tools=resolve(toolchain),dotnet=join(tools,'dotnet',process.platform==='win32'?'dotnet.exe':'dotnet')
const compiler=join(tools,'compiler/tasks/netcore/bincore/csc.dll'),references=join(tools,'references/build/.NETFramework/v4.8')
for(const file of [dotnet,compiler,join(references,'mscorlib.dll')])if(!existsSync(file))throw new Error('Missing build tool: '+file)
const native=join(root,'prototypes/rdp/native/windows'),output=join(native,'out/termdesk-rdp-host.exe')
mkdirSync(dirname(output),{recursive:true})
const assemblies=['mscorlib','System','System.Core','Microsoft.CSharp','System.Windows.Forms','System.Drawing','System.Web.Extensions']
const common=[compiler,'/noconfig','/nostdlib+','/nologo','/langversion:5','/optimize+','/debug-','/warn:4','/deterministic+',...assemblies.map(name=>`/reference:${join(references,name+'.dll')}`)]
const env={...process.env,DOTNET_ROOT:join(tools,'dotnet'),DOTNET_ROLL_FORWARD:'Major',DOTNET_CLI_TELEMETRY_OPTOUT:'1',DOTNET_NOLOGO:'1'}
execFileSync(dotnet,[...common,'/target:exe','/platform:x64',`/out:${output}`,`/win32manifest:${join(native,'app.manifest')}`,...['RdpHost.cs','DisplaySize.cs','TextPaste.cs','ClipboardFiles.cs','NativeFileDropTarget.cs'].map(name=>join(native,name))],{stdio:'inherit',env})
const pluginDir=join(root,'prototypes/rdp/file-plugin')
execFileSync(dotnet,[...common,'/target:winexe','/platform:anycpu','/out:'+join(pluginDir,'TermDeskFiles.exe'),join(pluginDir,'TermDeskFiles.cs')],{stdio:'inherit',env})
console.log('Built Windows RDP helper and TermDeskFiles.exe')
