export function size(bytes: number) {
  const units = ['B','KiB','MiB','GiB','TiB']
  let i = 0
  while (bytes >= 1024 && i < units.length - 1) { bytes /= 1024; i++ }
  return bytes.toFixed(i ? 1 : 0) + ' ' + units[i]
}
export function usage(m: {total:number;used:number}) { return m.total > 0 ? Math.min(100, 100 * m.used / m.total) : 0 }
