// The personal SQLCipher and 0x84 binary and manifest are intentionally untouched.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync,writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

if(process.platform!=='darwin'||process.arch!=='arm64')throw new Error('需要 Apple Silicon Mac 构建并签名两个平台的团队组件')
const cwd=fileURLToPath(new URL('../native/security/',import.meta.url))
const manifest={}
for(const [os,arch,target,name] of [
  ['darwin','arm64','darwin-arm64','termdesk-team'],
  ['windows','amd64','win32-x64','termdesk-team.exe']
]){
  const mac=os==='darwin'
  const binary=join(cwd,'../resources',target,name)
  const env={...process.env,GOOS:os,GOARCH:arch,CGO_ENABLED:mac?'1':'0',GOWORK:'off',MACOSX_DEPLOYMENT_TARGET:'12.0'}
  execFileSync('go',['build','-mod=vendor','-trimpath','-buildvcs=false','-ldflags=-s -w'+(mac?' -extldflags=-mmacosx-version-min=12.0':''),'-o',binary,'./cmd/termdesk-team'],{cwd,env,stdio:'inherit'})
  if(mac)execFileSync('codesign',['--force','--sign','-',binary])
  manifest[target]=createHash('sha256').update(readFileSync(binary)).digest('hex')
}
writeFileSync(join(cwd,'../../src/main/team/signer-resources.json'),JSON.stringify(manifest,null,2)+'\n')
