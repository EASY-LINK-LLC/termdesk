import {X509Certificate} from 'node:crypto'
import {isIP} from 'node:net'
import {join} from 'node:path'
import {app,dialog,safeStorage,type BrowserWindow} from 'electron'
import {newTeamSession} from './login'
import {certificateStore} from './trust'

export type ServerTLS={der:string;privateIssuer:boolean}

function serverLeaf(request:Electron.Request,site:URL){
  const host=site.hostname.replace(/^\[|\]$/g,'')
  if(request.hostname.replace(/^\[|\]$/g,'')!==host||
    (request.errorCode!==0&&request.errorCode!==-202))
    throw Error('HTTPS 证书验证失败，请核对地址、有效期和证书状态')
  const leaf=new X509Certificate(request.certificate.data)
  const now=Date.now()
  if(!(Date.parse(leaf.validFrom)<=now&&now<Date.parse(leaf.validTo)))throw Error('HTTPS 证书已过期或尚未生效')
  if(!(isIP(host)?leaf.checkIP(host):leaf.checkHost(host,{subject:'never'})))throw Error('HTTPS 证书与服务器地址不匹配')
  if(leaf.ca||leaf.keyUsage&&!leaf.keyUsage.includes('1.3.6.1.5.5.7.3.1'))throw Error('证书不能用于 HTTPS 服务器认证')
  return leaf
}

// Chromium caches verification failures per partition. When a new leaf
// needs approval, end this handshake and retry in a fresh isolated session.
// No private entry path is sent while the user compares fingerprints.
async function attempt(address:string,approved:string|undefined,signal:AbortSignal){
  signal.throwIfAborted()
  const site=new URL(address)
  const web=newTeamSession(address)
  let accepted:ServerTLS|undefined
  let candidate:{leaf:X509Certificate;privateIssuer:boolean}|undefined
  let failure:unknown
  web.setCertificateVerifyProc((request,done)=>{
    let result=-2
    try{
      signal.throwIfAborted()
      const leaf=serverLeaf(request,site)
      const privateIssuer=request.errorCode===-202
      if(leaf.fingerprint256!==approved){
        if(!accepted)candidate={leaf,privateIssuer}
      }else if(!accepted||!privateIssuer||accepted.privateIssuer){
        accepted??={der:leaf.raw.toString('base64'),privateIssuer}
        // Keep system verification unless the only exception is an unknown issuer.
        result=privateIssuer?0:-3
      }
    }catch(error){failure=error}
    done(result)
  })
  try{
    const response=await web.fetch(address+'/api/v1/desktop/info',{cache:'no-store',redirect:'error',credentials:'omit',
      signal:AbortSignal.any([signal,AbortSignal.timeout(12000)])})
    if(!accepted)throw Error('未能核对 OpsDesk 服务器证书')
    if(!response.ok)throw Error('无法读取团队通信设置，请核对服务器地址')
    signal.throwIfAborted()
    const info:unknown=await response.json()
    signal.throwIfAborted()
    return {web,info,tls:accepted}
  }catch(error){
    await closeTeamSession(web)
    signal.throwIfAborted()
    if(failure)throw failure
    if(candidate&&!accepted)return {candidate}
    throw error
  }
}

export async function closeTeamSession(web:Electron.Session){
  await Promise.allSettled([web.clearData().catch(()=>web.clearStorageData()),web.closeAllConnections()])
  web.setCertificateVerifyProc(null)
}

export async function fetchTeamInfo(parent:BrowserWindow,address:string,signal:AbortSignal){
  const site=new URL(address)
  const store=certificateStore(join(app.getPath('userData'),'team-https'),safeStorage,site.origin)
  const previous=store.previous?.sha256
  const first=await attempt(address,previous,signal)
  if(!first.candidate)return first
  const {leaf,privateIssuer}=first.candidate
  const sha256=leaf.fingerprint256
  const detail=[site.origin,privateIssuer&&'系统无法验证此证书的签发机构。',
    previous?'证书已变化。未向管理员核实换证和新指纹前，请取消连接。':'请通过独立渠道向管理员核对指纹。',
    previous&&'原 SHA-256 指纹\n'+previous,'当前 SHA-256 指纹\n'+sha256,
    '有效期至 '+new Date(leaf.validTo).toLocaleString(),'确认后仅在本机 TermDesk 中记住此证书。'].filter(Boolean).join('\n\n')
  const {response}=await dialog.showMessageBox(parent,{type:previous||privateIssuer?'warning':'question',
    message:previous?'OpsDesk 服务器证书已更换':'是否信任 OpsDesk 服务器证书？',detail,
    buttons:['取消',previous?'已核对，信任新证书':'已核对，信任并连接'],defaultId:0,cancelId:0,signal})
  signal.throwIfAborted()
  if(response!==1)throw Error('已取消连接，未更改证书信任')
  const result=await attempt(address,sha256,signal)
  if(result.candidate)throw Error('确认期间服务器 HTTPS 证书已变化，请重新连接并核对指纹')
  try{
    signal.throwIfAborted()
    store.save({sha256})
    return result
  }catch(error){
    await closeTeamSession(result.web)
    throw error
  }
}
