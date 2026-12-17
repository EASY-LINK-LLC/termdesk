// Build-time inventory. Reachability and handler names are checked separately
// from the interaction tests, which are the only evidence of UI behaviour.
import {execFileSync} from 'node:child_process'
import {readFileSync,readdirSync} from 'node:fs'
import {relative,resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import ts from 'typescript'
const here=fileURLToPath(new URL('.',import.meta.url))
const root=resolve(here,'../..')
const read=path=>readFileSync(resolve(root,path),'utf8')
const git=(...args)=>execFileSync('git',args,{cwd:root,encoding:'utf8'}).trim()
const vuePaths=git('ls-files','src/renderer/src/*.vue','prototypes/rdp/renderer/*.vue').split('\n')
const paths=['src/renderer','src/preload','src/shared','prototypes/rdp/renderer','electron.vite.config.ts']
const preload=ts.createSourceFile('index.ts',read('src/preload/index.ts'),ts.ScriptTarget.Latest)
const channels=new Set()
function collect(node){
 if(ts.isConditionalExpression(node)){collect(node.whenTrue);collect(node.whenFalse)}
 else if(ts.isStringLiteral(node))channels.add(node.text)
 else throw Error('Unclassified IPC selector')
}
function visit(node){
 if(ts.isCallExpression(node)&&/^ipcRenderer\.(invoke|send|sendSync|on)$/.test(node.expression.getText(preload)))collect(node.arguments[0])
 ts.forEachChild(node,visit)
}
visit(preload)
const sources=readdirSync(here).filter(f=>/\.(go|ts|js)$/.test(f)&&!/_test\.go$|\.test\.ts$|^(bridge\.go|smoke\.js|ui-flows\.js|verify\.js)$/.test(f))
const handlers=sources.map(f=>readFileSync(resolve(here,f),'utf8')).join('\n')
function hasName(channel){
 const name=channel.startsWith('vmrack:')&&channel!=='vmrack:changed'?channel.slice(7):channel
 return handlers.includes('"'+name+'"')||handlers.includes("'"+name+"'")
}
function inventory(){
 git('diff','--exit-code','--quiet','main','--',...paths)
 const missing=[...channels].filter(c=>!hasName(c))
 console.log(JSON.stringify({vueFiles:vuePaths.length,preloadChannels:channels.size,missing}))
 if(missing.length)throw Error('Review missing preload handlers')
}
function modules(bundle){
 return new Set(bundle.flatMap(chunk=>chunk.type==='chunk'
   ?Object.keys(chunk.modules).filter(m=>/\.vue(?:$|\?vue&type=(?:script|template)\b)/.test(m)).map(m=>relative(root,m.split('?')[0]))
   :[]))
}
// Compare modules Vite actually emitted. A .vue file can exist in the
// repository but be unused by both builds. Never force it into a bundle.
export async function checkVueGraph(){
 inventory()
 const {build,loadConfigFromFile}=await import('vite')
 const file=resolve(root,'electron.vite.config.ts')
 const {config}=await loadConfigFromFile({command:'build',mode:'production'},file,root)
 const original=await build({...config.renderer,root:resolve(root,'src/renderer'),configFile:false,
  envFile:false,logLevel:'error',build:{write:false}})
 const baseline=modules(original.output)
 if(!baseline.has('src/renderer/src/App.vue'))throw Error('Missing original renderer')
 return {name:'termdesk-views',generateBundle(_,bundle){
  const rendered=modules(Object.values(bundle))
  const missing=[...baseline].filter(path=>!rendered.has(path))
  const extra=[...rendered].filter(path=>!baseline.has(path))
  const unused=vuePaths.filter(path=>!rendered.has(path)&&!baseline.has(path))
  console.log(JSON.stringify({originalViews:baseline.size,viewsInBundle:rendered.size,missing,extra,unused}))
  if(missing.length||extra.length)throw Error('Different Vue dependency graphs')
 }}
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))inventory()
