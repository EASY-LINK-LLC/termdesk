import ssh2 from 'ssh2'

// Each team login has its own proof of possession. Nothing is persisted.
export function sessionKey(){
  const pair=ssh2.utils.generateKeyPairSync('ed25519')
  const key=Buffer.from(pair.private)
  const parsed=ssh2.utils.parseKey(key)
  if(parsed instanceof Error || parsed.type!=='ssh-ed25519')throw new Error('无法创建临时 SSH 密钥')
  return {key,publicKey:parsed.getPublicSSH().subarray(-32).toString('base64')}
}
