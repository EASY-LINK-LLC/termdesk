import type {Client,ClientChannel} from 'ssh2'
import type {Snapshot} from '../../shared/machinePerformance'
import {parseHistory} from '../history'

type Tool='history'|'performance'
const count=(n:number)=>Number.isSafeInteger(n)&&n>=0
function sample(value:unknown):Snapshot{
  const {cpu,memory,network,disks}=value as Snapshot
  const counter=(n:string)=>typeof n==='string'&&/^\d{1,20}$/.test(n)
  if(!count(cpu.total)||!count(cpu.idle)||!count(cpu.cores)||!cpu.cores||cpu.idle>cpu.total||
    !count(memory.total)||!memory.total||!count(memory.used)||memory.used>memory.total||
    !Number.isFinite(network.time)||typeof network.defaultName!=='string'||!Array.isArray(network.interfaces)||
    network.interfaces.length>1024||!network.interfaces.every(n=>typeof n.name==='string'&&count(n.index)&&counter(n.rx)&&counter(n.tx))||
    !Array.isArray(disks)||disks.length>1024||!disks.every(d=>typeof d.path==='string'&&count(d.used)&&count(d.total)&&d.total>0&&d.used<=d.total&&count(d.inodes)&&d.inodes<=100))
    throw Error('主机性能数据无效')
  return {cpu,memory,network,disks}
}
function history(value:unknown){
  if(!Array.isArray(value)||value.length>2||!value.every(v=>typeof v==='string'))throw Error('命令历史数据无效')
  return [...new Set(value.flatMap(text=>parseHistory(text)))].slice(0,300)
}

// At most one outstanding read per tool, serialized on this shell's gateway.
export class TerminalReads {
  private tail=Promise.resolve()
  private pendingHistory?:Promise<string[]>
  private pendingSample?:Promise<Snapshot>
  constructor(private client:Client,private signal:AbortSignal){}
  history(){
    return this.pendingHistory??=this.read('history',history).finally(()=>{this.pendingHistory=undefined})
  }
  performance(){
    return this.pendingSample??=this.read('performance',sample).finally(()=>{this.pendingSample=undefined})
  }
  private read<T>(tool:Tool,parse:(value:unknown)=>T){
    const task=this.tail.then(()=>new Promise<T>((resolve,reject)=>{
      let channel:ClientChannel|undefined,done=false,size=0
      const chunks:Buffer[]=[]
      const finish=(result?:T)=>{
        if(done)return
        done=true
        clearTimeout(timer)
        this.signal.removeEventListener('abort',fail)
        channel?.close()
        if(result!==undefined)resolve(result)
        else reject(Error(tool==='history'?'无法读取命令历史，请检查网关版本、Python 3 和历史文件权限':'无法读取机器性能，请检查网关版本及目标 Linux 主机的 Python 3 环境'))
      }
      const fail=()=>finish()
      const timer=setTimeout(fail,12000)
      if(this.signal.aborted)return fail()
      this.signal.addEventListener('abort',fail,{once:true})
      try{
        this.client.subsys('opsdesk-'+tool+'-v1',(error,stream)=>{
          if(error||!stream)return fail()
          stream.on('error',fail)
          if(done){stream.close();return}
          channel=stream
          stream.stderr.resume()
          stream.on('data',(data:Buffer)=>{
            if(done)return
            size+=data.length
            if(size>1024*1024)return fail()
            chunks.push(data)
          })
          stream.once('close',()=>{
            channel=undefined
            if(done)return
            try{finish(parse(JSON.parse(Buffer.concat(chunks).toString('utf8'))))}
            catch{fail()}
          })
        })
      }catch{fail()}
    }))
    this.tail=task.then(()=>{},()=>{})
    return task
  }
}
