import type { Client,ClientChannel } from 'ssh2'
import {createHash} from 'node:crypto'
import type { Host } from '../shared/model'

export function jumpEndpoint(host:Host){
 const address=host.address.replace(/^\[|\]$/g,'')
 return (address.includes(':')?'['+address+']':address)+':'+host.port
}

export function childRoute(host:Host,key:Buffer,route=''){
 const endpoint=jumpEndpoint(host).toLowerCase()
 return createHash('sha256').update([route,host.username,endpoint,''].join('\0')).update(key).digest('hex')
}

export function forwardSocket(parent:Client,host:string,port:number,signal?:AbortSignal){
 return new Promise<ClientChannel>((resolve,reject)=>{
   let done=false
   const finish=(socket?:ClientChannel)=>{
     if(done){socket?.destroy();return}
     done=true
     clearTimeout(timeout)
     signal?.removeEventListener('abort',cancel)
     if(socket)resolve(socket)
     else reject(new Error('上一跳无法连接目标，请检查目标地址、端口和 SSH TCP 转发权限'))
   }
   const cancel=()=>finish()
   const timeout=setTimeout(cancel,12000)
   if(signal?.aborted)return cancel()
   signal?.addEventListener('abort',cancel,{once:true})
   try{
     parent.forwardOut('127.0.0.1',0,host.replace(/^\[|\]$/g,''),port,(error,socket)=>finish(error?undefined:socket))
   }catch{cancel()}
 })
}
