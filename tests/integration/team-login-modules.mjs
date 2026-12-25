import ts from 'typescript'
import {readFileSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'

export async function loginModules(dir){
  for(const name of ['trust','tls','login']){
    const source=readFileSync(new URL('../../src/main/team/'+name+'.ts',import.meta.url),'utf8')
    const code=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.ESNext,target:ts.ScriptTarget.ES2022}})
    writeFileSync(join(dir,name+'.mjs'),code.outputText.replace("'./login'","'./login.mjs'").replace("'./trust'","'./trust.mjs'"))
  }
  return {...await import(pathToFileURL(join(dir,'login.mjs'))),...await import(pathToFileURL(join(dir,'tls.mjs')))}
}

// Install the disposable CTAP2 key before the isolated credential call.
// This function is also passed to Playwright's ElectronApplication.evaluate.
export function armTeamKey({app},credential){
  app.once('web-contents-created',(_event,wc)=>{
    const execute=wc.executeJavaScriptInIsolatedWorld.bind(wc)
    wc.executeJavaScriptInIsolatedWorld=async(...args)=>{
      if(!/^https:\/\/localhost:\d+\/[a-f0-9]{32}\/api\/v1\/auth\/policy$/.test(wc.getURL()))throw Error('Unexpected credential origin')
      wc.debugger.attach()
      await wc.debugger.sendCommand('WebAuthn.enable')
      const {authenticatorId}=await wc.debugger.sendCommand('WebAuthn.addVirtualAuthenticator',{options:{
        protocol:'ctap2',transport:'usb',hasUserVerification:true,isUserVerified:true,
        automaticPresenceSimulation:true,hasResidentKey:true}})
      await wc.debugger.sendCommand('WebAuthn.addCredential',{authenticatorId,credential})
      return execute(...args)
    }
  })
}
