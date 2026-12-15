import {BrowserWindow} from 'electron'

interface Confirmation {
  page:string
  title:string
  width:number
  height:number
  frameless?:boolean
  fields:Record<string,string>
  rows?:[string,string][]
}

// The workspace renderer cannot grant approval. Only trusted clicks in this isolated window can.
export async function confirmVmrack(parent:BrowserWindow,signal:AbortSignal,model:Confirmation):Promise<boolean>{
  const {page,title,width,height,fields,rows=[]}=model
  if(signal.aborted||parent.isDestroyed())return false
  const child=new BrowserWindow({parent,modal:true,show:false,width,height,frame:!model.frameless,useContentSize:true,resizable:false,
    minimizable:false,maximizable:false,fullscreenable:false,autoHideMenuBar:true,title,
    webPreferences:{sandbox:true,nodeIntegration:false,contextIsolation:true,devTools:false}})
  const wc=child.webContents
  wc.setWindowOpenHandler(()=>({action:'deny'}))
  wc.on('will-navigate',e=>e.preventDefault())
  child.setMenu(null)
  const close=()=>{if(!child.isDestroyed())child.destroy()}
  const closed=new Promise<false>(resolve=>child.once('closed',()=>resolve(false)))
  signal.addEventListener('abort',close,{once:true})
  wc.once('render-process-gone',close)
  try{
    const appearance=await parent.webContents.executeJavaScriptInIsolatedWorld(101,[{code:"getComputedStyle(document.documentElement).colorScheme"}])
    if(child.isDestroyed()||signal.aborted)return false
    await child.loadFile(page)
    if(child.isDestroyed()||signal.aborted)return false
    const world=101
    await wc.executeJavaScriptInIsolatedWorld(world,[{code:`(()=>{
      document.documentElement.style.colorScheme=${JSON.stringify(appearance==='dark'?'dark':appearance==='light'?'light':'light dark')}
      const model=${JSON.stringify({fields,rows})}
      for(const [name,value] of Object.entries(model.fields))document.getElementById(name).textContent=value
      for(const [label,value] of model.rows){
        const row=document.createElement('div'),dt=document.createElement('dt'),dd=document.createElement('dd')
        dt.textContent=label;dd.textContent=value;row.append(dt,dd);document.querySelector('dl').append(row)
      }
      globalThis.decision=new Promise(resolve=>{
        document.addEventListener('keydown',event=>{if(event.key==='Escape')event.preventDefault()})
        document.addEventListener('keyup',event=>{if(event.key==='Escape'){event.preventDefault();resolve(false)}})
        for(const [id,approve] of [['cancel',false],['close',false],['approve',true]])
          document.getElementById(id)?.addEventListener('click',event=>{if(event.isTrusted)resolve(approve)})
      })
      document.getElementById('cancel').focus()
    })()` }])
    if(child.isDestroyed()||signal.aborted)return false
    const decision=wc.executeJavaScriptInIsolatedWorld(world,[{code:'globalThis.decision'}])
    child.show()
    return (await Promise.race([decision,closed]))===true&&!signal.aborted
  }catch(error){if(!signal.aborted&&!child.isDestroyed())throw error;return false}
  finally{signal.removeEventListener('abort',close);close()}
}
