// Execute the same Vue interactions against the actual Electron app and
// packaged Wails app. Both runners force private, newly created profiles.
import {spawnSync} from 'node:child_process'
import {readFileSync} from 'node:fs'
import {createRequire} from 'node:module'
import {fileURLToPath} from 'node:url'
import assert from 'node:assert/strict'
const version=JSON.parse(readFileSync(new URL('../../package.json',import.meta.url),'utf8')).version
const require=createRequire(import.meta.url)
const local=path=>fileURLToPath(new URL(path,import.meta.url))
const target=process.argv[2]||local('../../release/wails/.checks.noindex/'+version+'/mac-arm64/TermDesk.app/Contents/MacOS/TermDesk')
if(!readFileSync(target).includes('Desktop check stage='))throw Error('Build with --checks before running isolated desktop tests')
const stages=[30,31,32,33,34,35,36,37,38,40,41,42,70,71,72,73,74,90,75,85,86,87,76,77,78,79,80,81,43,44,45,46,47,48,82,83,84,91,92,88,89,49,56,50,51,52,53,54,55]
function measure(electron,compact){
 const name=electron?'Electron':'Wails'
 const env={...process.env,TERMDESK_CHECK_COMPACT:compact?'1':'0'}
 delete env.ELECTRON_RUN_AS_NODE
 delete env.ELECTRON_RENDERER_URL
 if(!electron)env.PATH='/usr/bin:/bin:/usr/sbin:/sbin'
 const proc=spawnSync(electron?require('electron'):target,
  electron?[local('./service/electron-check.cjs')]:['--check-desktop'],
  {env,encoding:'utf8',timeout:95000})
 if(proc.error)throw proc.error
 const marker=proc.stdout.match(/^TermDesk UI (\[[-0-9,]+\])\s*$/m)
 if(!marker)throw Error(name+' did not return a UI report')
 const [phase,...values]=JSON.parse(marker[1])
 assert.ok(proc.status===0&&phase===100,name+' stopped at stage '+phase)
 assert.equal(values.length,5*stages.length)
 return stages.map((stage,index)=>{
  const [id,count,hash,width,height]=values.slice(index*5,index*5+5)
  assert.equal(id,stage)
  return {id,count,hash,width,height}
 })
}
for(const compact of [false,true]){
 const original=measure(true,compact)
 const next=measure(false,compact)
 const baseline=compact?[900,640]:[1440,920]
 const errors=[],deltas=[]
 for(const [i,item] of original.entries()){
  const other=next[i]
  if(item.hash!==other.hash||item.count!==other.count)errors.push(item.id)
  const dx=other.width-item.width,dy=other.height-item.height
  if(dx||dy)deltas.push({stage:item.id,dx,dy})
 }
 console.log(JSON.stringify({viewport:baseline,points:next.length,controlMismatches:errors,sizeDifferences:deltas}))
 assert.deepEqual(errors,[])
 assert.deepEqual(deltas,[])
 for(const group of [original,next])assert.deepEqual([group[0].width,group[0].height],baseline)
}
