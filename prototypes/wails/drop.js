// Retain only actual dropped File objects. Capture WebKit directory entries
// synchronously because the browser expires the drag data after dispatch.
const entries=new WeakMap()
const pending=new Map()
window.addEventListener('drop',event=>{
  const data=event.dataTransfer
  if(!event.isTrusted || !data)return
  const items=Array.from(data.items).filter(item=>item.kind==='file')
  Array.from(data.files).forEach((file,index)=>{
    const entry=items[index]?.webkitGetAsEntry?.()
    if(entry?.isDirectory)entries.set(file,entry)
  })
},true)
export function registerFile(file){
  if(!(file instanceof File))return ''
  const token=crypto.randomUUID()
  pending.set(token,entries.get(file)||file)
  queueMicrotask(()=>pending.delete(token))
  return token
}
export async function drop(invoke,channel,args){
  const rdp=channel==='rdp:drop-files'
  const refs=rdp?args[0].paths:args[2]
  const items=refs.map(token=>pending.get(token))
  if(!items.length || items.some(item=>!item))throw Error('请重新拖入文件')
  const id=await invoke('drop:begin',rdp?'rdp':'ssh',rdp?args[0].id:args[0])
  async function stage(entry,parent){
    const name=parent?parent+'/'+entry.name:entry.name
    if(entry.isDirectory){
      await invoke('drop:create',id,name,true)
      const reader=entry.createReader()
      for(;;){
        const batch=await new Promise((resolve,reject)=>reader.readEntries(resolve,reject))
        if(!batch.length)return
        for(const child of batch)await stage(child,name)
      }
    }
    const file=entry instanceof File?entry:await new Promise((resolve,reject)=>entry.file(resolve,reject))
    await invoke('drop:create',id,name,false)
    for(let i=0;i<file.size;i+=196608){
      const bytes=new Uint8Array(await file.slice(i,i+196608).arrayBuffer())
      let text=''
      for(let j=0;j<bytes.length;j+=8192)text+=String.fromCharCode(...bytes.subarray(j,j+8192))
      await invoke('drop:chunk',id,btoa(text))
    }
  }
  try{
    for(const entry of items)await stage(entry,'')
    return await invoke('drop:finish',id,rdp?'':args[1])
  }finally{await invoke('drop:abort',id).catch(()=>{})}
}
