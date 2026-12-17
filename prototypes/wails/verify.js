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
  let stage=20
  try {
    const api=window.termdesk
    const setup=await wait(()=>Array.from(document.querySelectorAll('button')).find(b=>b.textContent.includes('使用主密码创建')))
    setup.click()
    stage=21
    await find('.security-secret-field input')
    const password=crypto.randomUUID()
    for(const field of document.querySelectorAll('.security-secret-field input'))input(field,password)
    await submit('form.security-form')
    await find('.host-library-actions')
    stage=22
    const base={version:1,theme:'dark',demo:false,groups:[],hosts:[]}
    const host={id:crypto.randomUUID(),address:'127.0.0.1',name:'Desktop check',username:'fixture',port:22,group:'',tags:[],favorite:false,note:'',auth:'password'}
    await api.save({...base,hosts:[host]},base)
    const card=await find('.host-library-card')
    if(!card.textContent.includes(host.name))throw Error()
    stage=23
    if(!(await api.rdp.info()).available||!(await api.vault.available()))throw Error()
    const sid=await api.ssh.create(host)
    await api.ssh.close(sid)
    stage=25
    const nav=label=>wait(()=>Array.from(document.querySelectorAll('nav[aria-label="主导航"] button')).find(b=>b.textContent.includes(label)))
    ;(await nav('密钥管理')).click()
    const add=await wait(()=>Array.from(document.querySelectorAll('.keychain-direct-action:not(:disabled)')).find(b=>b.textContent.includes('新增密码')))
    add.click()
    const form=await find('#vault-form')
    const secret=crypto.randomUUID(), name='Desktop credential'
    const fields=form.querySelectorAll('input')
    input(fields[0],name)
    input(fields[1],host.username)
    input(fields[2],secret)
    ;(await find('button[type="submit"][form="vault-form"]:not(:disabled)')).click()
    await wait(()=>!document.querySelector('#vault-form')&&document.querySelector('.keychain-content')?.textContent.includes(name))
    stage=26
    const [item]=await api.vault.list()
    if(item.name!==name||item.password!==undefined)throw Error()
    await api.vault.bind(host,item.id,null)
    if((await api.vault.forHost(host))?.id!==item.id)throw Error()
    if(await api.vault.exportCredential(item.id,item.revision??0,password)!==secret)throw Error()
    const snippet=await api.snippets.save({name:'Desktop snippet',command:'pwd'})
    if(!(await api.snippets.list()).some(row=>row.id===snippet.id))throw Error()
    ;(await nav('主机')).click()
    await find('.host-library-card')
    stage=24
    const lock=await find('button[aria-label="锁定工作区"]')
    lock.click()
    input(await find('.workspace-lock input[type="password"]'),password)
    await submit('.workspace-lock form.security-form')
    await wait(()=>!document.querySelector('.workspace-lock'))
    if((await api.load()).hosts[0].id!==host.id||(await api.vault.forHost(host))?.id!==item.id)throw Error()
    await api.snippets.remove(snippet.id,snippet.updatedAt)
    if((await api.snippets.list()).length)throw Error()
    stage=100
  }catch{
    // The phase is sufficient to locate a failure.
  }finally{
    void ipcRenderer.invoke('lab:finish',stage)
  }
}
