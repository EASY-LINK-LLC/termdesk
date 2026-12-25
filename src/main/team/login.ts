import {randomUUID} from 'node:crypto'
import {type BrowserWindow,WebContentsView,dialog,session} from 'electron'
import type {TeamCredentials,TeamLoginPolicy} from '../../shared/team'

const permits=new WeakMap<Electron.Session,{url:string;expires:number;used:boolean}>()

// Never share a storage partition, preload, permission grants or navigation with the workspace.
export function newTeamSession(origin:string){
  const web=session.fromPartition('opsdesk-'+randomUUID(),{cache:false})
  web.setPermissionRequestHandler((_wc,_permission,callback)=>callback(false))
  web.setPermissionCheckHandler(()=>false)
  web.on('will-download',event=>event.preventDefault())
  web.webRequest.onHeadersReceived((details,callback)=>{
    if(details.resourceType==='mainFrame'){
      // The only document for hardware APIs is inert JSON from the verified origin.
      const headers=details.responseHeaders??{}
      const mime=Object.entries(headers).find(([key])=>key.toLowerCase()==='content-type')?.[1]
      if(details.url!==origin+'/api/v1/auth/policy'||details.statusCode!==200||mime?.length!==1||
         mime[0].split(';')[0].trim().toLowerCase()!=='application/json')return callback({cancel:true})
      return callback({responseHeaders:{...headers,'Content-Security-Policy':["script-src 'none'; object-src 'none'; frame-src 'none'",...(headers['Content-Security-Policy']||[])]}})
    }
    if(details.url===origin+'/api/v1/auth/piv/options'&&details.method==='POST'){
      permits.delete(web)
      const header=Object.entries(details.responseHeaders??{}).find(([k])=>k.toLowerCase()==='x-opsdesk-piv-port')?.[1]
      const port=header?.[0]??''
      if(details.statusCode===200&&header?.length===1&&/^[1-9][0-9]{0,4}$/.test(port)&&Number(port)<=65535){
        const url=new URL(origin)
        url.port=port
        if(url.origin!==new URL(origin).origin)permits.set(web,{url:url.origin+'/piv',expires:Date.now()+90000,used:false})
      }
    }
    callback({})
  })
  web.webRequest.onBeforeRequest((details,cb)=>{
    let allowed=false
    try{allowed=new URL(details.url).origin===new URL(origin).origin&&details.url.startsWith(origin+'/api/v1/')}catch{/* Reject malformed URLs. */}
    if(details.resourceType==='mainFrame')allowed=details.url===origin+'/api/v1/auth/policy'&&details.method==='GET'
    const permit=permits.get(web)
    if(permit&&!permit.used&&permit.expires>Date.now()&&details.url===permit.url&&details.method==='POST'&&details.resourceType==='xhr'){
      permit.used=true
      allowed=true
    }
    cb({cancel:!allowed})
  })
  return web
}

async function auth(web:Electron.Session,origin:string,signal:AbortSignal,path:string,body?:unknown){
  const deadline=AbortSignal.any([signal,AbortSignal.timeout(15000)])
  const response=await web.fetch(origin+'/api/v1/auth/'+path,{
    method:body?'POST':'GET',headers:{'X-OpsDesk-Client':'desktop','Content-Type':'application/json','Accept':'application/json'},
    credentials:'include',cache:'no-store',redirect:'error',signal:deadline,body:JSON.stringify(body)
  }).catch(()=>{throw Error('无法连接团队登录服务，请检查网络及证书')})
  signal.throwIfAborted()
  if(response.status===429)throw Error('登录过于频繁，请稍后重试')
  if(response.status===403||response.status===401||response.status===422)
    throw Error(path==='password'?'账号或密码错误，或不允许密码登录':'团队验证失败，请检查登录方式和钥匙')
  if(!response.ok)throw Error('团队登录服务暂不可用')
  const data=await response.json().catch(()=>null)
  signal.throwIfAborted()
  if(!data||typeof data!=='object'||Array.isArray(data))throw Error('团队登录响应无效')
  return {status:response.status,data}
}

