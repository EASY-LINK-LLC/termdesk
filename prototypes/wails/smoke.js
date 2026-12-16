import {ipcRenderer} from './transport.js'

ipcRenderer.invoke('lab:mode').then(async smoke=>{
  if(smoke){
    const {verify,verifyDesktop}=await import('./verify.js')
    return smoke==='desktop'?verifyDesktop():verify()
  }
})
