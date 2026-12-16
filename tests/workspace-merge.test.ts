import { expect, it } from 'vitest'
import { createEmptyWorkspace, type Host } from '../src/shared/model'
import { mergeWorkspace } from '../src/shared/workspaceMerge'
import { supervisorTemplate } from '../src/shared/supervisorConfig'

const empty = createEmptyWorkspace()
const host:Host = { id:'one', name:'One', address:'example.test', username:'user', port:22, group:'', tags:[], note:'', favorite:false, auth:'key' }
const base = { ...empty, hosts:[host] }

it('shares the Supervisor template across host edits and detects conflicting template changes',()=>{
  const saved={...empty,supervisorTemplate}
  expect(mergeWorkspace(empty,base,saved)).toEqual({...base,supervisorTemplate})
  expect(mergeWorkspace(empty,saved,base)).toEqual({...base,supervisorTemplate})
  expect(()=>mergeWorkspace(empty,{...saved,supervisorTemplate:supervisorTemplate+'; edit'},saved)).toThrow('其他窗口')
})

it('keeps independent additions made from the same window snapshot', () => {
  const other = { ...host, id:'two' }
  const edit = { ...empty, hosts:[other] }
  expect(mergeWorkspace(empty,edit,base).hosts).toEqual([host,other])
})

it('rejects a conflicting edit or deletion, and accepts an identical retry', () => {
  const current = { ...base, hosts:[{...host,name:'Updated'}] }
  expect(() => mergeWorkspace(base,{...base,hosts:[{...host,name:'Different'}]},current)).toThrow('其他窗口')
  expect(() => mergeWorkspace(base,empty,current)).toThrow('其他窗口')
  expect(mergeWorkspace(base,current,current)).toEqual(current)
})

it('validates combined edits against the latest group tree', () => {
  const previous = { ...empty, groups:['Legacy'] }
  const edit = { ...previous, hosts:[{...host,group:'Legacy'}] }
  expect(() => mergeWorkspace(previous,edit,empty)).toThrow()
  expect(mergeWorkspace(previous,edit,{...previous,groups:['Legacy','Other']}).groups).toEqual(['Legacy','Other'])
})

it('merges independent Nginx presets across windows and rejects conflicts',()=>{
  const a={...base,nginxTemplates:{'http-static':'server { listen 80; }'}}
  const b={...base,nginxTemplates:{'https-proxy':'server { listen 443 ssl; }'}}
  expect(mergeWorkspace(base,a,b).nginxTemplates).toEqual({...a.nginxTemplates,...b.nginxTemplates})
  expect(()=>mergeWorkspace(base,a,{...base,nginxTemplates:{'http-static':'server {}'}})).toThrow('其他窗口')
})
