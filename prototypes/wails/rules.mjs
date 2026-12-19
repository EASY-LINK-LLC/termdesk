import {sessionModules} from './session-build.mjs'
import {build} from 'esbuild'
import ts from 'typescript'
import {resolve} from 'node:path'
import {readFileSync,writeFileSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
const cwd=fileURLToPath(new URL('.',import.meta.url))
const messages=new Set()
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
  b.onLoad({filter:/.*/,namespace:'source'},a=>{
   const contents=readFileSync(a.path,'utf8')
   // Remote tools return JSON. Accept fixed errors present in our shipped
   // Python sources, never a remote traceback or an interpolated value.
   if(a.path.endsWith('.py')){
    for(const [,text] of contents.matchAll(/raise ValueError\(["']([^"'\\\r\n]{1,180})["']\)/g)){
     if(/[\u3400-\u9fff]/.test(text))messages.add(text)
    }
   }
   return {contents,loader:'text'}
  })
 }}]
})

// Allow only complete, local text literals from the shipped rules. A remote
// response, a parser exception and a stack trace must never become UI text.
const bundle=ts.createSourceFile('rules.js',readFileSync(resolve(cwd,'assets/rules.js'),'utf8'),ts.ScriptTarget.Latest)
function collectMessages(node){
 // Error constructors, shared constants and numeric exit-code tables. Nested
 // templates and concatenated server text are not complete messages.
 if(ts.isNewExpression(node) || (ts.isCallExpression(node) && node.expression.getText(bundle)==='Error')
    || ts.isVariableDeclaration(node) || (ts.isPropertyAssignment(node) && ts.isNumericLiteral(node.name))){
  const value=node.arguments?.[0]??node.initializer
  if(value)collectLiteral(value)
 }
 ts.forEachChild(node,collectMessages)
}
function collectLiteral(value){
 if(ts.isConditionalExpression(value)){
  collectLiteral(value.whenTrue)
  collectLiteral(value.whenFalse)
 }else if(ts.isBinaryExpression(value) && [ts.SyntaxKind.BarBarToken,ts.SyntaxKind.QuestionQuestionToken].includes(value.operatorToken.kind)){
  collectLiteral(value.right)
 }else if(ts.isStringLiteralLike(value) && value.text.length<=180 && /[\u3400-\u9fff]/.test(value.text)
    && !/[\x00-\x1f\x7f]/.test(value.text))messages.add(value.text)
}
collectMessages(bundle)
writeFileSync(resolve(cwd,'assets/rule-errors.json'),JSON.stringify([...messages].sort()))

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
