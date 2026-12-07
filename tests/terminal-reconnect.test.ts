import {readFileSync} from 'node:fs'
import {runInNewContext} from 'node:vm'
import * as ts from 'typescript'
import {expect,it,vi} from 'vitest'

const script=readFileSync(new URL('../src/renderer/src/components/ConnectionView.vue',import.meta.url),'utf8').split('<script setup lang="ts">')[1].split('</script>')[0]
const ast=ts.createSourceFile('terminal.ts',script,ts.ScriptTarget.Latest,true)
const handler=ast.statements.find(node=>ts.isFunctionDeclaration(node)&&node.name?.text==='reconnectOnEnter')!
const code=ts.transpileModule(handler.getText(ast),{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText
function fixture(){
 const context={disposed:false,props:{active:true},paneVisible:{value:true},opened:{value:true},connecting:{value:false},state:{value:'closed'},reconnect:vi.fn()}
 const sandbox={...context,reconnectOnEnter:undefined as unknown as (event:object)=>boolean}
 runInNewContext(code,sandbox)
 return sandbox
}
const event=(extra={})=>({type:'keydown',key:'Enter',repeat:false,isComposing:false,preventDefault:vi.fn(),stopPropagation:vi.fn(),...extra})
it.each(['closed','error'])('Enter reconnects an ended terminal in %s state without sending Enter remotely',state=>{
 const f=fixture();f.state.value=state;const e=event()
 expect(f.reconnectOnEnter(e)).toBe(true);expect(f.reconnect).toHaveBeenCalledOnce();expect(e.preventDefault).toHaveBeenCalledOnce()
})
it.each([{repeat:true},{isComposing:true},{ctrlKey:true},{shiftKey:true},{altKey:true},{metaKey:true},{key:'a'},{type:'keyup'}])('ignores non-reconnect keyboard events %j',extra=>{
 const f=fixture();expect(f.reconnectOnEnter(event(extra))).toBe(false);expect(f.reconnect).not.toHaveBeenCalled()
})
it('ignores connected, hidden, busy and disposed terminals',()=>{
 for(const change of [(f:ReturnType<typeof fixture>)=>{f.state.value='connected'},(f:ReturnType<typeof fixture>)=>{f.props.active=false},(f:ReturnType<typeof fixture>)=>{f.paneVisible.value=false},(f:ReturnType<typeof fixture>)=>{f.connecting.value=true},(f:ReturnType<typeof fixture>)=>{f.disposed=true}]){
  const f=fixture();change(f);expect(f.reconnectOnEnter(event())).toBe(false);expect(f.reconnect).not.toHaveBeenCalled()
 }
})
