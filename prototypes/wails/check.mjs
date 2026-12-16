// Some native application loops terminate the process before Go main returns.
// Require an explicit completion marker even when the OS reports success.
import {spawnSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
const executable=process.platform==='win32'?'windows-x64/TermDeskLab.exe':'mac-arm64/TermDesk Lab.app/Contents/MacOS/TermDeskLab'
const file=fileURLToPath(new URL('../../release/wails/'+executable,import.meta.url))
const result=spawnSync(file,['--smoke'],{encoding:'utf8',timeout:50000})
if(result.error)throw result.error
const marker=result.stdout.match(/^TermDesk Lab smoke stage=(\d+) echo_ms=(\d+)\s*$/m)
if(result.status!==0 || marker?.[1]!=='100'){
  throw Error('Wails GUI check failed at stage '+(marker?.[1]??'startup'))
}
console.log('PASS Wails GUI · '+process.platform+' · SSH 320 KiB echo to xterm '+marker[2]+' ms')
