// Strictly limited primitives for the original pure TypeScript validators.
export const randomUUID=()=>uuid()
export const createHash=algorithm=>({
 update(input){if(algorithm!=='sha256')throw Error()
 return {digest:format=>digest(typeof input==='string'?input:input.toString('base64'),typeof input!=='string',format)}}
})
export function gatewayIdentity(address,port,username,domain=''){
 return createHash('sha256').update(JSON.stringify([address.trim().toLowerCase(),port,username.toLowerCase(),domain.toLowerCase()])).digest('hex')
}
export function parseStore(value){
 if(value?.version!==1||!Array.isArray(value.entries)||value.entries.length>2048)throw Error()
 const seen=new Set()
 for(const item of value.entries){
  const id=JSON.stringify([item.host,item.port])
  if(seen.has(id)||typeof item.host!=='string'||!item.host||!Number.isInteger(item.port)||item.port<1||item.port>65535||!/^[a-f0-9]{64}$/i.test(item.fingerprint))throw Error()
  seen.add(id)
 }
 return value.entries
}
export const createRequire=()=>()=>({parseStore})
export const basename=s=>s.split('/').pop()
// Unused imports of the shared modules must be removed by tree shaking.
function unreachable(){throw Error('Unexpected non-pure import')}
export {unreachable as stat,unreachable as mkdir,unreachable as readFile,
 unreachable as rename,unreachable as unlink,unreachable as writeFile,unreachable as dirname,
 unreachable as posix,unreachable as createCipheriv,unreachable as createDecipheriv,
 unreachable as scrypt,unreachable as lstat,unreachable as open,unreachable as timingSafeEqual}
export const isIP=ip=>ipVersion(ip)
export const isIPv4=ip=>typeof ip==='string'&&ipVersion(ip)===4
export const createHmac=(algorithm,key)=>({update(value){
 if(algorithm!=='sha256')throw Error()
 return {digest:()=>Buffer.from(mac(typeof key==='string'?b64(key):key.toString('base64'),value),'base64')}
}})
export const randomBytes=n=>Buffer.from(sessionRandom(n),'base64')
export const stripVTControlCharacters=value=>stripTerminal(value)
export const constants={RSA_PKCS1_OAEP_PADDING:4}
export const publicEncrypt=(options,plain)=>Buffer.from(sessionEncrypt(options.key,options.oaepHash,plain.toString('base64')),'base64')