export async function loginPolicy(web:Electron.Session,origin:string,signal:AbortSignal):Promise<TeamLoginPolicy>{
  const {data,status}=await auth(web,origin,signal,'policy')
  if(data.initialized===false||data.mode==='pending')throw Error('请先在 OpsDesk 管理端完成首次设置')
  if(status!==200||data.initialized!==true||!['account','hardware'].includes(data.mode))throw Error('无法识别团队登录方式')
  return {id:randomUUID(),site:new URL(origin).origin,mode:data.mode,piv:data.mode==='account'&&data.piv_ready===true}
}

// WebAuthn and the client-certificate POST need the verified HTTPS origin.
// No remote UI, script, preload or new window is involved.
async function hardwareProof(parent:BrowserWindow,web:Electron.Session,origin:string,signal:AbortSignal,code:string){
  signal.throwIfAborted()
  const view=new WebContentsView({webPreferences:{session:web,nodeIntegration:false,contextIsolation:true,sandbox:true,devTools:false}})
  const wc=view.webContents
  const policyURL=origin+'/api/v1/auth/policy'
  parent.contentView.addChildView(view)
  view.setBounds({x:0,y:0,width:0,height:0})
  wc.setWindowOpenHandler(()=>({action:'deny'}))
  wc.on('will-navigate',event=>event.preventDefault())
  wc.on('will-redirect',event=>event.preventDefault())
  const picker=new AbortController()
  const selectAccount=async (_event:Electron.Event,details:Electron.SelectWebauthnAccountDetails,done:(id?:string)=>void)=>{
    let selected:string|undefined
    try{
      const {frame,accounts,relyingPartyId}=details
      if(signal.aborted||wc.isDestroyed()||!frame||frame!==wc.mainFrame||
        frame.url!==policyURL||relyingPartyId!==new URL(origin).hostname||!accounts.length)return
      if(accounts.length===1){
        selected=accounts[0].credentialId
      }else{
        const labels=accounts.map(({name,displayName},i)=>String(i+1)+' · '+(name||displayName||'通行密钥'))
        const {response}=await dialog.showMessageBox(parent,{
          type:'question',message:'选择 OpsDesk 通行密钥',detail:relyingPartyId,
          buttons:[...labels,'取消'],cancelId:labels.length,defaultId:labels.length,signal:picker.signal
        })
        selected=accounts[response]?.credentialId
      }
    }catch{
      // Closing the window or cancelling the native picker ends this request.
    }finally{
      done(signal.aborted||picker.signal.aborted||wc.isDestroyed()?undefined:selected)
    }
  }
  wc.on('select-client-certificate',async(event,authority,certs,done)=>{
    event.preventDefault()
    let selected:Electron.Certificate|undefined
    try{
      const permit=permits.get(web)
      // Electron 43 supplies host:port, including the port for HTTPS defaults.
      if(!permit?.used||permit.expires<=Date.now())return
      const peer=new URL(permit.url)
      if(authority!==peer.hostname+':'+(peer.port||'443')||
        signal.aborted||wc.isDestroyed()||wc.getURL()!==policyURL||!certs.length)return
      const labels=certs.map((cert,i)=>String(i+1)+' · '+cert.subjectName.slice(0,60)+' · '+cert.fingerprint.slice(-12))
      const {response}=await dialog.showMessageBox(parent,{type:'question',message:'选择 PIV 登录证书',
        detail:new URL(permit.url).origin,buttons:[...labels,'取消'],defaultId:labels.length,cancelId:labels.length,signal:picker.signal})
      if(permit===permits.get(web)&&permit.expires>Date.now()&&!signal.aborted&&!wc.isDestroyed())selected=certs[response]
    }catch{/* Never default to a different certificate. */}
    finally{
      // Electron 43.8.10 crashes in OnClientCertificateSelected on a zero-argument call.
      const finish=done as (cert:Electron.Certificate|null)=>void
      finish(selected??null)
    }
  })
  web.on('select-webauthn-account',selectAccount)
  const close=()=>{
    picker.abort()
    if(!parent.isDestroyed())parent.contentView.removeChildView(view)
    if(!wc.isDestroyed())wc.close()
  }
  const deadline=AbortSignal.any([signal,AbortSignal.timeout(90000)])
  try{
    return await new Promise<unknown>((resolve,reject)=>{
      const fail=()=>reject(Error('钥匙验证未完成，请检查钥匙、证书和登录设置后重试'))
      deadline.addEventListener('abort',()=>reject(Error(signal.aborted?'已取消团队登录':'钥匙验证超时')),{once:true,signal:picker.signal})
      wc.once('render-process-gone',fail)
      wc.once('destroyed',fail)
      void wc.loadURL(policyURL).then(()=>{
        deadline.throwIfAborted()
        if(wc.getURL()!==policyURL)throw Error()
        wc.focus()
        return wc.executeJavaScriptInIsolatedWorld(101,[{code}],true)
      }).then(resolve,fail)
    })
  }finally{
    web.off('select-webauthn-account',selectAccount)
    close()
    if(!parent.isDestroyed())parent.webContents.focus()
  }
}

