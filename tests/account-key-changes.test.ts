import {createHash} from 'node:crypto'
import {spawnSync} from 'node:child_process'
import {utils} from 'ssh2'
import {expect,it} from 'vitest'
import {existingAccountScript} from '../src/main/terminalAccount'

const namespace='termdesk-sudo-'+'a'.repeat(64)
const hash=(v:string)=>createHash('sha256').update(v).digest('hex')
const pub=()=>utils.generateKeyPairSync('ed25519').public.split(' ').slice(0,2).join(' ')
const fp=(k:string)=>'SHA256:'+createHash('sha256').update(Buffer.from(k.split(' ')[1],'base64')).digest('base64').replace(/=+$/,'')
const [a,b,c]=[pub(),pub(),pub()]
const initial={revision:hash(''),adminEnabled:false,remove:[],fingerprints:[fp(a),fp(b)]}
const mixed={revision:hash(a+'\n'+b+'\n'),adminEnabled:true,remove:[fp(a)],fingerprints:[fp(c)]}
const make=(keys:string[],admin:boolean,change:typeof mixed)=>existingAccountScript('tdkeys','19812',keys,admin,namespace,change)
it('binds the review to the selected public key material',()=>{
  expect(()=>make([c],false,{...mixed,fingerprints:[fp(a)]})).toThrow('公钥选择已变化')
  for(const script of [make([a,b],true,initial),make([c],false,mixed),make([],false,{...mixed,fingerprints:[]})])
    expect(spawnSync('sh',['-n'],{input:script}).status).toBe(0)
})
it.skipIf(!process.env.TERMDESK_ACCOUNT_TEST_IMAGE)('applies reviewed changes to SSH and managed signers in an isolated Linux container',()=>{
  const script=`set -eu
useradd -u 19812 -m tdkeys
(
${make([a,b],true,initial)}
)
(
${make([c],false,mixed)}
)
auth=/home/tdkeys/.ssh/authorized_keys
sign=/etc/termdesk-sudo/tdkeys/signers
[ "$(stat -c '%u:%a' "$auth")" = '19812:600' ]
[ "$(wc -l < "$auth")" -eq 2 ] && [ "$(wc -l < "$sign")" -eq 2 ]
! grep -Fq -- '${a}' "$auth" || exit 1
! grep -Fq -- '${a}' "$sign" || exit 1
for key in '${b}' '${c}'; do grep -Fxq -- "$key" "$auth"; grep -Fxq -- "tdkeys $key" "$sign"; done
`
  const result=spawnSync('docker',['run','--rm','--pull','never','--network','none','-i','--entrypoint','/bin/sh',process.env.TERMDESK_ACCOUNT_TEST_IMAGE!,'-s'],{input:script,encoding:'utf8',timeout:60000})
  expect(result.status,result.stderr).toBe(0)
},65000)
