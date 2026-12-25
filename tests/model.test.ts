import { describe, it, expect } from 'vitest'
import { createEmptyWorkspace, parseWorkspace } from '../src/shared/model'
import { groupRows, moveHostGroup, type GroupPlacement, type StoredGroup } from '../src/shared/hostGroups'
import { mergeWorkspace } from '../src/shared/workspaceMerge'
import { createDemo } from './fixtures/workspace'
describe('workspace validation', () => {
  it('starts a new installation with no hosts or groups', () => {
    expect(parseWorkspace(createEmptyWorkspace())).toEqual({ version:1,hosts:[],groups:[],theme:'dark',demo:false })
  })
  it('keeps existing records, including historical demos, unchanged', () => {
    const existing=createDemo()
    existing.hosts.push({...existing.hosts[0],id:'saved-host',name:'My saved host',address:'saved.example',auth:'password'})
    const snapshot=structuredClone(existing)
    expect(parseWorkspace(existing)).toEqual(snapshot)
    expect(existing).toEqual(snapshot)
  })
  it('round trips metadata and discards unexpected credential fields', () => {
    const data = createDemo()
    Object.assign(data.hosts[0], { password: 'must-not-be-persisted' })
    const parsed = parseWorkspace(data)
    expect(parsed.hosts).toHaveLength(8)
    expect(parsed.hosts[0]).not.toHaveProperty('password')
  })
  it.each([0,65536,22.5,NaN])('rejects invalid port %s', port => {
    const data = createDemo(); data.hosts[0].port = port
    expect(() => parseWorkspace(data)).toThrow()
  })
  it('rejects dangling groups and duplicate identities', () => {
    const data = createDemo(); data.hosts[0].group = 'missing'
    expect(() => parseWorkspace(data)).toThrow()
    data.hosts[0].group = ''; data.hosts[1].id = data.hosts[0].id
    expect(() => parseWorkspace(data)).toThrow()
  })
  it('rejects unsupported versions rather than silently resetting data', () => {
    expect(() => parseWorkspace({ ...createDemo(),version:2 })).toThrow()
  })
})

it('round trips RDP domain metadata without persisting secrets and rejects key authentication',()=>{
 const data=createEmptyWorkspace(),host={...createDemo().hosts[0],protocol:'rdp' as const,domain:'LAB',port:3389,auth:'password' as const,password:'never-save'}
 data.hosts=[{...host,group:''}]
 const parsed=parseWorkspace(data)
 expect(parsed.hosts[0]).toMatchObject({protocol:'rdp',domain:'LAB',auth:'password'})
 expect(parsed.hosts[0]).not.toHaveProperty('password')
 expect(()=>parseWorkspace({...data,hosts:[{...data.hosts[0],auth:'key'}]})).toThrow()
 expect(()=>parseWorkspace({...data,hosts:[{...data.hosts[0],protocol:'telnet'}]})).toThrow()
 expect(()=>parseWorkspace({...data,hosts:[{...data.hosts[0],domain:'LAB\nOTHER'}]})).toThrow()
})

describe('nested host groups', () => {
  const nested = Array.from({length:5}, (_, i) => ({id:'g'+i, name:'层'+(i+1), parent:i ? 'g'+(i-1) : ''}))
  const workspace = {...createEmptyWorkspace(), groups:nested, hosts:[{...createDemo().hosts[0],group:'g4'}]}

  it('round trips five levels with stable host references after rename and accepts child-first records', () => {
    const renamed = {...workspace, groups:[...nested.slice(1), {...nested[0], name:'生产 / 上海'}]}
    expect(parseWorkspace(JSON.parse(JSON.stringify(renamed)))).toEqual(renamed)
  })
  it('keeps literal legacy names as roots and permits equal names under different parents', () => {
    const data = {...workspace, groups:['父/组','父组', ...nested.map((g,i) => i===0 ? {...g, parent:'父/组'} : g).slice(0,4), {id:'g4',name:'层1',parent:'父组'}]}
    expect(parseWorkspace(data)).toEqual(data)
  })
  it('rejects excessive depth, cycles, missing parents, duplicate IDs, and same-name siblings', () => {
    for(const group of [{id:'extra',name:'6',parent:'g4'}, {id:'extra',name:'循环',parent:'extra'}, {id:'extra',name:'孤立',parent:'missing'}, {id:'g4',name:'重复',parent:''}, {id:'extra',name:'层2',parent:'g0'}]){
      expect(()=>parseWorkspace({...workspace, groups:[...nested,group]})).toThrow()
    }
  })
})

describe('host group drag and drop', () => {
  const collator = new Intl.Collator('zh-CN',{numeric:true})
  const groups: StoredGroup[] = ['A','B','C',{id:'child',name:'子组',parent:'A'},{id:'leaf',name:'主机组',parent:'child'}]
  const move = (id:string,target:string,placement:GroupPlacement = 'inside') => moveHostGroup(groups,id,target,placement,collator)
  it('retains legacy IDs, nested host assignments and unrelated edits across workspace saves',()=>{
    const host = {...createDemo().hosts[0],group:'leaf'}
    const base = {...createEmptyWorkspace(),groups,hosts:[host]}
    const saved = mergeWorkspace(base,{...base,groups:move('A','B')},{...base,hosts:[{...host,name:'同步'}]})
    expect(saved.hosts).toEqual([{...host,name:'同步'}])
    expect(groupRows(saved.groups).find(g=>g.id==='leaf')?.lineage).toEqual(['B','A','child','leaf'])
    expect(move('child','')[3]).toMatchObject({id:'child',parent:''})
    expect(move('child','A')).toBe(groups)
  })
  it('persists before and after placement independently of the original array order',()=>{
    const base = {...createEmptyWorkspace(),groups}
    for (const [placement, expected] of [['before',['C','A','B']],['after',['A','C','B']]] as const) {
      const saved = mergeWorkspace(base,{...base,groups:move('C','A',placement)},base)
      const rows = groupRows(parseWorkspace(JSON.parse(JSON.stringify(saved))).groups,collator)
      expect(rows.filter(g=>!g.parent).map(g=>g.id)).toEqual(expected)
      expect(rows.find(g=>g.id==='leaf')?.lineage).toEqual(['A','child','leaf'])
    }
    expect(move('A','B','before')).toBe(groups)
    expect(move('B','child','after')[1]).toMatchObject({id:'B',parent:'A',order:1})
  })
  it('rejects cycles, duplicate siblings, stale targets and excessive depth including descendants',()=>{
    expect(()=>move('A','leaf')).toThrow('子分组')
    expect(()=>move('A','child','after')).toThrow('自身')
    expect(()=>move('B','gone')).toThrow('变更')
    expect(()=>moveHostGroup([...groups,{id:'duplicate',name:'子组',parent:'B'}],'child','B','inside',collator)).toThrow('同级')
    const deep = [...groups,{id:'d',name:'D',parent:'B'},{id:'e',name:'E',parent:'d'}]
    expect(()=>moveHostGroup(deep,'A','e','inside',collator)).toThrow('五级')
    expect(()=>groupRows([{id:'x',name:'X',parent:'',order:-1}])).toThrow('顺序')
  })
})
