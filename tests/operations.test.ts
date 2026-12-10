import { describe,expect,it } from 'vitest'
import { NetworkRates, formatRate } from '../src/shared/networkRates'
import { parseRule,parseTemplates,newRule,listPort,listRules,blocksCurrentSsh,ruleLabel } from '../src/shared/operations'
import { createEmptyWorkspace,parseWorkspace } from '../src/shared/model'
import { mergeWorkspace } from '../src/shared/workspaceMerge'

describe('network observations',()=>{
 const sample=(time:number,tx:string,rx:string,index=1)=>({time,defaultName:'eth0',interfaces:[{name:'eth0',index,tx,rx}]})
 it('uses counter deltas and actual intervals, including counters beyond Number precision',()=>{
   const rates=new NetworkRates()
   expect(rates.update(sample(10,'9007199254740993','100'),'eth0').rows).toEqual([])
   expect(rates.update(sample(12,'9007199254741993','200'),'eth0').rows[0]).toEqual({live:4000,average:4000,peak:4000})
   expect(rates.update(sample(16,'9007199254742993','400'),'eth0').rows[0]).toEqual({live:2000,average:16000/6,peak:4000})
   expect(rates.update(sample(17,'1','2'),'eth0').rows).toEqual([])
   expect(rates.update(sample(18,'20','30',7),'eth0').rows).toEqual([])
 })
 it('formats decimal bit rates',()=>{expect([1000,1e6,1e9].map(formatRate)).toEqual(['1.00 Kb/s','1.00 Mb/s','1.00 Gb/s'])})
})
describe('firewall templates',()=>{
 const template=(id:string)=>({id,name:id,rules:[newRule()]})
 it('round-trips templates and reads legacy workspace records',()=>{
   expect(parseWorkspace(createEmptyWorkspace()).firewallTemplates).toBeUndefined()
   const store={...createEmptyWorkspace(),firewallTemplates:[template('web')]}
   expect(parseWorkspace(JSON.parse(JSON.stringify(store)))).toEqual(store)
 })
 it('preserves outbound templates and treats a missing direction as inbound',()=>{
   const rule = newRule('out')
   expect(parseTemplates([{id:'dns',name:'DNS',rules:[rule]}])[0].rules[0]).toEqual(rule)
   const {direction,...legacy}=rule
   expect(parseRule(legacy).direction).toBe('in')
   expect(()=>parseRule({...rule,direction:'forward'})).toThrow()
 })
 it('merges independent edits and detects conflicts across windows',()=>{
   const base={...createEmptyWorkspace(),firewallTemplates:[template('a')]}
   const edited={...base,firewallTemplates:[template('a'),template('b')]}
   const latest={...base,firewallTemplates:[{...template('a'),name:'renamed'}]}
   expect(mergeWorkspace(base,edited,latest).firewallTemplates?.map(t=>t.name)).toEqual(['renamed','b'])
   expect(()=>mergeWorkspace(base,{...base,firewallTemplates:[]},latest)).toThrow('其他窗口')
 })
 it('rejects malformed CIDRs, ambiguous addresses, invalid ports and duplicate template names',()=>{
   for(const source of ['192.0.2.99/24','0.0.0.0/33','001.1.1.1','any','10.0.0.999'])expect(()=>parseRule({...newRule(),source})).toThrow()
   expect(()=>parseRule({...newRule(),port:0})).toThrow()
   expect(()=>parseTemplates([template('a'),{...template('b'),name:'a'}])).toThrow()
 })
})

it('round-trips address lists, diagnoses invalid lines and separates scopes',()=>{
  const rules=listRules('192.0.2.10\r\n\n192.0.2.10/32\n198.51.100.0/24','blocklist',listPort(''),'tcp')
  const t={id:'deny',name:'黑名单',type:'blocklist',rules}
  expect(parseTemplates([t])).toEqual([t])
  expect(rules.map(r=>[r.action,r.port])).toEqual([['deny',null],['deny',null]])
  expect(()=>listRules('192.0.2.1\n192.0.2.256/24','allowlist',443,'tcp')).toThrow('第 2 行')
  expect(()=>listPort('0')).toThrow()
  expect(()=>parseTemplates([{...t,type:'allowlist'}])).toThrow()
  expect(blocksCurrentSsh(rules[1],22,'198.51.100.15')).toBe(true)
  expect(blocksCurrentSsh(rules[1],22,'192.0.2.1')).toBe(false)
  expect(ruleLabel({...rules[0],zone:'public'})).not.toBe(ruleLabel({...rules[0],zone:'work'}))
  expect(()=>parseRule({...rules[0],iface:'eth+'})).toThrow()
})

it.each(['allowlist','blocklist'] as const)('normalizes /24 entries before counting unique %s rules',type=>{
  const input=Array.from({length:256},(_,n)=>'192.168.0.'+n+'/24')
  input.push('199.222.22.1/24','88.22.11.255/24','192.168.0.1')
  const rules=listRules(input.join('\n'),type,443,'tcp')
  expect(rules.map(r=>r.source)).toEqual(['192.168.0.0/24','199.222.22.0/24','88.22.11.0/24','192.168.0.1'])
  expect(parseTemplates([{id:'vpn',name:'VPN',type,rules}])[0].rules).toEqual(rules)
  for (const invalid of ['192.168.0.01/24','192.168.0.256/24','256.168.0.1/24','192.168.0.1/33','192.168.0.1/16']) {
    expect(()=>listRules(invalid,type,443,'tcp')).toThrow('第 1 行')
  }
})

it('keeps ALL/22 distinct from ALL ports and protects the current SSH connection', () => {
  const rule = parseRule({...newRule(), protocol:'all', port:22, action:'deny'})
  expect(rule.protocol).toBe('all')
  expect(rule.port).toBe(22)
  expect(ruleLabel(rule)).not.toBe(ruleLabel({...rule, port:null}))
  expect(blocksCurrentSsh(rule, 22, '192.0.2.1')).toBe(true)
  expect(blocksCurrentSsh(rule, 2222, '192.0.2.1')).toBe(false)
  expect(blocksCurrentSsh({...rule, direction:'out'}, 22, '192.0.2.1')).toBe(false)
  expect(() => parseRule({...rule, port:65536})).toThrow()
})
