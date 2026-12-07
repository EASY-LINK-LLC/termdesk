import { expect, it } from 'vitest'
import { createEmptyWorkspace, type Host } from '../src/shared/model'
import { mergeWorkspace } from '../src/shared/workspaceMerge'

const empty = createEmptyWorkspace()
const host:Host = { id:'one', name:'One', address:'example.test', username:'user', port:22, group:'', tags:[], note:'', favorite:false, auth:'key' }
const base = { ...empty, hosts:[host] }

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
