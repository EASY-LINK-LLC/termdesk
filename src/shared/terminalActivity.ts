type ParserState = 'ground' | 'escape' | 'intermediate' | 'csi' | 'osc' | 'string'
const nonPrinting = /[\p{White_Space}\p{Cf}]/u

/** Classifies new printable output without retaining terminal contents or changing the byte stream. */
export function createTerminalActivityDetector() {
  let decoder = new TextDecoder('utf-8')
  let state: ParserState = 'ground'

  return {
    write(bytes: Uint8Array): boolean {
      let visible = false
      // Streaming decoding avoids treating an incomplete UTF-8 character as new visible output.
      for (const char of decoder.decode(bytes, { stream: true })) {
        const code = char.codePointAt(0)!
        // ECMA-48 cancellation and introducers apply across sequence states, including OSC/DCS.
        if (code === 0x1b) { state = 'escape'; continue }
        if (code === 0x18 || code === 0x1a || code === 0x9c) { state = 'ground'; continue }
        if (code === 0x9b) { state = 'csi'; continue }
        if (code === 0x9d) { state = 'osc'; continue }
        if (code === 0x90 || code === 0x98 || code === 0x9e || code === 0x9f) { state = 'string'; continue }
        if (code >= 0x80 && code <= 0x9f) { state = 'ground'; continue }

        if (state === 'osc') {
          if (code === 0x07) state = 'ground'
          continue
        }
        if (state === 'string') continue
        if (state === 'csi') {
          if (code >= 0x40 && code <= 0x7e) state = 'ground'
          else if (code > 0x7f) state = 'ground'
          continue
        }
        if (state === 'escape' || state === 'intermediate') {
          if (code < 0x20 || code === 0x7f) continue
          if (state === 'escape') {
            if (char === '[') { state = 'csi'; continue }
            if (char === ']') { state = 'osc'; continue }
            if (char === 'P' || char === 'X' || char === '^' || char === '_') { state = 'string'; continue }
          }
          state = code >= 0x20 && code <= 0x2f ? 'intermediate' : 'ground'
          continue
        }
        // Whitespace and nonprinting controls alone should not light a tab's activity indicator.
        if (!visible && code > 0x20 && code !== 0x7f && !nonPrinting.test(char)) visible = true
      }
      return visible
    },
    reset(): void {
      decoder = new TextDecoder('utf-8')
      state = 'ground'
    },
  }
}
