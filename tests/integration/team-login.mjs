// Run with Electron and an isolated --user-data-dir. Synthetic HTTPS server,
// no real user account, security key or personal TermDesk profile is involved.
import {app,BrowserWindow,dialog} from 'electron'
import {loginModules,armTeamKey} from './team-login-modules.mjs'
import {createServer} from 'node:https'
import {execFileSync} from 'node:child_process'
import {generateKeyPairSync,randomBytes,randomUUID,X509Certificate} from 'node:crypto'
import {mkdtempSync,readFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import assert from 'node:assert/strict'

if(!process.argv.some(s=>s.startsWith('--user-data-dir=')))throw new Error('Use isolated --user-data-dir')
async function run(){
const dir=mkdtempSync(join(tmpdir(),'team-login-'))
const cookie=randomUUID()
let exitCode=1
const timer=setTimeout(()=>app.exit(2),30000)
try{
  const {authenticate,loginPolicy,fetchTeamInfo,closeTeamSession}=await loginModules(dir)
  function issue(san='IP:127.0.0.1,DNS:localhost'){
    const key=join(dir,'fixture-key.pem'),cert=join(dir,'fixture-cert.pem')
    execFileSync('openssl',['req','-x509','-nodes','-newkey','rsa:2048','-days','1','-subj','/CN=localhost',
      '-addext','basicConstraints=critical,CA:FALSE','-addext','subjectAltName='+san,'-keyout',key,'-out',cert],{stdio:'ignore'})
    return {key:readFileSync(key),cert:readFileSync(cert)}
  }
  const first=issue(),second=issue()
  const fingerprint=new X509Certificate(first.cert).fingerprint256
  const replacement=new X509Certificate(second.cert).fingerprint256
  const entry='/'+randomUUID().replaceAll('-','')
  // Simulate the proof service response only. No card or private credential.
  let enroll=false,proofs=0,challengeID='',purpose=''
  const proofServer=createServer(first,async(req,res)=>{
    assert.equal(req.headers.origin,'https://127.0.0.1:'+server.address().port)
    assert.equal(req.method,'POST')
    assert.equal(req.url,'/piv')
    assert(req.headers.cookie?.includes('__Host-opsdesk-piv='+cookie))
    let body=''
    for await(const chunk of req)body+=chunk
    assert.equal(JSON.parse(body).challenge_id,challengeID)
    res.setHeader('Access-Control-Allow-Credentials','true')
    res.setHeader('Access-Control-Allow-Origin',req.headers.origin)
    proofs++
    res.end('{"verified":true}')
  })
  await new Promise(resolve=>proofServer.listen(0,'127.0.0.1',resolve))
  const piv=createServer({...first,requestCert:true},(_req,res)=>res.end('{}'))
  await new Promise(resolve=>piv.listen(0,'127.0.0.1',resolve))
  let requests=0,html=0,hardware=false,verified=false
  const challenge=randomBytes(32).toString('base64url')
  const credentialId=randomBytes(32)
  const server=createServer(first,async(req,res)=>{
    requests++
    res.setHeader('Content-Type','application/json')
    if(req.url===entry+'/api/v1/desktop/info'){
      res.end('{"enabled":false}')
    }else if(req.url===entry+'/api/v1/auth/policy'){
      res.end(JSON.stringify({initialized:true,mode:hardware?'hardware':'account',piv_ready:!hardware}))
    }else if(req.url===entry+'/api/v1/auth/webauthn/options'){
      res.end(JSON.stringify({challenge_id:'test',publicKey:{challenge,rpId:'localhost',userVerification:'required'}}))
    }else if(req.url===entry+'/api/v1/auth/webauthn/verify'){
      let data=''
      for await(const chunk of req)data+=chunk
      const proof=JSON.parse(data)
      const client=JSON.parse(Buffer.from(proof.credential.response.clientDataJSON,'base64url'))
      assert.equal(client.challenge,challenge)
      assert.equal(client.origin,'https://localhost:'+server.address().port)
      assert.equal(proof.credential.id,credentialId.toString('base64url'))
      assert.equal(proof.remember,false)
      verified=true
      res.end('{}')
    }else if(req.url===entry+'/api/v1/auth/piv/options'){
      let data=''
      for await(const chunk of req)data+=chunk
      purpose=JSON.parse(data).purpose
      const port=(enroll?proofServer:piv).address().port
      res.setHeader('X-OpsDesk-PIV-Port',String(port))
      res.setHeader('Set-Cookie','__Host-opsdesk-piv='+cookie+'; Path=/; Secure; HttpOnly; SameSite=Strict')
      challengeID=randomUUID()
      res.end(JSON.stringify({challenge_id:challengeID,endpoint:'https://127.0.0.1:'+port+'/piv'}))
    }else if(req.url===entry+'/api/v1/auth/piv/verify'){
      let data=''
      for await(const chunk of req)data+=chunk
      const proof=JSON.parse(data)
      assert.equal(proof.challenge_id,challengeID)
      assert.equal(proof.user_id,purpose==='enroll'?'test':undefined)
      if(purpose==='enroll')res.writeHead(201).end('{"enrolled":true}')
      else res.end('{}')
    }else if(req.url===entry+'/'){
      html++
      res.writeHead(404).end()
    }else if(req.url===entry+'/api/v1/auth/password'){
      assert.equal(req.headers['x-opsdesk-client'],'desktop')
      assert(!req.headers.origin||req.headers.origin===new URL(origin).origin)
      if(enroll)return res.writeHead(202).end('{"binding_required":true}')
      res.setHeader('Set-Cookie','__Host-opsdesk='+cookie+'; Path=/; Secure; HttpOnly; SameSite=Strict')
      res.end('{}')
    }else if(req.url===entry+'/api/v1/me'){
      res.statusCode=req.headers.cookie==='__Host-opsdesk='+cookie?200:401
      res.end('{}')
    }else{res.statusCode=404;res.end()}
  })
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  await app.whenReady()
  const parent=new BrowserWindow({show:false})
  const origin='https://127.0.0.1:'+server.address().port+entry
  const signal=new AbortController().signal
  const prompts=[]
  let response=0
  dialog.showMessageBox=async(_parent,options)=>{
    prompts.push(options)
    return {response}
  }
  async function connect(){
    const {web}=await fetchTeamInfo(parent,origin,signal)
    await closeTeamSession(web)
  }
  await assert.rejects(connect(),/取消/)
  assert.equal(requests,0)
  assert(prompts[0].detail.includes(fingerprint)&&!prompts[0].detail.includes(entry))
  assert.equal(prompts[0].defaultId,0)
  response=1
  await connect()
  await connect()
  assert.equal(prompts.length,2)
  assert.equal(requests,2)
  console.log('PASS first-use cancellation before HTTP, trust and reconnect')
  server.setSecureContext(issue('DNS:wrong.invalid'))
  await assert.rejects(connect(),/地址/)
  assert.equal(prompts.length,2)
  server.setSecureContext(second)
  response=0
  await assert.rejects(connect(),/取消/)
  assert.equal(requests,2)
  assert(prompts[2].detail.includes(fingerprint)&&prompts[2].detail.includes(replacement))
  server.setSecureContext(first)
  await connect()
  assert.equal(prompts.length,3)
  server.setSecureContext(second)
  response=1
  await connect()
  await connect()
  assert.equal(prompts.length,4)
  console.log('PASS invalid host, old pin retained after cancellation, explicit rotation')
  server.setSecureContext(first)
  const choose=dialog.showMessageBox
  dialog.showMessageBox=async()=>{
    server.setSecureContext(second)
    return {response:1}
  }
  const before=requests
  await assert.rejects(connect(),/确认期间/)
  assert.equal(requests,before)
  dialog.showMessageBox=choose
  await connect()
  assert.equal(prompts.length,4)
  console.log('PASS certificate switched during confirmation rejected before HTTP')
  server.setSecureContext(first)
  const {web:isolated}=await fetchTeamInfo(parent,origin,signal)
  const policy=await loginPolicy(isolated,origin,signal)
  assert.equal(policy.piv,true)
  await authenticate(parent,isolated,origin,signal,policy,{method:'password',user:'test',password:randomUUID()})
  assert.equal(parent.getChildWindows().length,0)
  assert.equal(html,0)
  assert.equal((await isolated.cookies.get({url:origin})).length,1)
  assert.equal((await parent.webContents.session.cookies.get({url:origin})).length,0)
  assert.equal((await isolated.fetch(origin+'/api/v1/me',{credentials:'include',redirect:'error'})).status,200)
  await isolated.clearData()
  assert.equal((await isolated.fetch(origin+'/api/v1/me',{credentials:'include',redirect:'error'})).status,401)
  await isolated.closeAllConnections()
  const {web}=await fetchTeamInfo(parent,origin,signal)
  let selections=0
  dialog.showMessageBox=async(_parent,options)=>{
    if(options.message==='选择 PIV 登录证书'&&options.detail==='https://127.0.0.1:'+piv.address().port)selections++
    return {response:options.cancelId}
  }
  let offered=false
  app.once('web-contents-created',(_event,wc)=>wc.on('select-client-certificate',()=>{offered=true}))
  await assert.rejects(authenticate(parent,web,origin,signal,await loginPolicy(web,origin,signal),{method:'piv'}),/验证/)
  assert.equal(selections,offered?1:0)
  assert.equal(parent.getChildWindows().length,0)
  assert.equal(html,0)
  console.log(offered?'PASS native PIV selector cancelled without crash':'SKIP no client certificate in system store, verified failure handling')
  await web.closeAllConnections()
  enroll=true
  const {web:binding}=await fetchTeamInfo(parent,origin,signal)
  const account=await loginPolicy(binding,origin,signal)
  const required=await authenticate(parent,binding,origin,signal,account,{method:'password',user:'test',password:randomUUID()})
  assert.equal(required.binding,'test')
  await assert.rejects(authenticate(parent,binding,origin,signal,required,{method:'piv'}),/登录方式/)
  const bound=await authenticate(parent,binding,origin,signal,required,{method:'enroll'})
  assert.equal(bound.binding,undefined)
  assert.equal(purpose,'enroll')
  await authenticate(parent,binding,origin,signal,bound,{method:'piv'})
  assert.equal(purpose,'login')
  assert.equal(proofs,2)
  await closeTeamSession(binding)
  proofServer.close()
  console.log('PASS simulated certificate binding and subsequent login, same-host Origin and strict cookie')
  hardware=true
  dialog.showMessageBox=choose
  const host=origin.replace('127.0.0.1','localhost')
  const {web:keys}=await fetchTeamInfo(parent,host,signal)
  const keyPolicy=await loginPolicy(keys,host,signal)
  await assert.rejects(authenticate(parent,keys,host,signal,keyPolicy,{method:'password',user:'u',password:'p'}),/登录方式/)
  parent.show()
  // Hold only the test credential call while exercising native account selection.
  const cancel=new AbortController()
  let choices
  app.once('web-contents-created',(_event,wc)=>{
    wc.executeJavaScriptInIsolatedWorld=()=>{
      const select=relyingPartyId=>new Promise(resolve=>keys.emit('select-webauthn-account',{},{
        frame:wc.mainFrame,relyingPartyId,accounts:[{name:'One',credentialId:'a'},{name:'Two',credentialId:'b'}]
      },resolve))
      choices=(async()=>{
        dialog.showMessageBox=async()=>({response:1})
        assert.equal(await select('other.invalid'),undefined)
        assert.equal(await select('localhost'),'b')
        dialog.showMessageBox=async()=>({response:2})
        assert.equal(await select('localhost'),undefined)
      })().finally(()=>{dialog.showMessageBox=choose;cancel.abort()})
      return new Promise(()=>{})
    }
  })
  await assert.rejects(authenticate(parent,keys,host,cancel.signal,keyPolicy,{method:'hardware'}),/取消/)
  assert(choices)
  await choices
  assert.equal(keys.listenerCount('select-webauthn-account'),0)
  assert.equal(verified,false)
  console.log('PASS account choice, wrong relying party, cancellation and cleanup')
  armTeamKey({app},{credentialId:credentialId.toString('base64'),rpId:'localhost',
    privateKey:generateKeyPairSync('ec',{namedCurve:'prime256v1'}).privateKey.export({type:'pkcs8',format:'der'}).toString('base64'),
    userHandle:randomBytes(16).toString('base64'),signCount:0,isResidentCredential:true})
  await authenticate(parent,keys,host,signal,keyPolicy,{method:'hardware'})
  assert.equal(verified,true)
  assert.equal(keys.listenerCount('select-webauthn-account'),0)
  assert.equal(parent.getChildWindows().length,0)
  assert.equal(html,0)
  await closeTeamSession(keys)
  console.log('PASS virtual WebAuthn, correct origin, no web login or child window')
  piv.close()
  server.close()
  parent.destroy()
  console.log('PASS isolated login, strict session cookie, cleanup')
  exitCode=0
}catch(error){console.error(error)}
finally{
  clearTimeout(timer)
  rmSync(dir,{recursive:true,force:true})
  app.exit(exitCode)
}

}
void run()
