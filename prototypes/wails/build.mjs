import "./rules.mjs"
import {audit} from './audit.mjs'
// Only this build resolves the real preload's Electron imports to Wails.
import { build, normalizePath } from 'vite'
import { buildService } from './service/build.mjs'
import vue from '@vitejs/plugin-vue'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { readFileSync, mkdirSync, writeFileSync, copyFileSync, mkdtempSync, renameSync, existsSync, rmSync } from 'node:fs'
import { execFileSync } from 'node:child_process'

const cwd = fileURLToPath(new URL('.', import.meta.url))
const root = resolve(cwd, '../..')
const target = process.argv[2] || process.platform
if (!['darwin','win32'].includes(target)) throw Error('Only darwin and win32 are supported')
if (target === 'darwin' && (process.platform !== 'darwin' || process.arch !== 'arm64')) throw Error('Build on Apple Silicon')
const mac = target === 'darwin'
const checks=process.env.TERMDESK_VIEW_AUDIT==="1"?[await (await import("./parity.mjs")).checkVueGraph()]:[]
const packageVersion = JSON.parse(readFileSync(resolve(root,'package.json'),'utf8')).version
const testing = process.argv[3] === '--checks'
const buildVersion = testing ? packageVersion : process.argv[3] || packageVersion
if (!/^\d+\.\d+\.\d+(?:\.\d+)?$/.test(buildVersion) || buildVersion.split('.').some(n=>Number(n)>65535)) throw Error('Invalid build version')
const version = buildVersion.split('.').slice(0,3).join('.')
await build({
  configFile:false, root:resolve(root,'src/renderer'), envFile:false,
  define:{'process.platform':JSON.stringify(target),'import.meta.env.VITE_APP_VERSION':JSON.stringify(version),__VMRACK_DEV__:'false'},
  resolve:{alias:{electron:resolve(cwd,'transport.js'),'@renderer':resolve(root,'src/renderer'),'@shared':resolve(root,'src/shared')}},
  plugins:[{
    name:'termdesk-wails', enforce:'pre',
    transform(source,id){
      if(normalizePath(id) === normalizePath(resolve(root,'src/renderer/src/main.ts'))) {
        const startup = testing ? "import '../../../prototypes/wails/smoke.js';" :
          "import {ipcRenderer as desktop} from 'electron';void desktop.invoke('desktop:ready').catch(()=>{});"
        return "import '../../preload/index';"+startup+"\n"+source+
          (mac?"\nimport '../../../prototypes/wails/webkit.css'":"")
      }
      if (/\.css$|[?&]type=style/.test(id)) return source.replaceAll('-webkit-app-region:', '--wails-draggable:')
    }
  },vue(),...checks],
  build:{outDir:resolve(cwd,'assets/dist'),emptyOutDir:true, target:'safari15',
    license:{fileName:'licenses/renderer.md'},rollupOptions:{external:['/wails/runtime.js']}}
})
copyFileSync(resolve(root,'src/main/security-resources.json'),resolve(cwd,'assets/security-resources.json'))
const base=resolve(root,'release/wails',testing ? '.checks.noindex' : '.packages.noindex',buildVersion)
mkdirSync(base,{recursive:true})
const destination=resolve(base,mac?'mac-arm64':'windows-x64')
const out=mkdtempSync(resolve(base,'.build-'))
const contents=resolve(out,'TermDesk.app/Contents')
const exe=mac?resolve(contents,'MacOS/TermDesk'):resolve(out,'TermDesk.exe')
mkdirSync(mac?resolve(contents,'MacOS'):out,{recursive:true})
execFileSync('go',['build','-trimpath','-buildvcs=false','-tags',testing?'production,termdesk_checks':'production','-ldflags',mac?'-s -w -extldflags=-mmacosx-version-min=12.0':'-s -w -H windowsgui','-o',exe,'.'],{
  cwd,stdio:'inherit',env:{...process.env,GOOS:mac?'darwin':'windows',GOARCH:mac?'arm64':'amd64',...(mac?{MACOSX_DEPLOYMENT_TARGET:'12.0'}:{CGO_ENABLED:'0'})}
})
if(mac){
  const res=resolve(contents,'Resources')
  mkdirSync(res,{recursive:true})
  copyFileSync(resolve(root,'build/icon.icns'),resolve(res,'icon.icns'))
  await buildService(target,res)
  writeFileSync(resolve(contents,'Info.plist'),`<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>TermDesk</string>
<key>CFBundleIdentifier</key><string>com.laya.termdesk</string>
<key>CFBundleName</key><string>TermDesk</string>
<key>CFBundleDisplayName</key><string>TermDesk</string>
<key>CFBundleVersion</key><string>${buildVersion}</string>
<key>LSMinimumSystemVersion</key><string>12.0</string>
<key>LSApplicationCategoryType</key><string>public.app-category.developer-tools</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleShortVersionString</key><string>${version}</string>
<key>CFBundleIconFile</key><string>icon.icns</string>
<key>NSHighResolutionCapable</key><true/>
</dict></plist>`)
  // The standalone security helper must retain the digest expected by SecureNative.
  execFileSync('codesign',['--force','--sign','-',resolve(contents,'..')],{stdio:'inherit'})
}else{
  const {stampWindowsExe}=await import('./windows-resources.mjs')
  stampWindowsExe(exe,buildVersion)
  await buildService(target,resolve(out,'resources'))
}
audit(out,{testing,version:buildVersion})
// Publish only complete builds. Replacing in place can leave stale helpers
// behind and fails for read-only third-party license files on macOS.
const previous=out+'-previous'
if(existsSync(destination))renameSync(destination,previous)
try {renameSync(out,destination)}
catch(error){
  if(existsSync(previous))renameSync(previous,destination)
  throw error
}
if(existsSync(previous))rmSync(previous,{recursive:true,force:true})
console.log(exe.replace(out,destination))
