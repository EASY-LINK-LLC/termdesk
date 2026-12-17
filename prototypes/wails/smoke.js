import {ipcRenderer} from './transport.js'

ipcRenderer.invoke('desktop:ready').then(async smoke=>{
  if(smoke){
    const {verify,verifyDesktop,verifyPeer}=await import('./verify.js')
    if(smoke==='peer')return verifyPeer()
    return smoke==='desktop'?verifyDesktop():verify()
  }
})
