import { describe, expect, it } from 'vitest'
import { createTerminalActivityDetector } from '../src/shared/terminalActivity'

const encode = (text: string) => new TextEncoder().encode(text)

describe('terminal printable output activity', () => {
  it('reports ordinary output and ignores blank/control-only packets', () => {
    const detector = createTerminalActivityDetector()
    for (const blank of ['', ' \r\n\t\b\x07\x00\x7f', '\u00a0\u200b\ufeff']) expect(detector.write(encode(blank))).toBe(false)
    for (const output of ['hello', '198.51.100.7', '中文', '🙂', '>']) expect(detector.write(encode(output))).toBe(true)
  })

  it('waits for a complete UTF-8 code point across packets', () => {
    const detector = createTerminalActivityDetector(), chinese = encode('中'), emoji = encode('🙂')
    expect(detector.write(chinese.slice(0, 1))).toBe(false)
    expect(detector.write(chinese.slice(1, 2))).toBe(false)
    expect(detector.write(chinese.slice(2))).toBe(true)
    expect(detector.write(emoji.slice(0, 2))).toBe(false)
    expect(detector.write(emoji.slice(2, 3))).toBe(false)
    expect(detector.write(emoji.slice(3))).toBe(true)
  })

  it('ignores CSI, terminal mode, SGR and charset controls across packets', () => {
    const detector = createTerminalActivityDetector()
    for (const part of ['\x1b[38;2;', '200;10;20m', '\x1b[2J\x1b[H', '\x1b[?1049h\x1b[?25l', '\x1b(', 'B\x1b#8\x1b7\x1b8']) expect(detector.write(encode(part))).toBe(false)
    expect(detector.write(encode('\x1b[32mready\x1b[0m'))).toBe(true)
  })

  it('ignores title and hyperlink destinations but reports the rendered link label', () => {
    const detector = createTerminalActivityDetector()
    expect(detector.write(encode('\x1b]0;qa-user@198.51.100.7\x07'))).toBe(false)
    expect(detector.write(encode('\x1b]8;;https://198.51.100.7/secret\x1b\\'))).toBe(false)
    expect(detector.write(encode('open host'))).toBe(true)
    expect(detector.write(encode('\x1b]8;;\x1b\\'))).toBe(false)
  })

  it('keeps string payloads hidden until a split string terminator completes', () => {
    for (const introducer of [']', 'P', 'X', '^', '_']) {
      const detector = createTerminalActivityDetector()
      expect(detector.write(encode('\x1b' + introducer + 'payload中文'))).toBe(false)
      expect(detector.write(encode('more payload\x1b'))).toBe(false)
      expect(detector.write(encode('\\'))).toBe(false)
      expect(detector.write(encode('visible'))).toBe(true)
    }
  })

  it('does not treat BEL as a DCS/APC/PM/SOS terminator', () => {
    for (const introducer of ['P', 'X', '^', '_']) {
      const detector = createTerminalActivityDetector()
      expect(detector.write(encode('\x1b' + introducer + 'ignored\x07still ignored'))).toBe(false)
      expect(detector.write(encode('\x1b\\'))).toBe(false)
      expect(detector.write(encode('done'))).toBe(true)
    }
  })

  it('handles UTF-8-encoded C1 introducers and terminators', () => {
    const detector = createTerminalActivityDetector()
    expect(detector.write(encode('\u009b31m\u009d0;title\u009c'))).toBe(false)
    expect(detector.write(encode('\u0090data\u009c\u0098data\u009c\u009edata\u009c\u009fdata\u009c'))).toBe(false)
    expect(detector.write(encode('output'))).toBe(true)
  })

  it('handles cancellation and new escape sequences without leaking prior payload', () => {
    const detector = createTerminalActivityDetector()
    expect(detector.write(encode('\x1b]0;title\x18\x1bPdata\x1a'))).toBe(false)
    expect(detector.write(encode('\x1b]0;title\x1b[32m'))).toBe(false)
    expect(detector.write(encode('visible'))).toBe(true)
  })

  it('has equivalent activity for whole and byte-split streams', () => {
    const streams = [
      '\x1b]0;中文标题\x1b\\\x1b[2J\x1b(B',
      '\x1bP1;2qhidden payload\x1b\\\x1b[?1049h',
      '\x1b]8;;https://host\x1b\\中文🙂\x1b]8;;\x1b\\',
      '\u009d0;title\u009c\u009b32m198.51.100.7\u009b0m',
    ]
    for (const stream of streams) {
      const bytes = encode(stream), whole = createTerminalActivityDetector(), split = createTerminalActivityDetector()
      const expected = whole.write(bytes)
      let observed = false
      for (const byte of bytes) observed = split.write(Uint8Array.of(byte)) || observed
      expect(observed).toBe(expected)
    }
  })

  it('resets parser and UTF-8 decoder state for a new connection', () => {
    const detector = createTerminalActivityDetector()
    expect(detector.write(encode('\x1b]0;unfinished'))).toBe(false)
    detector.reset()
    expect(detector.write(encode('new shell'))).toBe(true)
    expect(detector.write(encode('中').slice(0, 1))).toBe(false)
    detector.reset()
    expect(detector.write(encode('\r\n'))).toBe(false)
  })

  it('consumes long control strings incrementally without storing their contents', () => {
    const detector = createTerminalActivityDetector(), payload = encode('x'.repeat(65536))
    expect(detector.write(encode('\x1b]0;'))).toBe(false)
    for (let count = 0; count < 32; count++) expect(detector.write(payload)).toBe(false)
    expect(detector.write(encode('\x07'))).toBe(false)
    expect(detector.write(encode('ready'))).toBe(true)
  })
})
