// Do not leave staging copies registered as runnable apps after local testing.
import {execFileSync} from 'node:child_process'
import {existsSync,readFileSync,realpathSync,renameSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
import {join} from 'node:path'
import assert from 'node:assert/strict'

const root=fileURLToPath(new URL('../../',import.meta.url))
const {version}=JSON.parse(readFileSync(join(root,'package.json'),'utf8'))
assert.match(version,/^\d+\.\d+\.\d+$/)
const folder=join(root,'release/mac',version)
execFileSync('shasum',['-a','256','-c','SHA256SUMS.txt'],{cwd:folder,stdio:'inherit'})
const register='/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister'
for(const stage of ['.checks.noindex','.packages.noindex']){
  const dir=join(root,'release/wails',stage,version,'mac-arm64')
  const app=join(dir,'TermDesk.app')
  if(!existsSync(app))continue
  assert.equal(realpathSync(app),app)
  const saved=join(dir,'TermDesk.unpacked')
  assert.ok(!existsSync(saved))
  if(existsSync(register)){
    try{execFileSync(register,['-u',app],{stdio:'ignore'})}catch{ /* May not have been registered. */ }
  }
  renameSync(app,saved)
}
