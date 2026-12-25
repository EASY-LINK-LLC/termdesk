// Bundle the original control flow, replacing only its Node transport imports.
// Class and method selection deliberately fails on a missing upstream method.
import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'
import ts from 'typescript'
export function sessionModules(b,cwd){
 const main=resolve(cwd,'../../src/main')
 const read=name=>readFileSync(resolve(main,name+'.ts'),'utf8')
 b.onLoad({filter:/vmrackPrivateIp\.ts$/},()=>({
  contents:read('vmrackPrivateIp').replace(/^import \{withVmrackLogin.*$/m,'').split('export async function enablePrivateIp')[0],
  loader:'ts',resolveDir:main
 }))
 const parse=name=>ts.createSourceFile(name+'.ts',read(name),ts.ScriptTarget.Latest)
 const replace=(name,keys)=>{
   const tree=parse(name)
   const body=tree.statements.map(node=>{
     if(ts.isFunctionDeclaration(node)&&node.name?.text in keys){
       const method=keys[node.name.text]
       delete keys[node.name.text]
       return method
     }
     return node.getText(tree)
   })
   if(Object.keys(keys).length)throw Error('Unknown function in '+name)
   return {contents:body.join('\n'),loader:'ts',resolveDir:main}
 }
 b.onResolve({filter:/^account-store$/},()=>({path:'account-store',namespace:'account'}))
 b.onLoad({filter:/.*/,namespace:'account'},()=>{
   const tree=parse('vault')
   const fido=parse('fidoCredentials')
   const validate=fido.statements.find(n=>ts.isFunctionDeclaration(n)&&n.name?.text==='validateLoginGroup')
   const cls=tree.statements.find(n=>ts.isClassDeclaration(n)&&n.name.text==='Vault')
   const names=['accountPublicKeys','hardware','saveRotatedRoot','saveSshPort']
   const imports=tree.statements.filter(n=>ts.isImportDeclaration(n)&&['./hostEndpoint','../shared/model','./hostRootPasswords','../shared/vault'].includes(n.moduleSpecifier.text))
   const account=tree.statements.find(n=>ts.isVariableStatement(n)&&n.declarationList.declarations[0].name.text==='account')
   return {loader:'ts',resolveDir:main,contents:imports.map(n=>n.getText(tree)).join('\n')+'\n'+account.getText(tree)+`
     ${validate.getText(fido)}
     export class AccountStore{
       serial(fn){return fn()}
       database={
         read:name=>accountRead(name)??undefined,
         writeDocuments:entries=>accountCommit(JSON.stringify(entries))
       }
       read(){return JSON.parse(this.database.read('credentials-v1.json')||'{"version":1,"entries":[],"bindings":[]}')}
       hardwareEntries(){return JSON.parse(this.database.read('fido-credentials-v1.json')||'{"entries":[]}').entries}
       ${names.map(name=>cls.members.find(n=>n.name?.text===name).getText(tree)).join('\n')}
     }
   `}
 })
 b.onResolve({filter:/^session-actions$/},()=>({path:'session-actions',namespace:'actions'}))
 b.onLoad({filter:/.*/,namespace:'actions'},()=>{
   const tree=parse('ssh')
   const cls=tree.statements.find(n=>ts.isClassDeclaration(n)&&n.name.text==='SshSessions')
   const methods=['operation','withRootTerminal','checkOperationTarget','checkTerminalRevision','supervisorRows','listLinuxUsers','removeLinuxUser','configureLoginAccount','runElevatedAccount','rootLoginPolicy','enableAccountSu','createAccount','runTerminalMigration','retryAccountKey']
   const members=methods.map(name=>cls.members.find(n=>n.name?.text===name).getText(tree))
   const imports=tree.statements.filter(n=>ts.isImportDeclaration(n)&&!n.importClause?.isTypeOnly&&
     ['./operations','./terminalOperations','./terminalAccount','./linuxAccount','./firewallActivation','./softwareInstall','./rootLoginPolicy','../shared/ssh','../shared/linuxAccount','node:crypto'].includes(n.moduleSpecifier.text))
   const contents=imports.map(node=>node.getText(tree)).join('\n')+ `
   import {program} from './managedLog'
   const followManagedLog=(_client,source)=>sessionFollow(program,JSON.stringify(source))
   const accountNamespace=(_session,user)=>sessionNamespace(user)
   const sudoNamespace=(_hostKey,user)=>sessionNamespace(user)
   export class SessionActions {
     constructor(private session:any){}
     get(){return this.session}
     setInputLock(_session,value){sessionInputLock(value)}
     emit(event){sessionEvent(JSON.stringify(event))}
     async accountSession(){
       const foreground=await this.checkOperationTarget(this.session)
       return {client:this.session.client,foreground,operations:this.session.accounts}
     }
     ${members.join('\n')}
   }`
   return {contents,loader:'ts',resolveDir:main}
 })
 b.onLoad({filter:/[/\\]managedLog\.ts$/},()=>{
   const program=parse('managedLog').statements.find(s=>ts.isVariableStatement(s)&&s.declarationList.declarations[0].name.text==='program')
   if(!program||!ts.isNoSubstitutionTemplateLiteral(program.declarationList.declarations[0].initializer))throw Error('Unexpected log program')
   return {contents:'export const program='+JSON.stringify(program.declarationList.declarations[0].initializer.text)}
 })
 b.onLoad({filter:/[/\\]firewallActivation\.ts$/},()=>replace('firewallActivation',{
  confirmFirewallConnection:`export async function confirmFirewallConnection(client,host,key,token,signal){
    signal.throwIfAborted()
    if(!verifyConnection())throw Error('新的 SSH 连接未通过主机指纹验证')
    signal.throwIfAborted()
    ${read('firewallActivation').slice(read('firewallActivation').indexOf('const confirm = '))}`
 }))
 b.onLoad({filter:/[/\\]main[/\\]linuxAccount\.ts$/},()=>replace('linuxAccount',{
   execute:`export async function execute(client,command,input,limit=4096,timeout=30000){
     return client(command,input.toString('utf8'),limit,timeout)
   }`
 }))
 b.onLoad({filter:/[/\\]sshPortMigration\.ts$/},()=>{
   const tree=parse('sshPortMigration')
   const selected=tree.statements.filter(n=>ts.isImportDeclaration(n)&&n.moduleSpecifier.text.endsWith('?raw')||ts.isFunctionDeclaration(n)&&n.name.text==='portCommand')
   return {contents:selected.map(n=>n.getText(tree)).join('\n')+'\nexport const randomSshPort=current=>randomPort(current)',loader:'ts',resolveDir:main}
 })
}
