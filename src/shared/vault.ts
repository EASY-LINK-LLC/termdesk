import type { Host } from './model'
export interface CredentialMeta { alternates?:string[]; revision?:number; id:string; name:string; username?:string; kind:'password'|'key'; fingerprint?:string; algorithm?:string; hasPassphrase:boolean; created:number; hosts:{primary?:boolean;id:string;name:string;address:string}[] }
export interface VaultInput { name:string; username:string; kind:'password'|'key'; password?:string; keyToken?:string; privateKey?:string; passphrase?:string }
export interface VaultUpdateInput { expectedRevision?:number; name:string; username:string; password?:string; keyToken?:string; privateKey?:string; passphrase?:string }
export interface VaultApi {
 exportCredential(id:string,revision:number,masterPassword:string):Promise<string>
 revealRootPassword(hostId:string):Promise<string>
 available():Promise<boolean>
 list(includeFido?:boolean):Promise<CredentialMeta[]>
 yubiKeyHostIds():Promise<string[]>
 save(input:VaultInput):Promise<CredentialMeta>
 update(id:string,input:VaultUpdateInput):Promise<CredentialMeta>
 generate(name:string,passphrase:string,username?:string):Promise<CredentialMeta>
 rename(id:string,name:string):Promise<void>
 unbind(hostId:string):Promise<void>
 remove(id:string,expectedRevision?:number):Promise<void>
 publicKey(id:string):Promise<string>
 forHost(host:Host):Promise<CredentialMeta|null>
 bind(host:Host,id:string|null,expectedId?:string|string[]|null,alternates?:string[]):Promise<void>
}

export function isFidoKey(entry:{kind:string;algorithm?:string}|undefined):boolean {
  return entry?.kind==='key' && (entry.algorithm==='sk-ecdsa-sha2-nistp256@openssh.com'||entry.algorithm==='sk-ssh-ed25519@openssh.com')
}

export const isFidoReference = (id:unknown):id is string => typeof id==='string' && /^fido:[a-f0-9]{64}$/.test(id)

export function matchesAccountKey(entry: {kind:string; username?:string}, username:string) {
  return !!username && entry.kind === 'key' && entry.username === username
}

// Keep all selected public keys on the server, but bind only one login method.
export function accountLoginKeys(ids:string[]):string[] {
  const hardware = ids.filter(isFidoReference)
  return hardware.length ? hardware : ids.slice(0,1)
}

export function validFidoAlternates(primary:unknown, others:unknown):others is string[] {
  return isFidoReference(primary) && Array.isArray(others) && others.every(isFidoReference)
    && new Set([primary,...others]).size===others.length+1
}

export type HostAuthMethod = CredentialMeta['kind'] | 'fido'
export const hostAuthOptions = [
  { value: 'password', label: '密码' },
  { value: 'key', label: 'SSH 密钥' },
  { value: 'fido', label: 'YubiKey FIDO2' },
]
export function isHostAuthMethod(value:string):value is HostAuthMethod {
  return hostAuthOptions.some(option=>option.value===value)
}

export function credentialMethod(item:Pick<CredentialMeta,'id'|'kind'>):HostAuthMethod {
  return isFidoReference(item.id) ? 'fido' : item.kind
}

export function credentialOption(item:CredentialMeta) {
  const kind=credentialMethod(item)
  const type=kind==='fido'?'YubiKey FIDO2':kind==='key'?'SSH 密钥':'密码'
  const name=item.name.trim() || item.username || '未命名凭据'
  const label=item.username && item.username!==name ? name+' · '+item.username : name
  return {value:item.id,label,kind,username:item.username,fingerprint:item.fingerprint,description:label.includes(type)?label:label+' · '+type}
}
