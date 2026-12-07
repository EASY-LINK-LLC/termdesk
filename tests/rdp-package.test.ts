import {it,expect,afterEach} from 'vitest'
import {createRequire} from 'node:module'
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
const check=createRequire(import.meta.url)('../scripts/check-rdp-package.cjs')
const roots:string[]=[]
async function root(){const path=await mkdtemp(join(tmpdir(),'termdesk-rdp-package-'));roots.push(path);return path}
afterEach(async()=>{await Promise.all(roots.splice(0).map(path=>rm(path,{recursive:true,force:true})))})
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
