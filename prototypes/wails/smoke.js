import {ipcRenderer} from './transport.js'
import {notify} from '../../src/renderer/src/tips'

ipcRenderer.invoke('lab:mode').then(async smoke=>{
  if(smoke){
    const {verify}=await import('./verify.js')
    return verify()
  }
  const gate=document.querySelector('.security-gate')
  if(gate)notify('Wails 技术验证版仅使用临时数据，退出后清空。请勿输入真实密码。','warning',gate,Date.now()+7000)
})
