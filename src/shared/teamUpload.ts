import type Guacamole from 'guacamole-common-js'

type Writer=Pick<Guacamole.ArrayBufferWriter,'blobLength'|'onack'|'sendData'|'sendEnd'>
type Events={active:()=>boolean;progress:(bytes:number)=>void;complete:()=>void;fail:()=>void}

// Guacd acknowledges both the file instruction and each data blob. The first
// ACK permits the first read. Sending a blob before it can overlap two reads
// when the open ACK and blob ACK arrive in the same network packet.
export function uploadToDrive(writer:Writer,file:Blob,events:Events){
  let sent=0,reading=false,done=false
  function stop(){
    if(done)return
    done=true
    writer.onack=null
    if(events.active())events.fail()
  }
  writer.onack=status=>{
    if(done||!events.active())return
    if(status.isError()||reading){stop();return}
    events.progress(sent)
    if(sent===file.size){
      try{writer.sendEnd()}catch{stop();return}
      done=true
      writer.onack=null
      events.complete()
      return
    }
    reading=true
    const next=Math.min(file.size,sent+writer.blobLength)
    void file.slice(sent,next).arrayBuffer().then(chunk=>{
      if(done||!events.active())return
      if(!chunk.byteLength||chunk.byteLength!==next-sent)throw Error()
      sent=next
      reading=false
      writer.sendData(chunk)
    }).catch(stop)
  }
}
