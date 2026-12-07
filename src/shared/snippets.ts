export interface Snippet { id:string; name:string; command:string; createdAt:number; updatedAt:number }
export interface SnippetInput { expectedUpdatedAt?:number; id?:string; name:string; command:string }
export interface SnippetApi {
 list():Promise<Snippet[]>
 save(input:SnippetInput):Promise<Snippet>
 remove(id:string,expectedUpdatedAt?:number):Promise<void>
}
export const MAX_SNIPPETS=1000
const validId=(value:unknown):value is string=>typeof value==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value)
export function snippetId(value:unknown):string{
 if(!validId(value))throw new Error('命令片段编号无效')
 return value.toLowerCase()
}
export function normalizeSnippetInput(value:unknown):SnippetInput{
 if(!value||typeof value!=='object'||Array.isArray(value))throw new Error('命令片段格式无效')
 const input=value as Partial<SnippetInput>
 if(typeof input.name!=='string'||!input.name.trim()||input.name.length>128||/[\u0000-\u001f\u007f]/.test(input.name))throw new Error('请输入 1–128 字的片段名称')
 if(typeof input.command!=='string'||!input.command.trim()||input.command.length>8192)throw new Error('请输入 1–8192 字的命令')
 const command=input.command.replace(/\r\n?/g,'\n')
 if(/[\u0000-\u0008\u000b-\u001f\u007f]/.test(command))throw new Error('命令包含不支持的控制字符')
 if(input.expectedUpdatedAt!==undefined&&!Number.isSafeInteger(input.expectedUpdatedAt))throw new Error('命令片段版本无效')
 return{...(input.expectedUpdatedAt!==undefined?{expectedUpdatedAt:input.expectedUpdatedAt}:{}),...(input.id===undefined?{}:{id:snippetId(input.id)}),name:input.name.trim(),command}
}
export function parseSnippets(value:unknown):Snippet[]{
 if(!Array.isArray(value)||value.length>MAX_SNIPPETS)throw new Error('命令片段列表无效或超过 1000 条')
 const ids=new Set<string>(),commands=new Set<string>()
 return value.map(item=>{
  const input=normalizeSnippetInput(item)
  if(!input.id||ids.has(input.id)||commands.has(input.command)||!Number.isSafeInteger(item.createdAt)||item.createdAt<0||!Number.isSafeInteger(item.updatedAt)||item.updatedAt<item.createdAt)throw new Error('命令片段数据格式无效')
  ids.add(input.id);commands.add(input.command)
  return{id:input.id,name:input.name,command:input.command,createdAt:item.createdAt,updatedAt:item.updatedAt}
 })
}
