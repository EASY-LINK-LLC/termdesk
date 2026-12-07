const {existsSync,readFileSync,readdirSync}=require('node:fs')
const {join}=require('node:path')
module.exports=async context=>{
 const root=context.packager.projectDir
 const platform=context.electronPlatformName
 const required=platform==='win32'?['prototypes/rdp/native/windows/out/termdesk-rdp-host.exe']:platform==='darwin'?['prototypes/rdp/native/macos/out/termdesk-freerdp','prototypes/rdp/native/macos/out/pasteboard.node','prototypes/rdp/native/macos/out/lib','prototypes/rdp/native/macos/out/FreeRDP-LICENSE','prototypes/rdp/native/macos/out/OpenSSL-LICENSE']:[]
 for(const path of required)if(!existsSync(join(root,path)))throw new Error('缺少 RDP 原生后端：'+path+'。请先按 prototypes/rdp/README.md 构建对应平台后端。')
 if(platform==='win32'){
  const bytes=readFileSync(join(root,required[0])),offset=bytes.readUInt32LE(0x3c)
  if(bytes.readUInt16LE(0)!==0x5a4d||bytes.toString('ascii',offset,offset+4)!=='PE\0\0'||bytes.readUInt16LE(offset+4)!==0x8664)throw new Error('Windows RDP helper 必须为 x64 PE 可执行程序')
 }
 if(platform==='darwin'){
  const base=join(root,'prototypes/rdp/native/macos/out')
  const files=[join(base,'termdesk-freerdp'),join(base,'pasteboard.node'),...readdirSync(join(base,'lib')).filter(name=>name.endsWith('.dylib')).map(name=>join(base,'lib',name))]
  for(const file of files){
   const bytes=readFileSync(file)
   if(bytes.readUInt32LE(0)!==0xfeedfacf||bytes.readUInt32LE(4)!==0x0100000c)throw new Error('Mac RDP 资源必须为 ARM64 Mach-O：'+file)
   let offset=32,minimum
   for(let index=0;index<bytes.readUInt32LE(16);index++){
    const command=bytes.readUInt32LE(offset),length=bytes.readUInt32LE(offset+4)
    if(length<8||offset+length>bytes.length)throw new Error('无效 Mach-O：'+file)
    if(command===0x32)minimum=bytes.readUInt32LE(offset+12)
    if(command===0x24)minimum=bytes.readUInt32LE(offset+8)
    offset+=length
   }
   if(minimum===undefined||minimum>0x000c0000)throw new Error('Mac RDP 资源最低系统版本必须不高于 macOS 12：'+file)
  }
 }
}
