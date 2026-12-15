import type {BrowserWindow} from 'electron'
import page from './vmrackMetalConfirm.html?asset'
import {confirmVmrack} from './vmrackConfirmation'

interface Confirmation {account:string;amount:string;term:string;rows:[string,string][]}
export function confirmMetalPurchase(parent:BrowserWindow,signal:AbortSignal,data:Confirmation){
  const {rows,...fields}=data
  return confirmVmrack(parent,signal,{page,title:'确认购买裸金属服务器',width:460,height:442,fields,rows})
}
