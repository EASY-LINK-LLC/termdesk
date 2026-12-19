import {it,expect,afterEach} from 'vitest'
import {createRequire} from 'node:module'
import {mkdtemp,mkdir,readFile,readdir,writeFile,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
const check=createRequire(import.meta.url)('../scripts/check-rdp-package.cjs')
const prepare=createRequire(import.meta.url)('../scripts/prepare-desktop-package.cjs')
const verify=createRequire(import.meta.url)('../scripts/verify-desktop-package.cjs')
const {createPackage,uncache}=createRequire(import.meta.url)('@electron/asar')
const roots:string[]=[]
it('keeps Windows and cross-build helper sources in sync without a dangling PowerShell comma',async()=>{
 const root=join(process.cwd(),'prototypes/rdp/native/windows')
 const [names,ps,js]=await Promise.all([
  readdir(root),readFile(join(root,'build.ps1'),'utf8'),readFile('scripts/build-rdp-windows.mjs','utf8')
 ])
 const expected=names.filter(name=>name.endsWith('.cs')).sort()
 const args=ps.match(/\$arguments\s*=\s*@\(([\s\S]*?)\r?\n\)/)?.[1]
 expect(args).toBeDefined()
 expect(args).not.toMatch(/,\s*$/)
 const sources=(value:string)=>Array.from(value.matchAll(/'([\w.-]+\.cs)'/g),m=>m[1]).sort()
 expect(sources(args!)).toEqual(expected)
 expect(sources(js.split('const pluginDir')[0]!)).toEqual(expected)
})
async function root(){const path=await mkdtemp(join(tmpdir(),'termdesk-rdp-package-'));roots.push(path);return path}
afterEach(async()=>{await Promise.all(roots.splice(0).map(path=>rm(path,{recursive:true,force:true})))})
it.skipIf(process.platform==='win32')('rebuilds even a valid cached Windows helper and stops on compiler failure',async()=>{
 const project=await root(),out=join(project,'prototypes/rdp/native/windows/out')
 const context={packager:{projectDir:project},electronPlatformName:'win32'}
 const script=join(project,'scripts/build-rdp-windows.mjs'),helper=join(out,'termdesk-rdp-host.exe')
 await Promise.all([mkdir(out,{recursive:true}),mkdir(join(project,'scripts'))])
 const binary=Buffer.alloc(128)
 binary.writeUInt16LE(0x5a4d,0);binary.writeUInt32LE(64,0x3c);binary.write('PE\0\0',64);binary.writeUInt16LE(0x8664,68)
 await writeFile(helper,binary)
 await writeFile(script,"import {appendFileSync} from 'node:fs';appendFileSync('prototypes/rdp/native/windows/out/termdesk-rdp-host.exe','fresh')")
 await prepare(context)
 expect(await readFile(helper)).toEqual(Buffer.concat([binary,Buffer.from('fresh')]))
 await writeFile(script,'process.exit(1)')
 await expect(prepare(context)).rejects.toThrow()
})
it.each(['helper','runtime','credentials.py','windows_reader.py'])('rejects a stale Windows %s before packaging FIDO',async stale=>{
 const project=await root(),source=join(project,'source'),resources=join(project,'resources')
 const archive=join(resources,'app.asar')
 const put=async(path:string,content:string)=>{await mkdir(join(path,'..'),{recursive:true});await writeFile(path,content)}
 await Promise.all([
  put(join(source,'out/main/index.js'),'termdesk-yubikey.exe'),
  put(join(project,'out/main/index.js'),'termdesk-yubikey.exe'),
  put(join(source,'node_modules/@serialport/bindings-cpp/prebuilds/win32-x64/binding.node'),'fixture'),
  put(join(source,'prototypes/rdp/runtime.cjs'),stale==='runtime'?'stale':'fresh'),
  ...['credentials.py','windows_reader.py'].flatMap(name=>[
   put(join(project,'native/fido2',name),'fresh'),
   put(join(resources,'fido2',name),stale===name?'stale':'fresh')
  ]),
  put(join(project,'prototypes/rdp/runtime.cjs'),'fresh'),
  put(join(project,'prototypes/rdp/native/windows/out/termdesk-rdp-host.exe'),'fresh'),
  put(join(resources,'rdp/termdesk-rdp-host.exe'),stale==='helper'?'stale':'fresh'),
  put(join(project,'prototypes/rdp/file-plugin/TermDeskFiles.exe'),'fresh'),
  put(join(resources,'rdp/TermDeskFiles.exe'),'fresh')
 ])
 await createPackage(source,archive)
 try {
  await expect(verify({appOutDir:project,packager:{projectDir:project},electronPlatformName:'win32'}))
   .rejects.toThrow(stale==='helper'?'RDP 组件与本次编译不一致':stale==='runtime'?'打包期间构建文件发生变化':'YubiKey 脚本与源码不一致：'+stale)
 } finally {uncache(archive)}
})
it('reads the packaged Windows main entry and rejects development builds before bundling FIDO',async()=>{
 const appOutDir=await root()
 const source=join(appOutDir,'source'),resources=join(appOutDir,'resources')
 const archive=join(resources,'app.asar')
 await Promise.all([mkdir(join(source,'out','main'),{recursive:true}),mkdir(resources)])
 await writeFile(join(source,'out','main','index.js'),'const vmrackDev = true')
 await createPackage(source,archive)
 try {
  await expect(verify({appOutDir,electronPlatformName:'win32'})).rejects.toThrow('VMRack 测试环境')
 } finally {
  uncache(archive)
 }
})
it.each([
 ['tests/artifacts/example.png','非运行文件'],
 ['prototypes/rdp/native/cache.zip','非运行文件'],
 ['node_modules/@lucide/vue/index.js','重复包含前端依赖'],
 ['node_modules/@serialport/bindings-cpp/prebuilds/win32-x64/binding.node','串口模块'],
 ['prototypes/rdp/runtime.cjs','']
])('checks packaged dependencies and sources with %s',async(extra,error)=>{
 const appOutDir=await root()
 const source=join(appOutDir,'source'),resources=join(appOutDir,'TermDesk.app','Contents','Resources')
 const archive=join(resources,'app.asar')
 await mkdir(resources,{recursive:true})
 for(const file of ['out/main/index.js','node_modules/@serialport/bindings-cpp/prebuilds/darwin-x64+arm64/binding.node',extra]){
  await mkdir(join(source,file,'..'),{recursive:true})
  await writeFile(join(source,file),'fixture')
 }
 await createPackage(source,archive)
 try {
  const result=verify({appOutDir,electronPlatformName:'darwin'})
  if(error)await expect(result).rejects.toThrow(error)
  else await expect(result).resolves.toBeUndefined()
 } finally {
  uncache(archive)
 }
})
async function mac(version:number,cpu=0x0100000c){
 const project=await root(),out=join(project,'prototypes/rdp/native/macos/out');await mkdir(join(out,'lib'),{recursive:true})
 const binary=Buffer.alloc(64);binary.writeUInt32LE(0xfeedfacf,0);binary.writeUInt32LE(cpu,4);binary.writeUInt32LE(1,16);binary.writeUInt32LE(0x32,32);binary.writeUInt32LE(24,36);binary.writeUInt32LE(version,44)
 for(const name of ['termdesk-freerdp','pasteboard.node','lib/libfixture.dylib'])await writeFile(join(out,name),binary)
 for(const name of ['FreeRDP-LICENSE','OpenSSL-LICENSE'])await writeFile(join(out,name),'fixture')
 return{packager:{projectDir:project},electronPlatformName:'darwin'}
}
it('accepts ARM64 macOS 12 native assets',async()=>{await expect(check(await mac(0x000c0000))).resolves.toBeUndefined()})
it('rejects native assets requiring a newer OS or a different architecture',async()=>{
 await expect(check(await mac(0x001b0000))).rejects.toThrow('最低系统版本')
 await expect(check(await mac(0x000c0000,0x01000007))).rejects.toThrow('ARM64')
})
it('requires an actual x64 PE helper for Windows packaging',async()=>{
 const project=await root(),out=join(project,'prototypes/rdp/native/windows/out');await mkdir(out,{recursive:true})
 const context={packager:{projectDir:project},electronPlatformName:'win32'}
 await expect(check(context)).rejects.toThrow('缺少 RDP')
 const binary=Buffer.alloc(128);binary.writeUInt16LE(0x5a4d,0);binary.writeUInt32LE(64,0x3c);binary.write('PE\0\0',64);binary.writeUInt16LE(0x8664,68)
 await writeFile(join(out,'termdesk-rdp-host.exe'),binary)
 await expect(check(context)).resolves.toBeUndefined()
 binary.writeUInt16LE(0x014c,68);await writeFile(join(out,'termdesk-rdp-host.exe'),binary)
 await expect(check(context)).rejects.toThrow('x64 PE')
})
