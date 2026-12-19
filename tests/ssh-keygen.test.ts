import { createPrivateKey, createPublicKey } from 'node:crypto'
import { createRequire } from 'node:module'
import { expect, it, vi } from 'vitest'

it('retains the first zero octet of an Ed25519 public key in both OpenSSH encodings', () => {
  // Deterministic test-only seed whose public key starts with 00.
  const seed = Buffer.alloc(32)
  seed[31] = 36
  const key = createPrivateKey({
    key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]),
    format: 'der', type: 'pkcs8',
  })
  const publicKey = createPublicKey(key).export({format:'der', type:'spki'})
  expect(publicKey.at(-32)).toBe(0)
  const require = createRequire(import.meta.url)
  const path = require.resolve('ssh2/lib/keygen.js')
  const previous = require.cache[path]
  const generate = vi.spyOn(require('node:crypto'), 'generateKeyPairSync').mockReturnValueOnce({
    publicKey, privateKey: key.export({format:'der',type:'pkcs8'}),
  })
  let pair: {public: string; private: string}
  try {
    delete require.cache[path]
    pair = require(path).generateKeyPairSync('ed25519')
  } finally {
    generate.mockRestore()
    if (previous) require.cache[path] = previous
    else delete require.cache[path]
  }
  const { utils } = require('ssh2')
  const pub = utils.parseKey(pair.public)
  const priv = utils.parseKey(pair.private)
  expect(priv).not.toBeInstanceOf(Error)
  expect(pub.getPublicSSH().subarray(-32)).toEqual(publicKey.subarray(-32))
  expect(pub.getPublicSSH()).toEqual(priv.getPublicSSH())
})
