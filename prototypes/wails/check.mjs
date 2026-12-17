// Some native application loops terminate the process before Go main returns.
// Require an explicit completion marker even when the OS reports success.
import {spawnSync} from 'node:child_process'
import {readFileSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
const version=JSON.parse(readFileSync(new URL('../../package.json',import.meta.url),'utf8')).version
const executable=process.platform==='win32'?'windows-x64/TermDesk.exe':'mac-arm64/TermDesk.app/Contents/MacOS/TermDesk'
const file=process.argv[2]||fileURLToPath(new URL('../../release/wails/.checks.noindex/'+version+'/'+executable,import.meta.url))
if(!readFileSync(file).includes('Desktop check stage='))throw Error('Build with --checks before running isolated desktop tests')
// The test driver needs Node. The application and helpers only see system tools.
const options={encoding:'utf8',timeout:90000,env:{...process.env,PATH:process.platform==='win32'?process.env.SystemRoot+'\\System32':'/usr/bin:/bin:/usr/sbin:/sbin'}}
const result=spawnSync(file,['--smoke'],options)
if(result.error)throw result.error
const marker=result.stdout.match(/^TermDesk Lab smoke stage=(\d+) echo_ms=(\d+)\s*$/m)
if(result.status!==0 || marker?.[1]!=='100'){
  throw Error('Wails GUI check failed at stage '+(marker?.[1]??'startup'))
}
console.log('PASS Wails GUI · '+process.platform+' · SSH 320 KiB echo to xterm '+marker[2]+' ms')

const desktop=spawnSync(file,['--check-desktop'],options)
if(desktop.error)throw desktop.error
const stage=desktop.stdout.match(/^Desktop check stage=(\d+)\s*$/m)?.[1]
if(desktop.status!==0||stage!=='100')throw Error('Packaged service GUI check failed at stage '+(stage??'startup'))
console.log('PASS Wails GUI with packaged desktop service · expanded UI checkpoints, SQLCipher, credentials, password rotation, two-window synchronization and lock')
