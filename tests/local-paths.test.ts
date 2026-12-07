import { expect, it } from 'vitest'
import { localPathKey, sameLocalPath } from '../src/main/localPaths'

it('compares Windows drive and UNC paths without rejecting casing or separator differences', () => {
 expect(sameLocalPath('C:\\Users\\Alice\\Downloads', 'c:/users/alice/Downloads', 'win32')).toBe(true)
 expect(sameLocalPath('\\\\Server\\Share\\Folder', '\\\\server\\share\\folder', 'win32')).toBe(true)
 expect(sameLocalPath('C:\\Files', 'D:\\Files', 'win32')).toBe(false)
 expect(sameLocalPath('\\\\server\\share\\folder', '\\\\server\\other\\folder', 'win32')).toBe(false)
 expect(localPathKey('Readme.txt', 'win32')).toBe(localPathKey('README.TXT', 'win32'))
})

it('retains exact POSIX path and name comparisons', () => {
 expect(sameLocalPath('/Users/Alice/Documents', '/Users/alice/Documents', 'darwin')).toBe(false)
 expect(sameLocalPath('/home/alice', '/home/alice', 'linux')).toBe(true)
 expect(localPathKey('Readme.txt', 'darwin')).not.toBe(localPathKey('README.TXT', 'darwin'))
})
