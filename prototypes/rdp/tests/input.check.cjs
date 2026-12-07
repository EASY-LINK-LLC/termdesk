'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const { runInNewContext } = require('node:vm')
const ts = require('typescript')

const inputFile = join(__dirname, '../renderer/input.ts')
const compiled = ts.transpileModule(readFileSync(inputFile, 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }, fileName: inputFile
}).outputText
const inputExports = {}
runInNewContext(compiled, { exports: inputExports }, { filename: inputFile })
const { createKeyboardInput, validInputText } = inputExports
const stroke = (code, key, extra = {}) => ({ code, key, ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, ...extra })
function fixture(platform = 'darwin') {
  const sent = []
  let released = 0, invalid = 0
  const keyboard = createKeyboardInput({ platform, send: value => sent.push({ ...value }), release: () => { released++ }, invalidText: () => { invalid++ } })
  return { keyboard, sent, released: () => released, invalid: () => invalid }
}

test('ordinary characters use committed text once and repeated identical characters remain distinct', () => {
  const { keyboard, sent } = fixture()
  for (let index = 0; index < 2; index++) {
    assert.equal(keyboard.key(stroke('KeyA', 'a'), true), false)
    assert.equal(keyboard.beforeInput('a', 'insertText'), true)
    keyboard.input('a') // Covers a non-cancelable beforeinput followed by input.
    assert.equal(keyboard.key(stroke('KeyA', 'a'), false), false)
  }
  assert.deepEqual(sent, [{ kind: 'text', text: 'a' }, { kind: 'text', text: 'a' }])
})

test('IME preedit is local and one composition commit survives both trailing DOM event variants', () => {
  const { keyboard, sent } = fixture()
  for (const inputType of ['insertFromComposition', 'insertText']) {
    assert.equal(keyboard.key(stroke('KeyZ', 'Process', { keyCode: 229 }), true), false)
    keyboard.compositionStart()
    assert.equal(keyboard.key(stroke('KeyW', 'w', { isComposing: true }), true), false)
    assert.equal(keyboard.beforeInput('中', 'insertCompositionText', true), false)
    keyboard.input('中', true)
    keyboard.input('中文') // Some engines emit final input before compositionend.
    assert.equal(sent.length, inputType === 'insertFromComposition' ? 0 : 1)
    keyboard.compositionEnd('中文')
    assert.equal(keyboard.beforeInput('中文', inputType), true)
    keyboard.input('中文')
  }
  assert.deepEqual(sent, [{ kind: 'text', text: '中文' }, { kind: 'text', text: '中文' }])
})

test('composition cancellation and blur reset discard unfinished and late composition commits', () => {
  const { keyboard, sent } = fixture()
  keyboard.compositionStart()
  keyboard.compositionEnd('')
  keyboard.compositionStart()
  keyboard.input('未提交', true)
  keyboard.reset()
  keyboard.compositionEnd('晚到提交')
  assert.deepEqual(sent, [])
  keyboard.compositionStart()
  keyboard.compositionEnd('新的提交')
  assert.deepEqual(sent, [{ kind: 'text', text: '新的提交' }])
})

test('dead-key text is committed as Unicode rather than a duplicate physical quote', () => {
  const { keyboard, sent } = fixture()
  assert.equal(keyboard.key(stroke('Quote', 'Dead'), true), false)
  keyboard.compositionStart()
  keyboard.compositionEnd('é')
  keyboard.input('é')
  assert.deepEqual(sent, [{ kind: 'text', text: 'é' }])
})

test('Unicode validation preserves complete UTF-16 pairs and rejects NUL, lone surrogates and oversize commits', () => {
  for (const value of ['中文', '😀', 'a'.repeat(4096)]) assert.equal(validInputText(value), true)
  for (const value of ['', '\0', '\ud800', '\udc00', 'a\ud800b', 'a'.repeat(4097)]) assert.equal(validInputText(value), false)
  const { keyboard, sent, invalid } = fixture()
  keyboard.beforeInput('\ud800', 'insertText')
  assert.equal(invalid(), 1)
  assert.deepEqual(sent, [])
})

test('Escape and remote navigation shortcuts produce balanced physical key transitions', () => {
  const { keyboard, sent } = fixture('win32')
  assert.equal(keyboard.key(stroke('Escape', 'Escape'), true), true)
  assert.equal(keyboard.key(stroke('Escape', 'Escape'), false), true)
  keyboard.key(stroke('ControlLeft', 'Control', { ctrlKey: true }), true)
  keyboard.key(stroke('KeyL', 'l', { ctrlKey: true }), true)
  keyboard.key(stroke('KeyL', 'l', { ctrlKey: true }), false)
  keyboard.key(stroke('ControlLeft', 'Control'), false)
  assert.deepEqual(sent.map(value => [value.scanCode, value.down]), [[1, true], [1, false], [0x1d, true], [0x26, true], [0x26, false], [0x1d, false]])
})

