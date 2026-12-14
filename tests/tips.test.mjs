import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { clearTips, notify, pauseTip, resumeTip, tips } from '../src/renderer/src/tips'

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { clearTips(); vi.useRealTimers() })

it.each([['success', 2000], ['info', 3000], ['warning', 4000], ['error', 6000]])(
  'uses the shared %s duration', (tone, duration) => {
    notify('操作结果', tone)
    vi.advanceTimersByTime(duration - 1)
    expect(tips.value).toHaveLength(1)
    vi.advanceTimersByTime(1)
    expect(tips.value).toHaveLength(0)
  },
)

it('pauses just the hovered tip and resumes its remaining time', () => {
  notify('已复制')
  notify('读取失败', 'error')
  vi.advanceTimersByTime(1500)
  const id = tips.value[0].id
  pauseTip(id)
  vi.advanceTimersByTime(6000)
  expect(tips.value.map(tip => tip.message)).toEqual(['已复制'])
  resumeTip(id)
  vi.advanceTimersByTime(499)
  expect(tips.value).toHaveLength(1)
  vi.advanceTimersByTime(1)
  expect(tips.value).toHaveLength(0)
})
