export interface PointerPosition { x: number; y: number }

/** Coalesce motion only. Button/key transitions use the direct path. */
export function createMoveBatcher(send: (id: string, point: PointerPosition) => void, clock: { request: (callback: () => void) => number; cancel: (handle: number) => void }) {
  const latest = new Map<string, PointerPosition>()
  let handle: number | undefined
  function flush() { handle = undefined; const batch = [...latest]; latest.clear(); for (const [id, point] of batch) send(id, point) }
  function push(id: string, point: PointerPosition) { latest.set(id, { ...point }); if (handle === undefined) handle = clock.request(flush) }
  function remove(id: string) { latest.delete(id); if (!latest.size && handle !== undefined) { clock.cancel(handle); handle = undefined } }
  function clear() { latest.clear(); if (handle !== undefined) clock.cancel(handle); handle = undefined }
  return { push, remove, clear }
}
