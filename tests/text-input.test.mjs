import { parse } from 'vue/compiler-sfc'
import { expect, it } from 'vitest'

const templates = import.meta.glob(['../src/renderer/**/*.vue', '../prototypes/rdp/renderer/**/*.vue'], {
  query: '?raw', import: 'default', eager: true,
})
const policy = { autocorrect: 'off', autocapitalize: 'off', spellcheck: 'false' }

// Check the elements that receive focus, including both branches of Input.vue,
// Reka's search field and the RDP input host. Leave non-text controls alone.
it('disables text correction on every TermDesk and RDP input', () => {
  const missing = []
  const checked = new Set()
  for (const [filename, source] of Object.entries(templates)) {
    const { descriptor, errors } = parse(source, { filename })
    expect(errors, filename).toEqual([])
    function visit(node) {
      if (['input', 'textarea', 'ComboboxInput'].includes(node.tag)) {
        const attrs = new Map()
        for (const prop of node.props) {
          if ('value' in prop) attrs.set(prop.name, prop.value?.content)
          else if (prop.name === 'bind' && prop.arg) attrs.set(prop.arg.content, prop.exp?.content)
        }
        if (node.tag === 'input' && ['checkbox', 'radio', 'range', 'file'].includes(attrs.get('type'))) return
        checked.add(node.tag)
        for (const [key, value] of Object.entries(policy)) {
          if (attrs.get(key) !== value) missing.push(`${filename}:${node.loc.start.line} ${key}`)
        }
      }
      node.children?.forEach(visit)
    }
    if (descriptor.template) visit(descriptor.template.ast)
  }
  expect(checked).toEqual(new Set(['input', 'textarea', 'ComboboxInput']))
  expect(missing).toEqual([])
})
