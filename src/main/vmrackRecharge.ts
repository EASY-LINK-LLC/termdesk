import type {VmrackKeys} from '../shared/vmrack'
import {validRecharge,type RechargeReceipt} from '../shared/vmrackRecharge'
import {VmrackBusinessError,purchaseRequest} from './vmrack'

export async function createRecharge(keys:VmrackKeys,network:unknown,dollars:unknown,signal:AbortSignal,send:typeof fetch=fetch):Promise<RechargeReceipt>{
  if(network!==1&&network!==2)throw new Error('请选择充值网络')
  if(typeof dollars!=='string'||!/^([1-9]\d{0,15})$/.test(dollars))throw new Error('请输入正整数美元金额')
  try{
    const data=await purchaseRequest(keys,'/v1/cloud/purchases/digital-wallet',signal,send,{price:dollars+'00',network})
    const returned=Number(data.network)
    if(returned!==1&&returned!==2)throw new Error('平台未返回有效网络')
    const row={id:data.order_id as string,amount:data.digital_wallet_price as string,network:returned as 1|2,expires:Number(data.expire_time)*1000}
    const address=data.digital_wallet_address
    if(!validRecharge(row)||typeof address!=='string'||!(returned===1?/^0x[a-fA-F0-9]{40}$/:/^T[1-9A-HJ-NP-Za-km-z]{33}$/).test(address)
      ||(data.exist!==undefined&&typeof data.exist!=='boolean')||(!data.exist&&returned!==network))throw new Error('平台返回的充值单无效')
    if(row.expires<=Date.now())throw new Error('平台返回的充值单已过期')
    return {...row,address,existing:data.exist===true}
  }catch(e){if(e instanceof VmrackBusinessError)throw e;throw new Error((e instanceof Error?e.message:'请求失败')+'。未取得有效收款信息，请先核对账号充值记录，勿重复提交或转账。')}
}
