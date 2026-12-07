import { describe, it, expect } from 'vitest'
import { createEmptyWorkspace, parseWorkspace } from '../src/shared/model'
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