export async function authenticate(parent:BrowserWindow,web:Electron.Session,origin:string,signal:AbortSignal,
  policy:TeamLoginPolicy,input:TeamCredentials):Promise<TeamLoginPolicy|undefined>{
  const request=(path:string,body:unknown)=>auth(web,origin,signal,path,body)
  const invalid=()=>Error('登录方式已变更，请重新连接')
  if(!input||!!policy.binding!==(input.method==='enroll'))throw invalid()
  if(input.method==='password'&&policy.mode==='account'){
    if(typeof input.user!=='string'||!input.user.trim()||typeof input.password!=='string'||!input.password||
      Buffer.byteLength(input.password)>256)throw Error('请检查账号和密码')
    const user=input.user.trim()
    const {status,data}=await request('password',{user_id:user,password:input.password})
    if(status===202&&data.binding_required===true){
      if(!policy.piv)throw Error('此账号需绑定 9A，请联系管理员启用 PIV 登录')
      return {...policy,id:randomUUID(),binding:user}
    }
    if(status!==200||data.binding_required)throw invalid()
    return
  }
  if(input.method==='hardware'&&policy.mode==='hardware'){
    const {data:{challenge_id,publicKey},status}=await request('webauthn/options',{choose:true})
    if(status!==200||!challenge_id||!publicKey||publicKey.rpId!==new URL(origin).hostname)throw invalid()
    const credential=await hardwareProof(parent,web,origin,signal,`
      (async()=>{
        const publicKey=PublicKeyCredential.parseRequestOptionsFromJSON(${JSON.stringify(publicKey)})
        const key=await navigator.credentials.get({publicKey})
        return key.toJSON()
      })()`)
    if(!credential||(await request('webauthn/verify',{challenge_id,credential,remember:false})).status!==200)throw invalid()
    return
  }
  if((input.method==='piv'||input.method==='enroll')&&policy.piv){
    try{
      const {data:{challenge_id,endpoint},status}=await request('piv/options',{purpose:policy.binding?'enroll':'login',target:''})
      const permit=permits.get(web)
      if(status!==200||typeof challenge_id!=='string'||!challenge_id||!permit||permit.url!==endpoint||permit.used)throw invalid()
      const body=JSON.stringify({challenge_id})
      const verified=await hardwareProof(parent,web,origin,signal,`
        (async()=>{
          const response=await fetch(${JSON.stringify(endpoint)},{method:'POST',credentials:'include',
            redirect:'error',cache:'no-store',body:${JSON.stringify(body)}})
          return response.ok&&(await response.json()).verified===true
        })()`)
      if(verified!==true||!permit.used)throw Error('PIV 验证失败，请检查 9A 证书')
      const result=await request('piv/verify',{challenge_id,user_id:policy.binding})
      if(policy.binding){
        if(result.status!==201||result.data.enrolled!==true)throw invalid()
        return {...policy,id:randomUUID(),binding:undefined}
      }
      if(result.status!==200)throw invalid()
      return
    }finally{permits.delete(web)}
  }
  throw invalid()
}
