// Only Vault.make / Vault.generate use these two operations. The legacy
// parser's private-key check is satisfied only after Go parsed a private key.
export default {utils:{
 parseKey(text:string,phrase=''){
  const value=JSON.parse(inspectPrivateKey(text,phrase))
  if(!value)return new Error('私钥解析失败')
  return {type:value.algorithm,getPrivatePEM:()=>true,getPublicSSH:()=>Buffer.from(value.public,'base64')}
 },
 generateKeyPair(type:string,options,done){
  if(type!=='ed25519')return done(new Error())
  const value=createPrivateKey(options.passphrase||'')
  if(!value)return done(new Error())
  done(null,{private:value})
 }
}}
