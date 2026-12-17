import {exerciseUI} from './ui-flows.js'
// Loaded only in an isolated GUI self-test. Drive the actual Vue forms, not a second test UI.
import { ipcRenderer } from './transport.js'
import { DirtyRectPresenter } from '../rdp/renderer/frames.ts'
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms))
async function wait(check){
  for(let i=0;i<150;i++){
    const found=check()
    if(found)return found
    await sleep(30)
  }
  throw Error('timeout')
}
const find=selector=>wait(()=>document.querySelector(selector))
function input(field,value){
  field.value=value
  field.dispatchEvent(new Event('input',{bubbles:true}))
}
async function submit(selector){
  const form=await find(selector)
  await sleep(60)
  const button=await wait(()=>form.querySelector('button[type="submit"]:not(:disabled)'))
  button.click()
}
export async function verify(){
  let stage=1,echoMS=0
  try{
    const api=window.termdesk
    const invoke=ipcRenderer.invoke
    if(!await invoke('lab:native'))throw Error()
    stage=2
    const setup=await wait(()=>Array.from(document.querySelectorAll('button')).find(b=>b.textContent.includes('使用主密码创建')))
    setup.click()
    stage=3
    await find('.security-secret-field input')
    const password=crypto.randomUUID()
    for(const field of document.querySelectorAll('.security-secret-field input'))input(field,password)
    await submit('form.security-form')
    stage=4
    const host=await find('.host-library-card')
    if(host.offsetWidth<50||!host.textContent.includes('SSH 本机回显测试'))throw Error()
    stage=5
    if(api.window.platform==='darwin'){
      const frame=await invoke('lab:frame')
      const canvas=document.createElement('canvas')
      new DirtyRectPresenter(canvas).present({...frame.header,data:Uint8Array.from(atob(frame.pixels),c=>c.charCodeAt(0))})
      if(canvas.getContext('2d').getImageData(3,2,1,1).data.join()!=='60,60,80,255')throw Error()
    }
    stage=6
    let id='',connected=false,output=''
    const unsubscribe=api.ssh.onEvent(event=>{
      if(event.type==='state'&&event.state==='connected'){id=event.id;connected=true}
      if(event.type==='data')output+=atob(event.data)
    })
    host.dispatchEvent(new MouseEvent('dblclick',{bubbles:true}))
    await submit('.setup-protocol-form')
    stage=7
    await submit('.setup-identity-form')
    stage=8
    input(await find('[aria-label="SSH 密码"]'),'lab')
    await submit('.setup-secret-form')
    stage=9
    await wait(()=>connected)
    stage=91
    await api.ssh.resize(id,98,31)
    const start=performance.now()
    let sent=''
    for(let i=0;i<20;i++){
      const part=String.fromCharCode(65+i).repeat(16382)+'\r\n'
      sent+=part
      await api.ssh.write(id,part)
    }
    await api.ssh.write(id,'termdesk-lab-roundtrip')
    stage=10
    await wait(()=>output.includes('termdesk-lab-roundtrip'))
    stage=101
    await wait(()=>document.querySelector('.xterm-rows')?.textContent.includes('termdesk-lab-roundtrip'))
    echoMS=Math.round(performance.now()-start)
    if(!output.endsWith(sent+'termdesk-lab-roundtrip'))throw Error()
    unsubscribe()
    stage=11
    await api.ssh.close(id)
    const lock=await find('button[aria-label="锁定工作区"]')
    lock.click()
    stage=111
    input(await find('.workspace-lock input[type="password"]'),password)
    await submit('.workspace-lock form.security-form')
    stage=112
    await wait(()=>!document.querySelector('.workspace-lock'))
    if((await api.security.status()).locked)throw Error()
    stage=100
  }catch{
    // Report only the numeric phase, never DOM or terminal contents.
  }finally{
    void ipcRenderer.invoke('lab:finish',stage,echoMS)
  }
}


// A fresh temporary profile and the packaged service, including real SQLCipher.
export async function verifyDesktop(){
 const report=await exerciseUI()
 if(report[0]===100){
  const api=window.termdesk
  let received=0
  const listener=(_,value)=>{if(value===received+1)received=value}
  ipcRenderer.on('lab:peer',listener)
  try{
   report[0]=60
   ;(await find('button[aria-label="新建工作区窗口"]')).click()
   await wait(()=>received===1)
   report[0]=61
   const data=await api.load()
   await api.save({...data,hosts:data.hosts.map((h,i)=>i===0?{...h,name:'Peer fixture'}:h)},data)
   await wait(()=>received===2)
   report[0]=62
   await api.security.lock()
   await find('.workspace-lock')
   await wait(()=>received===3)
   report[0]=100
  }catch{
   // Only expose which point failed.
  }finally{ipcRenderer.removeListener('lab:peer',listener)}
 }
 void ipcRenderer.invoke('lab:finish',...report)
}

export async function verifyPeer(){
 const api=window.termdesk
 try{
  await wait(()=>document.querySelectorAll('.host-library-card').length===3)
  if((await api.vault.list()).length!==1)return
  await ipcRenderer.invoke('lab:peer',1)
  await wait(()=>Array.from(document.querySelectorAll('.host-library-card')).some(el=>el.textContent.includes('Peer fixture')))
  await ipcRenderer.invoke('lab:peer',2)
  await find('.workspace-lock')
  if((await api.security.status()).locked&&!(await api.vault.available()))await ipcRenderer.invoke('lab:peer',3)
 }catch{
  // Parent times out if a milestone was not reached.
 }
}