test('Mac Command copy and paste map to remote Control without emitting Windows keys', () => {
  const { keyboard, sent } = fixture()
  keyboard.key(stroke('MetaLeft', 'Meta', { metaKey: true }), true)
  for (const [code, key] of [['KeyC', 'c'], ['KeyV', 'v']]) {
    keyboard.key(stroke(code, key, { metaKey: true }), true)
    keyboard.key(stroke(code, key, { metaKey: true }), false)
  }
  keyboard.key(stroke('MetaLeft', 'Meta'), false)
  assert.deepEqual(sent.map(value => [value.scanCode, value.extended, value.down]), [[0x1d, false, true], [0x2e, false, true], [0x2e, false, false], [0x2f, false, true], [0x2f, false, false], [0x1d, false, false]])
})

test('physical Control and mapped Command share a remote modifier until both are released', () => {
  const { keyboard, sent } = fixture()
  keyboard.key(stroke('ControlLeft', 'Control', { ctrlKey: true }), true)
  keyboard.key(stroke('MetaLeft', 'Meta', { ctrlKey: true, metaKey: true }), true)
  keyboard.key(stroke('ControlLeft', 'Control', { metaKey: true }), false)
  assert.deepEqual(sent.map(value => [value.scanCode, value.down]), [[0x1d, true]])
  keyboard.key(stroke('MetaLeft', 'Meta'), false)
  assert.deepEqual(sent.map(value => [value.scanCode, value.down]), [[0x1d, true], [0x1d, false]])
})

test('Ctrl+Alt+Shift releases locally and does not leave tracked remote modifier keys', () => {
  const { keyboard, sent, released } = fixture()
  keyboard.key(stroke('ControlLeft', 'Control', { ctrlKey: true }), true)
  keyboard.key(stroke('AltLeft', 'Alt', { ctrlKey: true, altKey: true }), true)
  assert.equal(keyboard.key(stroke('ShiftLeft', 'Shift', { ctrlKey: true, altKey: true, shiftKey: true }), true), true)
  assert.equal(released(), 1)
  keyboard.key(stroke('ShiftLeft', 'Shift', { ctrlKey: true, altKey: true }), false)
  keyboard.key(stroke('AltLeft', 'Alt', { ctrlKey: true }), false)
  keyboard.key(stroke('ControlLeft', 'Control'), false)
  assert.deepEqual(sent.map(value => [value.scanCode, value.down]), [[0x1d, true], [0x38, true]])
})

test('a paste callback consumes Command or Control V once without sending a raw V transition', () => {
  for (const platform of ['darwin', 'win32']) {
    const sent = []; let pastes = 0
    const keyboard = createKeyboardInput({ platform, send: value => sent.push({ ...value }), release: () => {}, paste: () => { pastes++ } })
    const modifier = platform === 'darwin' ? { metaKey: true } : { ctrlKey: true }
    const modifierCode = platform === 'darwin' ? 'MetaLeft' : 'ControlLeft'
    keyboard.key(stroke(modifierCode, modifierCode, modifier), true)
    assert.equal(keyboard.key(stroke('KeyV', 'v', modifier), true), true)
    assert.equal(keyboard.key(stroke('KeyV', 'v', modifier), true), true)
    keyboard.key(stroke(modifierCode, modifierCode), false)
    assert.equal(keyboard.key(stroke('KeyV', 'v'), false), true)
    assert.equal(pastes, 1)
    assert.deepEqual(sent.map(value => [value.scanCode, value.down]), [[0x1d, true], [0x1d, false]])
  }
})

test('copy intent precedes the real C or X key and held-key repeats do not refresh the intent', () => {
  const order = []
  const keyboard = createKeyboardInput({ platform: 'darwin', send: value => order.push(`key:${value.scanCode}:${value.down}`), release: () => {}, remoteCopy: () => order.push('copy-intent') })
  keyboard.key(stroke('MetaLeft', 'Meta', { metaKey: true }), true)
  for (const [code, scanCode] of [['KeyC', 0x2e], ['KeyX', 0x2d]]) {
    keyboard.key(stroke(code, 'fixture', { metaKey: true }), true)
    keyboard.key(stroke(code, 'fixture', { metaKey: true }), true)
    keyboard.key(stroke(code, 'fixture', { metaKey: true }), false)
    assert.deepEqual(order.slice(-4), ['copy-intent', `key:${scanCode}:true`, `key:${scanCode}:true`, `key:${scanCode}:false`])
  }
  assert.equal(order.filter(value => value === 'copy-intent').length, 2)
})
