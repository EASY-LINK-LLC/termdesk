import {sessionModules} from './session-build.mjs'
import {build} from 'esbuild'
import ts from 'typescript'
import {resolve} from 'node:path'
import {readFileSync,writeFileSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
const cwd=fileURLToPath(new URL('.',import.meta.url))
await build({
 absWorkingDir:cwd,entryPoints:['rules.ts'],bundle:true,format:'iife',globalName:'rules',
 outfile:'assets/rules.js',target:'es2020',minify:true,define:{__VMRACK_DEV__:'false','import.meta.url':'""'},
 plugins:[{name:'pure-rules',setup(b){
  sessionModules(b,cwd)
  b.onResolve({filter:/^ssh2$/},a=>{
   if(a.importer!==resolve(cwd,'../../src/main/vault.ts'))throw Error('Unexpected ssh2 dependency')
   return {path:resolve(cwd,'key-adapter.ts')}
  })
  // Keep only these original pure functions. TypeScript's parser makes a
  // missing or renamed function a build error rather than a silent fallback.
  b.onResolve({filter:/^(port-script)$/},a=>({path:a.path,namespace:'extract'}))
  b.onLoad({filter:/.*/,namespace:'extract'},a=>{
    const name='rdpPortSettings.ts'
    const main=resolve(cwd,'../../src/main')
    const tree=ts.createSourceFile(name,readFileSync(resolve(main,name),'utf8'),ts.ScriptTarget.Latest)
    const names=['rdpPortScript']
    const declarations=names.map(n=>{
      const fn=tree.statements.find(s=>ts.isFunctionDeclaration(s)&&s.name?.text===n)
      if(!fn)throw Error('Missing function '+n)
      return fn.getText(tree)
    })
    return {contents:declarations.join('\n'),loader:'ts',resolveDir:main}
  })
  b.onResolve({filter:/^(node:|\.\/rdpGateway$)/},a=>({path:resolve(cwd,'rules-api.ts')}))
  b.onResolve({filter:/\?raw$/},a=>({path:resolve(a.resolveDir,a.path.slice(0,-4)),namespace:'source'}))
  b.onLoad({filter:/.*/,namespace:'source'},a=>({contents:readFileSync(a.path,'utf8'),loader:'text'}))
 }}]
})

// Extract only data literals. Keep the Electron diagnostics vocabulary without
// importing Electron, running a second host, or passing helper text to Vue.
const rdpLabels={}
for(const [file,fields] of [['runtime',['messages','stages','pauses']],['protocol',['allowed']]]){
 const tree=ts.createSourceFile(file+'.cjs',readFileSync(resolve(cwd,'../rdp/'+file+'.cjs'),'utf8'),ts.ScriptTarget.Latest)
 function visit(node){
  if(ts.isVariableDeclaration(node)&&fields.includes(node.name.text)){
   const key=node.name.text, init=node.initializer
   if(Object.hasOwn(rdpLabels,key))throw Error('Duplicate RDP declaration '+key)
   if(ts.isArrayLiteralExpression(init)&&init.elements.every(ts.isStringLiteral))
    rdpLabels[key]=init.elements.map(el=>el.text)
   else if(ts.isObjectLiteralExpression(init)&&init.properties.every(p=>ts.isPropertyAssignment(p)&&ts.isStringLiteral(p.initializer)))
    rdpLabels[key]=Object.fromEntries(init.properties.map(p=>[p.name.text,p.initializer.text]))
   else throw Error('Expected literal RDP data '+key)
  }
  ts.forEachChild(node,visit)
 }
 visit(tree)
 for(const key of fields)if(!rdpLabels[key])throw Error('Missing RDP declaration '+key)
}
writeFileSync(resolve(cwd,'assets/rdp.json'),JSON.stringify(rdpLabels))
