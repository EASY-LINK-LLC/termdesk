export interface RechargeRecord { id:string; network:1|2; amount:string; expires:number }
export interface RechargeReceipt extends RechargeRecord { address:string; existing:boolean }
export const networkNames={1:'Ethereum（ERC20）',2:'TRON（TRC20）'} as const
export function validRecharge(row:RechargeRecord){
  return row&&typeof row.id==='string'&&/^[1-9]\d{0,19}$/.test(row.id)&&(row.network===1||row.network===2)
    &&typeof row.amount==='string'&&/^(0|[1-9]\d{0,17})\.\d{2}$/.test(row.amount)&&row.amount!=='0.00'
    &&Number.isSafeInteger(row.expires)&&row.expires>0&&row.expires<=8640000000000000
}
