import { shallowRef } from 'vue'

// One owned window per workspace. Vue keeps the controls, event handlers and
// session state in the original renderer, including the login settings slot.
let panel: Window | null = null
// Keep this true while recreating the controls window. A missing popup
// must never make a local dialog hide the native desktop.
export const independentSurface = shallowRef<symbol>()
export const rdpPortal = shallowRef<HTMLElement>()

export function controlsTarget(): HTMLElement | null {
  if (panel && !panel.closed) return panel.document.body
  const child = window.open('about:blank', 'termdesk-rdp-controls')
  if (!child) return null
  panel = child
  const doc = child.document
  doc.title = 'TermDesk'
  doc.documentElement.dataset.rdpControls = 'true'
  const copyTheme = () => {
    for (const name of ['data-theme', 'data-skin', 'data-platform', 'lang']) {
      const value = document.documentElement.getAttribute(name)
      if (value === null) doc.documentElement.removeAttribute(name)
      else doc.documentElement.setAttribute(name, value)
    }
    doc.documentElement.style.cssText = document.documentElement.style.cssText
    doc.documentElement.style.background = 'transparent'
  }
  copyTheme()
  const theme = new MutationObserver(copyTheme)
  theme.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'data-skin', 'style'] })
  child.addEventListener('pagehide', () => {
    theme.disconnect()
    if (panel === child) panel = null
  }, { once: true })
  for (const node of document.head.querySelectorAll('style,link[rel="stylesheet"]')) {
    const copy = node.cloneNode(true) as HTMLElement
    if (node instanceof HTMLLinkElement) copy.setAttribute('href', node.href)
    doc.head.appendChild(copy)
  }
  doc.body.style.background = 'transparent'
  doc.body.style.margin = '0'
  doc.body.style.overflow = 'hidden'
  return doc.body
}

export const panelSelector = '.dialog-content, .termdesk-action-menu, [role="listbox"]'

export function mountControls(root: HTMLElement, changed: () => void) {
  const container = root.ownerDocument.createElement('div')
  root.appendChild(container)
  rdpPortal.value = container
  // Dialog height follows search results. Menus may also be repositioned
  // after their first layout. Keep the native hit area in step with both.
  const size = new ResizeObserver(changed)
  const observed = new Set<Element>()
  function measure() {
    const current = new Set(container.querySelectorAll(panelSelector))
    for (const node of observed) if (!current.has(node)) { size.unobserve(node); observed.delete(node) }
    for (const node of current) if (!observed.has(node)) { size.observe(node); observed.add(node) }
    changed()
  }
  const observer = new MutationObserver(measure)
  observer.observe(container, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'data-state'] })
  size.observe(root)
  return () => {
    observer.disconnect()
    size.disconnect()
    if (rdpPortal.value === container) rdpPortal.value = undefined
    container.remove()
  }
}
