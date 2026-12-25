import type {TeamEvent,TeamPlan} from '../../shared/team'
import type {TeamClient} from './api'
import {watchTeamKey} from './signer'

type Watch={client:TeamClient;org:string;timer:ReturnType<typeof setTimeout>}

// A local, per-login list. A mode observed on the Server but never signed by
// this workstation is not assumed to be linked to the key in its reader.
export class ModeWatch{
  private readonly live=new Map<string,Watch>()
  private stop?:()=>void
  private key?:string
  private generation=0
  constructor(private emit:(e:TeamEvent)=>void,private cancel:()=>void){}
  get active(){return this.live.size>0}
  private release(){
    this.generation++
    this.stop?.()
    this.stop=undefined
    this.key=undefined
  }
  forget(id:string){
    const watch=this.live.get(id)
    if(!watch)return
    clearTimeout(watch.timer)
    this.live.delete(id)
    if(!this.live.size)this.release()
  }
  reconcile(plans:TeamPlan[]){
    for(const plan of plans){
      if(['expired','cancelled','closed','failed'].includes(plan.state))this.forget(plan.plan_id)
    }
  }
  async protect(client:TeamClient,plan:TeamPlan,key:string){
    const {me}=client.active
    if(!this.stop){
      const generation=++this.generation
      const stop=await watchTeamKey(key,client.signal,()=>{
        if(this.generation!==generation)return
        this.cancel()
        void this.closeAll(true)
      })
      if(client.signal.aborted||this.generation!==generation){
        stop()
        throw Error('签署钥匙已移除，未提交签名')
      }
      this.key=key
      this.stop=stop
    }
    if(key!==this.key||this.live.has(plan.plan_id))throw Error('已有其他签署钥匙或重复计划，请先核对')
    const wait=Date.parse(plan.expires_at)-Date.now()
    if(!(wait>0&&wait<=2100000)){
      if(!this.live.size)this.release()
      throw Error('模式时限无效')
    }
    this.live.set(plan.plan_id,{client,org:me.org_id,timer:setTimeout(()=>this.forget(plan.plan_id),wait)})
  }
  async closeAll(removed=false){
    const current=[...this.live]
    this.live.clear()
    this.release()
    const confirmed=await Promise.all(current.map(async([id,{timer,client,org}])=>{
      clearTimeout(timer)
      const ok=await client.closeMode(id,org).then(()=>true,()=>false)
      if(removed&&!client.signal.aborted)this.emit({type:'key-removed',id,confirmed:ok})
      return ok
    }))
    return confirmed.every(Boolean)
  }
}
