import {onBeforeUnmount,onMounted,ref} from 'vue'
import type {TeamEvent,TakeLocalInput} from '../../shared/team'
import {securityState} from './security'
import {teamError} from './teamView'

// Every new attempt (including reconnect) gets a new ID and single-use
// ticket. Late data or a delayed close from an earlier tab must be ignored.
export function teamConnection(
  props:{takeLocal?:TakeLocalInput;grantId:string},
  handlers:{
    receive:(event:TeamEvent)=>void
    reset:()=>void
    prepare?:()=>void
    ready?:()=>void
    interrupted?:()=>boolean
  }
){
  const api=window.termdesk!.team!
  const id=ref(''),state=ref<'connecting'|'connected'|'closed'>('connecting'),reason=ref('')
  function close(message='连接已关闭。'){
    const old=id.value
    id.value=''
    state.value='closed'
    reason.value=message+(handlers.interrupted?.()?' 操作结果待核实，请先核对会话记录和目标文件。':'')
    if(old){
      handlers.reset()
      void api.close(old).catch(()=>{})
    }
  }
  function fail(attempt:string,error:unknown){
    if(attempt===id.value&&attempt)close(teamError(error))
  }
  async function connect(){
    if(id.value||securityState.locked)return
    const attempt=id.value=crypto.randomUUID()
    state.value='connecting'
    reason.value=''
    try{
      handlers.prepare?.()
      await api.connect(attempt,props.grantId,80,24,props.takeLocal?.())
      if(attempt!==id.value)return
      state.value='connected'
      handlers.ready?.()
    }catch(error){fail(attempt,error)}
  }
  const stop=api.onEvent(e=>{
    if(e.type==='logout'||!id.value||e.id!==id.value)return
    if(e.type==='closed')close()
    else try{handlers.receive(e)}catch(error){fail(e.id,error)}
  })
  onMounted(()=>void connect())
  onBeforeUnmount(()=>{stop();close()})
  return {id,state,connect,close,reason,fail}
}
