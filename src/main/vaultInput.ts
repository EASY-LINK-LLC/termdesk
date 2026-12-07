const MAX_PRIVATE_KEY_BYTES=1048576
interface PrivateKeyInput {keyToken?:unknown;privateKey?:unknown}

// File tokens stay scoped to their originating window. Both sources join the
// existing Vault parser; callers must clear the returned Buffer in finally.
export function takeVaultPrivateKey(input:PrivateKeyInput,keyFiles:Map<string,Buffer>,required=false):Buffer|undefined {
 const hasToken=input.keyToken!==undefined&&input.keyToken!==''
 const hasContent=input.privateKey!==undefined
 if(hasToken&&hasContent)throw new Error('请选择私钥文件或填写私钥内容，不能同时提交')
 if(hasContent){
  if(typeof input.privateKey!=='string')throw new Error('私钥内容无效')
  if(input.privateKey.length>MAX_PRIVATE_KEY_BYTES||Buffer.byteLength(input.privateKey,'utf8')>MAX_PRIVATE_KEY_BYTES)throw new Error('私钥内容不能超过 1MB')
  return Buffer.from(input.privateKey,'utf8')
 }
 if(hasToken){
  if(typeof input.keyToken!=='string'||!/^[a-f0-9-]{36}$/.test(input.keyToken))throw new Error('私钥文件引用无效')
  const key=keyFiles.get(input.keyToken)
  if(!key)throw new Error('请重新选择私钥文件')
  keyFiles.delete(input.keyToken)
  return key
 }
 if(required)throw new Error('请选择私钥文件或填写私钥内容')
 return undefined
}
