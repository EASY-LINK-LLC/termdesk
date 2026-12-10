import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { clearTips, notify, tips } from '../src/renderer/src/tips'

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { clearTips(); vi.useRealTimers() })

it('dismisses success after 2 seconds, info after 3.5 and errors after 7', () => {
  notify('已保存')
  notify('正在刷新', 'info')
  notify('保存失败', 'error')
  const tones = () => tips.value.map(tip => tip.tone)
  vi.advanceTimersByTime(1999)
  expect(tones()).toEqual(['success', 'info', 'error'])
  vi.advanceTimersByTime(1)
  expect(tones()).toEqual(['info', 'error'])
  vi.advanceTimersByTime(1499)
  expect(tones()).toEqual(['info', 'error'])
  vi.advanceTimersByTime(1)
  expect(tones()).toEqual(['error'])
  vi.advanceTimersByTime(3499)
  expect(tones()).toEqual(['error'])
  vi.advanceTimersByTime(1)
  expect(tones()).toEqual([])
})

it('honors an explicit duration', () => {
  notify('已完成', 'success', 4000)
  vi.advanceTimersByTime(3999)
  expect(tips.value).toHaveLength(1)
  vi.advanceTimersByTime(1)
  expect(tips.value).toHaveLength(0)
})
