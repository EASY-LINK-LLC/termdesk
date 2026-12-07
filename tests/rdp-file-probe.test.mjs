import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import files from '../prototypes/rdp/files-channel.cjs'

const share = '9c95d93a-ef20-4854-9ab9-8e6258c16568'
function setup() {
  const requests = []
  const channel = files.createFileChannel(({packet}) => {
    requests.push(JSON.parse(Buffer.from(packet, 'base64').toString()))
    return true
  }, () => true)
  const result = channel.list('/', undefined, true)
  function reply(index, value = [], more = false) {
    const response = {id: requests[index].id, share, value, more}
    channel.observe(Buffer.from(JSON.stringify(response)).toString('base64'))
  }
  return {channel, requests, result, reply}
}

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

it.each([0, 350, 1250, 4000])('opens the root when the reader takes the request at %i ms', async delay => {
  const {requests, result, reply} = setup()
  await vi.advanceTimersByTimeAsync(delay)
  const count = requests.length
  expect(count).toBe([0, 350, 1250, 4000].indexOf(delay) + 1)
  reply(count - 1)
  await expect(result).resolves.toMatchObject({path: '/', shareId: share})
  await vi.advanceTimersByTimeAsync(8000)
  expect(requests).toHaveLength(count)
})

it('stops probing on the first page and ignores replies from competing requests', async () => {
  const {requests, result, reply} = setup()
  await vi.advanceTimersByTimeAsync(800)
  const entry = {name: 'Desktop', kind: 'directory', size: 0, modified: 0}
  reply(0, [entry], true)
  reply(1)
  await vi.advanceTimersByTimeAsync(4000)
  expect(requests).toHaveLength(2)
  reply(0)
  await expect(result).resolves.toMatchObject({items: [entry]})
})

it('offers plugin preparation only after the entire silent probe window', async () => {
  const {result} = setup()
  const settled = vi.fn()
  result.then(settled)
  await vi.advanceTimersByTimeAsync(7999)
  expect(settled).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  expect(settled).toHaveBeenCalledWith(null)
})

it('stops pending probes when the session closes', async () => {
  const {channel, requests, result} = setup()
  channel.cancel()
  await expect(result).rejects.toThrow('RDP 文件会话已中断')
  await vi.advanceTimersByTimeAsync(8000)
  expect(requests).toHaveLength(1)
})
