// Show compiler and packaging errors on the Actions summary, including errors
// from native helper processes. Do not emit environment or command arguments.
import {spawnSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'

const installer=process.argv[2]==='package-windows'
const script=fileURLToPath(new URL(installer?'package-windows.mjs':'build.mjs',import.meta.url))
const result=spawnSync(process.execPath,[script],{encoding:'utf8',maxBuffer:16*1024*1024})
process.stdout.write(result.stdout||'')
process.stderr.write(result.stderr||'')
if(result.error)throw result.error
if(result.status!==0){
  const lines=[result.stderr,result.stdout].join('\n').split(/\r?\n/).map(s=>s.trim())
  const diagnostics=lines.filter(s=>/^(?:Error(?: \[\w+\])?:|TypeError:|ReferenceError:|AssertionError|SyntaxError|ValueError|FileNotFoundError|fatal:|go: (?!downloading)|.*\.go:\d+:|.*error CS\d+|.*: error:|⨯|unexpected |missing |failed to |.*\.go:.*(?:reading |imported |module ))/i.test(s)
    && !/command failed|env:|password|token|authorization|secret|private key|https?:\/\/[^/\s]*@/i.test(s))
  for(const line of [...new Set(diagnostics)].slice(0,5)){
    console.log('::error title=TermDesk '+process.platform+' build::'+line.slice(0,420).replaceAll('%','%25'))
  }
  process.exitCode=result.status||1
}
