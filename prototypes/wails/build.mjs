// Only this build resolves the real preload's Electron imports to Wails.
import { build } from 'vite'
import vue from '@vitejs/plugin-vue'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { readFileSync, mkdirSync, writeFileSync, copyFileSync, cpSync } from 'node:fs'
import { execFileSync } from 'node:child_process'

const cwd = fileURLToPath(new URL('.', import.meta.url))
const root = resolve(cwd, '../..')
const target = process.argv[2] || process.platform
if (!['darwin','win32'].includes(target)) throw Error('Only darwin and win32 are supported')
if (target === 'darwin' && (process.platform !== 'darwin' || process.arch !== 'arm64')) throw Error('Build on Apple Silicon')
const mac = target === 'darwin'
const version = JSON.parse(readFileSync(resolve(root,'package.json'),'utf8')).version
await build({
  configFile:false, root:resolve(root,'src/renderer'), envFile:false,
  define:{'process.platform':JSON.stringify(target),'import.meta.env.VITE_APP_VERSION':JSON.stringify(version),__VMRACK_DEV__:'false'},
  resolve:{alias:{electron:resolve(cwd,'transport.js'),'@renderer':resolve(root,'src/renderer'),'@shared':resolve(root,'src/shared')}},
  plugins:[{
    name:'termdesk-wails', enforce:'pre',
    transform(source,id){
      if(id === resolve(root,'src/renderer/src/main.ts')) {
        return "import '../../preload/index';import '../../../prototypes/wails/smoke.js';\n"+source
      }
      if (/\.css$|[?&]type=style/.test(id)) return source.replaceAll('-webkit-app-region:', '--wails-draggable:')
    }
  },vue()],
  build:{outDir:resolve(cwd,'assets/dist'),emptyOutDir:true, target:'safari15',
    license:{fileName:'licenses/renderer.md'},rollupOptions:{external:['/wails/runtime.js']}}
})
const out=resolve(root,'release/wails',mac?'mac-arm64':'windows-x64')
const contents=resolve(out,'TermDesk Lab.app/Contents')
const exe=mac?resolve(contents,'MacOS/TermDeskLab'):resolve(out,'TermDeskLab.exe')
mkdirSync(mac?resolve(contents,'MacOS'):out,{recursive:true})
execFileSync('go',['build','-trimpath','-buildvcs=false','-tags','production','-ldflags',mac?'-s -w -extldflags=-mmacosx-version-min=12.0':'-s -w -H windowsgui','-o',exe,'.'],{
  cwd,stdio:'inherit',env:{...process.env,GOOS:mac?'darwin':'windows',GOARCH:mac?'arm64':'amd64',...(mac?{MACOSX_DEPLOYMENT_TARGET:'12.0'}:{CGO_ENABLED:'0'})}
})
if(mac){
  const res=resolve(contents,'Resources')
  mkdirSync(res,{recursive:true})
  copyFileSync(resolve(root,'build/icon.icns'),resolve(res,'icon.icns'))
  const rdp=resolve(root,'prototypes/rdp/native/macos/out')
  for (const name of ['termdesk-freerdp','lib','FreeRDP-LICENSE','OpenSSL-LICENSE']) {
    cpSync(resolve(rdp,name),resolve(res,'rdp',name),{recursive:true})
  }
  writeFileSync(resolve(contents,'Info.plist'),`<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>TermDeskLab</string>
<key>CFBundleIdentifier</key><string>com.laya.termdesk.wailslab</string>
<key>CFBundleName</key><string>TermDesk Lab</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleShortVersionString</key><string>${version}</string>
<key>CFBundleIconFile</key><string>icon.icns</string>
<key>NSHighResolutionCapable</key><true/>
</dict></plist>`)
  execFileSync('codesign',['--force','--deep','--sign','-',resolve(contents,'..')],{stdio:'inherit'})
}
console.log(exe)
