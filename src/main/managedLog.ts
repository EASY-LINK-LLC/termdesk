import { StringDecoder } from 'node:string_decoder'
import type { Client, ClientChannel } from 'ssh2'

// The exec channel's stdin is a lifetime signal. Closing it must reap the child even
// when the log is quiet and the server does not implement SSH signal requests.
const program = `
import json, os, select, stat, subprocess, sys
source = json.loads(sys.stdin.buffer.readline())
if isinstance(source, str):
    if not stat.S_ISREG(os.lstat(source).st_mode) or not os.access(source, os.R_OK):
        sys.exit(1)
    args = ["tail", "-c", "65536", "-F", "--", source]
    errors = subprocess.DEVNULL
else:
    args = ["docker", "--host", "unix:///var/run/docker.sock", "logs", "--follow",
            "--timestamps", "--tail", str(source["lines"]), source["id"]]
    errors = subprocess.STDOUT
child = subprocess.Popen(args, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=errors)
try:
    os.write(1, b"1")
    while True:
        ready, _, _ = select.select([0, child.stdout], [], [])
        if 0 in ready:
            break
        data = os.read(child.stdout.fileno(), 32768)
        if not data:
            break
        sys.stdout.buffer.write(data)
        sys.stdout.buffer.flush()
finally:
    child.terminate()
    child.wait()
`

export function followManagedLog(client:Client, source:string|{id:string;lines:number}, signal:AbortSignal,
  append:(text:string)=>void, ended:()=>void):Promise<boolean>{
  return new Promise(resolve=>{
    let channel:ClientChannel|undefined, started=false, finished=false
    const decoder=new StringDecoder('utf8')
    let buffer='', flushTimer:ReturnType<typeof setTimeout>|undefined
    function flush(){
      flushTimer=undefined
      if(buffer)append(buffer)
      buffer=''
    }
    function finish(){
      if(finished)return
      finished=true
      clearTimeout(timeout)
      clearTimeout(flushTimer)
      signal.removeEventListener('abort',finish)
      client.off('close',finish)
      channel?.end()
      if(!started)resolve(false)
      else if(!signal.aborted){flush();ended()}
    }
    const timeout=setTimeout(finish,8000)
    client.once('close',finish)
    signal.addEventListener('abort',finish,{once:true})
    if(signal.aborted)return finish()
    client.exec("exec python3 -I -c '"+program+"'",(error,stream)=>{
      if(error)return finish()
      stream.on('error',finish)
      if(finished){stream.end();return}
      channel=stream
      stream.stderr.resume()
      stream.once('close',finish)
      stream.on('data',(chunk:Buffer)=>{
        if(finished||!chunk.length)return
        if(!started){
          if(chunk[0]!==49)return finish()
          clearTimeout(timeout)
          started=true
          resolve(true)
          chunk=chunk.subarray(1)
        }
        if(!chunk.length)return
        buffer=(buffer+decoder.write(chunk)).slice(-65536)
        flushTimer??=setTimeout(flush,80)
      })
      stream.write(JSON.stringify(source)+'\n')
    })
  })
}
