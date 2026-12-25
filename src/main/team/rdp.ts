import type {TeamDialogs} from './files'
import {component,saveNewFile} from './files'
import type {TeamRdpPolicy} from '../../shared/team'

const first='14.opsdesk-policy,1.0,1.0,1.0;'
const mask=/^14\.opsdesk-policy,1\.([01]),1\.([01]),1\.([01]);$/
const number=(s:string,max=Number.MAX_SAFE_INTEGER)=>/^(0|[1-9][0-9]{0,15})$/.test(s)&&Number(s)<=max
const rejected=()=>Error('团队桌面操作超出授权范围或格式无效')

// The SSH peer authenticated by the local pin declares the redirection policy
// before output. A ticket or a renderer flag cannot enable a feature.
export class DesktopProtocol{
  private header=Buffer.alloc(0)
  private policy?:TeamRdpPolicy
  private streams=new Map<string,number>()
  private saving=false
  constructor(private ready:(policy:TeamRdpPolicy)=>void,private receive:(data:Buffer)=>void){}
  read(data:Buffer){
    if(!this.policy){
      const length=Math.min(first.length-this.header.length,data.length)
      this.header=Buffer.concat([this.header,data.subarray(0,length)])
      if(this.header.length!==first.length)return
      const fields=mask.exec(this.header.toString('latin1'))
      if(!fields)throw rejected()
      this.policy={clipboard:fields[1]==='1',files:fields[2]==='1',devices:fields[3]==='1'}
      this.ready({...this.policy})
      data=data.subarray(length)
    }
    if(data.length)this.receive(data)
  }
  write(items:string[]){
    if(!this.policy||!Array.isArray(items)||!items.length||items.length>4||
      !items.every(v=>typeof v==='string'&&v.length<=16384))throw rejected()
    const [op,a,b,c]=items,n=items.length
    let allowed=false
    switch(op){
      case 'key':allowed=n===3&&number(a,0x1fffffff)&&number(b,1);break
      case 'mouse':allowed=n===4&&number(a,16384)&&number(b,16384)&&number(c,31);break
      case 'size':allowed=n===3&&number(a,8192)&&number(b,8192)&&Number(a)>=320&&Number(b)>=200;break
      case 'sync':allowed=n===2&&number(a);break
      case 'ack':allowed=n===4&&number(a,65535)&&b.length<=128&&number(c,65535);break
      case 'disconnect':allowed=n===1;break
      case 'clipboard':
      case 'file':{
        if(!number(a,65535)||this.streams.has(a)||this.streams.size>=4)throw rejected()
        allowed=op==='clipboard'?n===3&&this.policy.clipboard&&b==='text/plain':
          n===4&&this.policy.files&&b==='application/octet-stream'&&component(c)&&!/[<>:"|?*]|[. ]$/.test(c)
        if(allowed)this.streams.set(a,op==='file'?32*1024*1024:64*1024)
        break
      }
      case 'blob':{
        const remaining=this.streams.get(a)
        if(n!==3||remaining===undefined||!b)throw rejected()
        const bytes=Buffer.from(b,'base64')
        if(bytes.length>remaining||bytes.toString('base64')!==b)throw rejected()
        this.streams.set(a,remaining-bytes.length)
        allowed=true
        break
      }
      case 'end':allowed=n===2&&this.streams.delete(a);break
    }
    if(!allowed)throw rejected()
    return items.map(v=>Array.from(v).length+'.'+v).join(',')+';'
  }
  async save(dialogs:TeamDialogs,signal:AbortSignal,name:string,type:string,data:Uint8Array){
    if(!this.policy||!(this.policy.files||this.policy.devices&&type==='application/pdf')||
      !component(name)||!(data instanceof Uint8Array)||data.byteLength>32*1024*1024||this.saving)throw rejected()
    this.saving=true
    try{
      const target=await dialogs.destination(name)
      if(!target)return false
      await saveNewFile(target,signal,out=>out.writeFile(data))
      return true
    }catch{throw Error('无法保存桌面文件，请确认连接状态并选择新的文件名')}
    finally{this.saving=false}
  }
}
