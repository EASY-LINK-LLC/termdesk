'use strict'
const {test} = require('node:test')
const assert = require('node:assert/strict')
const {readFileSync} = require('node:fs')
const {join} = require('node:path')
const {runInNewContext} = require('node:vm')
const ts = require('typescript')

// Execute the actual component handlers without Electron, DOM focus or servers.
const source = readFileSync(join(__dirname, '../renderer/App.vue'), 'utf8').split('<script setup lang="ts">')[1].split('</script>')[0]
const ast = ts.createSourceFile('surface.ts', source, ts.ScriptTarget.Latest, true)
function handlers(names, context) {
  const functions = ast.statements.filter(node => ts.isFunctionDeclaration(node) && names.includes(node.name?.text))
  assert.equal(functions.length, names.length)
  const code = ts.transpileModule(functions.map(node => node.getText(ast)).join('\n'), {compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText
  runInNewContext(code, context)
  return context
}
test('a late release event cannot focus a hidden RDP toolbar', () => {
  let released = 0, focused = 0
  const context = handlers(['releaseToTools'], {
    props:{visible:false}, disposed:false, fullscreen:{value:false}, state:{value:{activeKey:'rdp'}},
    leaveViewport:()=>released++, toolsButton:{value:{$el:{focus:()=>focused++}}},
  })
  context.releaseToTools({key:'rdp'})
  assert.equal(released,0); assert.equal(focused,0)
  context.props.visible = true
  context.releaseToTools({key:'other'})
  assert.equal(focused,0)
  context.releaseToTools({key:'rdp'})
  assert.equal(released,1); assert.equal(focused,1)
})
test('queued input and focus cannot cross an SSH tab switch', () => {
  let focused = 0
  const tab = {key:'rdp',id:'session',state:'connected'}
  const context = handlers(['focusViewport','inputReady'], {
    props:{visible:false},disposed:false,api:{},renderingFrames:{value:true},
    state:{value:{activeKey:'rdp',locked:false,formOpen:false}},viewportFocus:{value:'rdp'},
    inputHosts:new Map([['rdp',{focus:()=>focused++}]]),markViewportFocused:()=>{},
  })
  context.focusViewport(tab)
  assert.equal(focused,0); assert.equal(context.inputReady(tab),false)
  context.props.visible = true
  context.focusViewport(tab)
  assert.equal(focused,1); assert.equal(context.inputReady(tab),true)
  context.state.value.locked = true
  assert.equal(context.inputReady(tab),false)
})
test('Windows restores after activation and DOM layout without a RAF, dropping superseded activations', async () => {
  const calls = []
  const activations = [], layouts = []
  const context = handlers(['surfaceVisibility'], {
    lastLayout:'old',form:{password:'temporary'},active:{value:{id:'session',state:'connected'}},
    state:{value:{info:{platform:'win32'},locked:false}},props:{visible:false},disposed:false,visibilityRevision:0,
    releaseAll:()=>calls.push('release'),syncBounds:()=>calls.push(context.props.visible?'show':'hide-now'),
    nextTick:()=>new Promise(resolve=>layouts.push(resolve)),scheduleBounds:()=>calls.push('raf'),
    api:{activate:id=>new Promise(resolve=>{calls.push(id);activations.push(resolve)})},
  })
  context.surfaceVisibility(false)
  assert.deepEqual(calls,['release','hide-now'])
  assert.equal(context.form.password,''); assert.equal(context.lastLayout,'')
  calls.length = 0
  const switchTab = value=>{context.props.visible=value;context.surfaceVisibility(value)}
  const settle = ()=>new Promise(resolve=>setImmediate(resolve))
  switchTab(true)
  activations.shift()()
  await settle()
  assert.deepEqual(calls,['session'])
  layouts.shift()()
  await settle()
  assert.deepEqual(calls.splice(0),['session','show'])
  switchTab(false);switchTab(true);switchTab(false);switchTab(true)
  layouts.shift()();layouts.shift()();activations.shift()()
  await settle()
  assert.equal(calls.includes('show'),false)
  activations.shift()()
  await settle()
  assert.deepEqual(calls,['release','hide-now','session','release','hide-now','session','show'])
  context.active.value.state='closed'
  switchTab(false);switchTab(true)
  assert.equal(activations.length,0)
})

test('frame-based sessions keep their scheduled layout after a tab switch', async () => {
  const calls=[]
  const context=handlers(['surfaceVisibility'],{
    visibilityRevision:0,lastLayout:'',active:{value:{id:'mac',state:'connected'}},
    state:{value:{info:{platform:'darwin'}}},api:{activate:async id=>calls.push(id)},
    invalidateBounds:()=>calls.push('invalidate'),scheduleBounds:()=>calls.push('raf'),
  })
  context.surfaceVisibility(true)
  await new Promise(resolve=>setImmediate(resolve))
  assert.deepEqual(calls,['mac','raf','invalidate'])
})

test('password change opens Windows security only for the original visible desktop after layout', async () => {
  const calls=[]
  const context=handlers(['windowsSecurity'],{
    syncBounds:async()=>calls.push('layout'),active:{value:{id:'original'}},props:{covered:false,visible:true},
    canCommand:{value:true},command:async action=>calls.push(action),
  })
  await context.windowsSecurity('original')
  assert.deepEqual(calls.splice(0),['layout','ctrl-alt-del'])
  context.props.covered=true
  await context.windowsSecurity('original')
  context.props.covered=false
  context.syncBounds=async()=>{calls.push('layout');context.active.value.id='other'}
  await context.windowsSecurity('original')
  assert.deepEqual(calls,['layout','layout'])
})

test('Chromium losing focus to a Windows child does not forcibly release native input',()=>{
  let releases=0
  const context=handlers(['windowBlur'],{
    renderingFrames:{value:false},releaseAll:()=>releases++,scheduleBounds:()=>{},
    state:{value:{info:{rendering:'native'}}}
  })
  context.windowBlur()
  assert.equal(releases,0)
  context.renderingFrames.value=true
  context.state.value.info.rendering='frames'
  context.windowBlur()
  assert.equal(releases,1)
})

test('Windows focus and occlusion changes leave the selected desktop visible without DOM focus',async()=>{
  const requests=[]
  const tab={key:'k',id:'desktop',state:'connected'}
  const viewport={getBoundingClientRect:()=>({left:10,top:48,width:800,height:600})}
  const context=handlers(['windowBlur','windowFocus','visibility','syncBounds'],{
    disposed:false,boundsFrame:0,lastLayout:'',state:{value:{info:{rendering:'native',floatingControls:true},activeKey:'k',tabs:[tab]}},
    props:{visible:true,covered:false},document:{visibilityState:'hidden',hasFocus:()=>false},
    window:{innerWidth:820,innerHeight:660},viewportElements:new Map([['k',viewport]]),
    viewportFocus:{value:''},controlsRoot:{value:null},fullscreen:{value:false},manualLogin:{value:''},
    model:{presentation:async values=>requests.push(...values),whenPresented:()=>Promise.resolve()},
  })
  for(let i=0;i<100;i++){
    context.windowBlur()
    context.visibility()
    await context.syncBounds()
    context.windowFocus()
  }
  assert.equal(requests.length,1)
  assert.equal(requests[0].visible,true)
  assert.equal(requests[0].focused,false)
})
