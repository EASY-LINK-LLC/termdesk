// One editor per management dialog. Persist in order so a slow write cannot win over later edits.
export function createKeyNameEditor() {
  let timer: number | undefined
  let finish: (() => void) | undefined
  let pending = Promise.resolve(true)

  function bind(input: HTMLInputElement, initial: string, save: (name: string) => Promise<void>, report: (error: unknown) => void) {
    let saved = initial
    let composing = false
    input.value = input.defaultValue = initial

    function commit() {
      if (finish === commit) {
        finish = undefined
        window.clearTimeout(timer)
      }
      const name = input.value.trim()
      if (composing || !name || !input.isConnected) return
      // Keep the last submitted name separate from the live draft.
      if (name === input.defaultValue) return
      input.defaultValue = name
      pending = pending.then(async () => {
        try {
          await save(name)
          saved = name
          return true
        } catch (error) {
          if (input.defaultValue === name) {
            input.defaultValue = saved
            if (input.value.trim() === name) input.value = saved
          }
          report(error)
          return false
        }
      })
    }

    function schedule() {
      if (finish !== commit) finish?.()
      window.clearTimeout(timer)
      finish = commit
      if (!composing) timer = window.setTimeout(commit, 400)
    }
    input.addEventListener('compositionstart', () => { composing = true; schedule() })
    input.addEventListener('compositionend', () => { composing = false; schedule() })
    input.oninput = schedule
    input.onblur = () => {
      commit()
      input.value = input.defaultValue
    }
    input.onkeydown = event => {
      if (composing || event.isComposing || event.keyCode === 229 || event.repeat) return
      if (event.key !== 'Escape' && event.key !== 'Enter') return
      event.preventDefault()
      event.stopPropagation()
      if (event.key === 'Escape') input.value = input.defaultValue
      input.blur()
    }
  }

  async function flush() {
    while (true) {
      finish?.()
      const current = pending
      const ok = await current
      if (finish || current !== pending) continue
      pending = Promise.resolve(true)
      return ok
    }
  }
  function dispose() {
    window.clearTimeout(timer)
    finish = undefined
  }
  return { bind, flush, dispose }
}
