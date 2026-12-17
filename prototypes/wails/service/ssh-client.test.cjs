'use strict'
const {test} = require('node:test')
const assert = require('node:assert/strict')
const {EventEmitter,once} = require('node:events')
const {runInNewContext} = require('node:vm')
const {readFileSync} = require('node:fs')
const {join} = require('node:path')
const {randomUUID} = require('node:crypto')

// Substitute the inherited pipe only. The channel and SFTP codec are real.
function fixture() {
  const relay = new EventEmitter(), calls = [], api = {}
  relay.command = async (action,fields) => { calls.push({action,...fields}) }
  runInNewContext(readFileSync(join(__dirname,'ssh-client.cjs'),'utf8'), {
    exports:api, Buffer, require:name => name==='electron'?{relay}:require(name)
  })
  let answer
  const client = new api.Client()
  client.connect({host:'fixture.invalid',port:22,username:'fixture',password:randomUUID(),
    hostVerifier:(_,callback)=>{answer=callback}})
  const id = calls[0].id
  const event = (event,stream,data) => relay.emit(id,{event,stream,data})
  assert.deepEqual(Object.keys(calls[0]).sort(),['action','host','id','port','user'])
  event('verify','',Buffer.from('fixture').toString('base64'))
  return {client,relay,calls,event,answer}
}

test('late host approval after tab closure never forwards a password',()=>{
  const {client,relay,calls,answer}=fixture()
  client.destroy()
  answer(true)
  assert.deepEqual(calls.map(c=>c.action),['ssh-start','ssh-close'])
  assert.equal(relay.eventNames().length,0)
})

test('authentication failure ends the session without a second login',()=>{
  const {client,calls,event,answer}=fixture()
  let level
  client.on('error',error=>{level=error.level})
  answer(true)
  event('failure','','auth')
  assert.equal(level,'client-authentication')
  assert.deepEqual(calls.map(c=>c.action),['ssh-start','ssh-approve','ssh-close'])
})

test('exec writes bounded chunks in order before EOF and preserves the exit code',async()=>{
  const {client,calls,event,answer}=fixture()
  answer(true)
  event('ready','','SSH-2.0-fixture')
  let channel
  client.exec('fixture',(error,ch)=>{assert.ifError(error);channel=ch})
  const id = calls.at(-1).stream
  event('opened',id)
  const body = Buffer.concat([Buffer.alloc(65536,1),Buffer.alloc(65536,2),Buffer.alloc(71,3)])
  const finished=once(channel,'finish')
  channel.end(body)
  await finished
  const writes=calls.filter(c=>c.action==='ssh-write')
  assert.equal(calls.at(-1).action,'ssh-eof')
  assert.equal(writes.length,3)
  assert.ok(Buffer.concat(writes.map(c=>Buffer.from(c.data,'base64'))).equals(body))
  const closed=once(channel,'close')
  event('exit',id,17)
  assert.equal((await closed)[0],17)
  client.destroy()
})
