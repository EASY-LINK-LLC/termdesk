import { describe, expect, it } from 'vitest'
import { createDemo } from './fixtures/workspace'
import { activeTabAfterClose, createTerminalTabFactory, terminalTabName, terminalTabNumber } from '../src/shared/terminalTabs'

describe('independent terminal tabs', () => {
  it('allocates independent identities without changing the host credential identity', () => {
    const host = createDemo().hosts[0]
    const create = createTerminalTabFactory()
    const first = create(host)
    expect(terminalTabName(first)).toBe(host.name)
    const second = create(host)
    expect(first.id).not.toBe(second.id)
    expect(first.host.id).toBe(host.id)
    expect(second.host.id).toBe(host.id)
    expect(terminalTabName(first)).toBe(host.name)
    expect(terminalTabName(second)).toBe(`${host.name} (1)`)
    const third = create(host)
    expect(terminalTabName(first)).toBe(host.name)
    expect(terminalTabName(second)).toBe(`${host.name} (1)`)
    expect(terminalTabName(third)).toBe(`${host.name} (2)`)
    host.name = 'edited'
    host.tags.push('edited')
    expect(first.host.name).not.toBe('edited')
    expect(second.host.tags).not.toContain('edited')
  })

  it('keeps creation-time suffixes after closing tabs and counts each host separately', () => {
    const [host, other] = createDemo().hosts
    const create = createTerminalTabFactory()
    const first = create(host), second = create(host)
    const remaining = [first, second].filter(tab => tab.id !== first.id)
    expect(remaining[0].ordinal).toBe(2)
    expect(terminalTabName(remaining[0])).toBe(`${host.name} (1)`)
    expect(create(other, remaining).ordinal).toBe(1)
    expect(create(host, remaining).ordinal).toBe(3)
  })

  it('starts a new numbering group after the last terminal for a host closes', () => {
    const [host, other] = createDemo().hosts, create = createTerminalTabFactory()
    const first = create(host, []), second = create(host, [first])
    const unrelated = create(other, [first, second])
    const reopened = create(host, [unrelated])
    expect(reopened.ordinal).toBe(1)
    expect(terminalTabNumber(reopened)).toBeUndefined()
    expect(terminalTabName(reopened)).toBe(host.name)
    const next = create(host, [unrelated, reopened])
    expect(terminalTabNumber(reopened)).toBeUndefined()
    expect(terminalTabNumber(next)).toBe(1)
    expect(terminalTabName(reopened)).toBe(host.name)
    expect(terminalTabName(next)).toBe(`${host.name} (1)`)
  })

  it('preserves suffixes when earlier tabs close or the remaining tabs change order', () => {
    const host = createDemo().hosts[0], create = createTerminalTabFactory()
    const all = [create(host), create(host), create(host), create(host)]
    const peers = [all[3], all[1]]
    const before = all.map(tab => ({ id: tab.id, hostId: tab.host.id, ordinal: tab.ordinal }))
    expect(peers.map(tab => tab.ordinal)).toEqual([4, 2])
    expect(peers.map(tab => terminalTabNumber(tab))).toEqual([3, 1])
    expect(peers.map(tab => terminalTabName(tab))).toEqual([`${host.name} (3)`, `${host.name} (1)`])
    expect(all.map(tab => ({ id: tab.id, hostId: tab.host.id, ordinal: tab.ordinal }))).toEqual(before)
  })

  it('keeps closed gaps and appends a new suffix without changing existing names', () => {
    const host = createDemo().hosts[0], create = createTerminalTabFactory()
    const all = [create(host), create(host), create(host), create(host)]
    let peers = all.slice(1)
    expect(peers.map(tab => terminalTabNumber(tab))).toEqual([1, 2, 3])
    peers = peers.filter(tab => tab.id !== all[2].id)
    expect(peers.map(tab => terminalTabNumber(tab))).toEqual([1, 3])
    const namesBeforeOpening = peers.map(tab => terminalTabName(tab))
    const next = create(host, peers)
    peers.push(next)
    expect(next.ordinal).toBe(5)
    expect(peers.map(tab => terminalTabNumber(tab))).toEqual([1, 3, 4])
    expect(peers.slice(0, -1).map(tab => terminalTabName(tab))).toEqual(namesBeforeOpening)
    expect(terminalTabName(next)).toBe(`${host.name} (4)`)
    expect(all.map(tab => tab.ordinal)).toEqual([1, 2, 3, 4])
  })

  it('counts interleaved host identities separately and preserves renamed titles', () => {
    const [host, other] = createDemo().hosts, create = createTerminalTabFactory()
    other.name = host.name
    const first = create(host), otherFirst = create(other), second = create(host), otherSecond = create(other)
    first.title = '  renamed  '
    second.title = ' '
    const peers = [first, otherFirst, second, otherSecond]
    expect(peers.map(tab => terminalTabNumber(tab))).toEqual([undefined, undefined, 1, 1])
    expect(terminalTabName(first)).toBe('renamed')
    expect(terminalTabName(second)).toBe(`${host.name} (1)`)
    expect(terminalTabName(otherFirst)).toBe(other.name)
    second.title = 'second renamed'
    expect(terminalTabName(second)).toBe('second renamed (1)')
    expect(first.title).toBe('  renamed  ')
  })

  it('uses the stored ordinal when formatting a sole remaining tab', () => {
    const host = createDemo().hosts[0], create = createTerminalTabFactory()
    const first = create(host), second = create(host)
    const remaining = [second]
    expect(terminalTabNumber(remaining[0])).toBe(1)
    expect(terminalTabName(remaining[0])).toBe(`${host.name} (1)`)
    expect(terminalTabNumber(first)).toBeUndefined()
    expect(terminalTabName(first)).toBe(host.name)
  })

  it('preserves the selected terminal or workspace when a background tab closes', () => {
    const host = createDemo().hosts[0], create = createTerminalTabFactory()
    const tabs = [create(host), create(host), create(host)]
    expect(activeTabAfterClose(tabs, tabs[0].id, tabs[2].id)).toBe(tabs[2].id)
    expect(activeTabAfterClose(tabs, tabs[0].id, '')).toBe('')
    expect(activeTabAfterClose(tabs, tabs[1].id, tabs[1].id)).toBe(tabs[0].id)
    expect(activeTabAfterClose(tabs, tabs[0].id, tabs[0].id)).toBe(tabs[1].id)
    expect(activeTabAfterClose([tabs[0]], tabs[0].id, tabs[0].id)).toBe('')
  })
})
