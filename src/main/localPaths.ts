import { win32 } from 'node:path'

/** Match the Windows path spelling rules without applying them to remote POSIX paths. */
export function localPathKey(value: string, platform = process.platform): string {
 return platform === 'win32' ? win32.normalize(value).toLowerCase() : value
}

export function sameLocalPath(first: string, second: string, platform = process.platform): boolean {
 return localPathKey(first, platform) === localPathKey(second, platform)
}
