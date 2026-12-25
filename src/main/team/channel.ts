import {app,BrowserWindow,dialog,safeStorage} from 'electron'
import {dirname,join} from 'node:path'
import {spawn} from 'node:child_process'
import {createInterface} from 'node:readline'
import {executable} from './signer'
import {discovery,fingerprint,trustStore,type Identity} from './trust'
import type {ServerTLS} from './tls'
import page from './review.html?asset'

export async function confirmNoise(parent:BrowserWindow,info:unknown,address:string,signal:AbortSignal){
  const identity=discovery(info)
  const store=trustStore(join(app.getPath('userData'),'team-trust'),safeStorage,address)
  const old=store.previous
  if(!identity&&!old)return
  if(identity&&old?.instance===identity.instance&&old.public_key===identity.public_key)return {identity}
  signal.throwIfAborted()
  const title=!identity?'服务器已关闭端到端加密':old?'服务器身份已更改':'确认服务器身份'
  const detail=[new URL(address).origin,old&&'原指纹  '+fingerprint(old.public_key),
    identity&&'新指纹  '+fingerprint(identity.public_key),
    identity?'请通过独立渠道与管理员核对 Noise 指纹后再信任。':'请向管理员核实变更。继续后仅本次使用 HTTPS，代理可能读取业务内容。'].filter(Boolean).join('\n\n')
  const ask=await dialog.showMessageBox(parent,{type:old?'warning':'question',message:title,detail,
    buttons:['取消',identity?'已核对，信任并连接':'仅本次继续'],defaultId:0,cancelId:0,signal})
  signal.throwIfAborted()
  if(ask.response!==1)throw new Error('已取消连接')
  if(identity)return {identity,save:()=>store.save(identity)}
}

export async function openChannel(parent:BrowserWindow,address:string,identity:Identity,tls:ServerTLS,sshKey:string,signal:AbortSignal,disconnected:()=>void){
  signal.throwIfAborted()
  const file=executable()
  const child=new BrowserWindow({parent,modal:true,show:false,width:490,height:275,autoHideMenuBar:true,title:'TermDesk · YubiKey 登录',
    webPreferences:{sandbox:true,nodeIntegration:false,contextIsolation:true,devTools:false}})
  const wc=child.webContents
  wc.setWindowOpenHandler(()=>({action:'deny'}))
  wc.on('will-navigate',e=>e.preventDefault())
  const proc=spawn(file,['channel'],{cwd:dirname(file),env:process.platform==='win32'?{SystemRoot:process.env.SystemRoot}:{},windowsHide:true,stdio:['pipe','pipe','ignore']})
  let authenticated=false,closed=false
  const close=()=>{
    if(closed)return
    closed=true
    proc.kill('SIGKILL')
    if(!child.isDestroyed())child.destroy()
  }
  proc.stdin.on('error',close)
  proc.once('error',close)
  proc.once('exit',()=>{close();if(authenticated)disconnected()})
  const lines=createInterface({input:proc.stdout})[Symbol.asyncIterator]()
  async function receive(){
    const line=await lines.next()
    if(line.done||line.value.length>6*1024*1024)throw new Error('团队加密连接已关闭')
    const reply=JSON.parse(line.value)
    if(reply.error)throw new Error(reply.error)
    return reply
  }
  const pending=AbortSignal.any([signal,AbortSignal.timeout(90000)])
  pending.addEventListener('abort',close,{once:true})
  const cancel=()=>{if(!authenticated)close()}
  child.once('closed',cancel)
  wc.once('render-process-gone',cancel)
  try{
    await child.loadFile(page)
    await wc.executeJavaScriptInIsolatedWorld(101,[{code:`
      document.title='TermDesk · YubiKey 登录'
      document.querySelector('h1').textContent='使用 YubiKey 登录'
      document.querySelector('dl').textContent=${JSON.stringify(new URL(address).origin)}
      document.getElementById('status').textContent='请插入已绑定的钥匙。指示灯闪烁时请触摸钥匙。'
      document.getElementById('approve').hidden=true
      document.getElementById('cancel').onclick=()=>window.close()
      window.onkeydown=e=>{if(e.key==='Escape')window.close()}
    `}])
    pending.throwIfAborted()
    child.show()
    proc.stdin.write(JSON.stringify({Endpoint:'wss'+address.slice(5)+'/api/v1/desktop/channel',Instance:identity.instance,Public:identity.public_key,SSHKey:sshKey,TLSCertificate:tls.der,PrivateIssuer:tls.privateIssuer})+'\n')
    let reply=await receive()
    if(reply.request_pin===true){
      const prompt=wc.executeJavaScriptInIsolatedWorld(101,[{code:`new Promise(resolve=>{
        const input=document.getElementById('pin'),button=document.getElementById('approve')
        input.parentElement.firstChild.textContent='9A 登录 PIN '
        input.parentElement.hidden=false
        input.focus()
        document.getElementById('status').textContent='YubiKey 请求验证登录 PIN。'
        button.hidden=false;button.textContent='验证 PIN'
        input.oninput=()=>{const n=new TextEncoder().encode(input.value).length;button.disabled=n<6||n>8}
        button.onclick=e=>{if(!e.isTrusted||button.disabled)return
          button.disabled=true;input.disabled=true;resolve(input.value);input.value=''
          document.getElementById('status').textContent='指示灯闪烁时请触摸钥匙。'}
      })`}])
      const pin=await Promise.race([prompt,new Promise<never>((_,reject)=>child.once('closed',()=>reject(new Error('登录已取消'))))])
      pending.throwIfAborted()
      const bytes=Buffer.from(JSON.stringify({PIN:pin})+'\n')
      proc.stdin.write(bytes,()=>bytes.fill(0))
      reply=await receive()
    }
    pending.throwIfAborted()
    if(reply.status!==200||closed)throw new Error('登录未完成')
    authenticated=true
  }catch(e){close();throw e}
  finally{pending.removeEventListener('abort',close);if(!child.isDestroyed())child.destroy()}
  let tail=Promise.resolve()
  function send(url:string,init:RequestInit){
    const task=tail.then(async()=>{
      init.signal?.throwIfAborted()
      if(closed||!url.startsWith(address+'/api/v1/'))throw new Error('加密连接无效')
      const headers=new Headers(init.headers)
      // A lock stops the caller and all queued requests, but one dispatched
      // RPC may already be on the wire. Read and discard its response first
      // so the signed-in channel can deliver the mode-close cleanup request.
      const abort=()=>{if(!signal.aborted)close()}
      init.signal?.addEventListener('abort',abort,{once:true})
      try{
        proc.stdin.write(JSON.stringify({path:url.slice(address.length+7),method:init.method,
          key:headers.get('Idempotency-Key')||'',body:init.body?JSON.parse(String(init.body)):undefined})+'\n')
        const reply=await receive()
        return new Response(reply.body?Buffer.from(reply.body,'base64'):null,{status:reply.status})
      }catch(e){close();throw e}
      finally{init.signal?.removeEventListener('abort',abort)}
    })
    tail=task.then(()=>{},()=>{})
    return task
  }
  return {send,close}
}
