import {expect,it,vi} from 'vitest'
import {createRecharge} from '../src/main/vmrackRecharge'
const keys={region:'la' as const,accessKey:'test',secretKey:'secret'}
const signal=new AbortController().signal
const fixture={order_id:'2013000000000000001',network:1,digital_wallet_price:'99.98',expire_time:String(Math.floor(Date.now()/1000)+300),digital_wallet_address:'0x'+'a'.repeat(40)}
it('sends integer cents once and preserves the existing order network and exact amount',async()=>{
  const send=vi.fn<typeof fetch>(async()=>Response.json({...fixture,exist:true}))
  const result=await createRecharge(keys,2,'100',signal,send)
  expect(JSON.parse(String(send.mock.calls[0][1]?.body))).toEqual({price:'10000',network:2})
  expect(result).toMatchObject({existing:true,network:1,amount:'99.98',address:fixture.digital_wallet_address})
  expect(send).toHaveBeenCalledTimes(1)
})
it('rejects invalid inputs without a request',async()=>{
  const send=vi.fn<typeof fetch>()
  for(const [n,v] of [[0,'20'],[1,'-1'],[2,'0'],[1,'2.50']])await expect(createRecharge(keys,n,v,signal,send)).rejects.toThrow()
  expect(send).not.toHaveBeenCalled()
})
it('never exposes expired, malformed or mismatched transfer instructions or retries a failed request',async()=>{
  for(const patch of [{expire_time:'1'},{digital_wallet_price:'0.00'},{network:2},{digital_wallet_address:'bad'},{order_id:''}]){
    const send=vi.fn<typeof fetch>(async()=>Response.json({...fixture,...patch}))
    await expect(createRecharge(keys,1,'100',signal,send)).rejects.toThrow('未取得有效收款信息')
    expect(send).toHaveBeenCalledTimes(1)
  }
  const fail=vi.fn<typeof fetch>(async()=>{throw Error('timeout')})
  await expect(createRecharge(keys,1,'100',signal,fail)).rejects.toThrow('勿重复提交')
  expect(fail).toHaveBeenCalledTimes(1)
})
