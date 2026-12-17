// Build-time PE editor already supplied by electron-builder.
import {Data, NtExecutable, NtExecutableResource, Resource} from 'resedit'
import {readFileSync,writeFileSync} from 'node:fs'
import assert from 'node:assert/strict'

const iconFile = new URL('../../build/icon.ico',import.meta.url)
const english = {lang:1033,codepage:1200}
const icons = () => Data.IconFile.from(readFileSync(iconFile)).icons.map(i=>i.data)

export function stampWindowsExe(file,version) {
  const exe = NtExecutable.from(readFileSync(file))
  const res = NtExecutableResource.from(exe)
  // Explorer uses the first group. Wails loads group 3 for each window
  // and IDI_APPLICATION for the window class. Share the actual icon bytes.
  Resource.IconGroupEntry.replaceIconsForResource(res.entries,3,english.lang,icons())
  const group = res.entries.find(e=>e.type === 14 && e.id === 3)
  res.replaceResourceEntry({...group,id:32512})
  const vi = Resource.VersionInfo.createEmpty()
  vi.setFileVersion(version)
  vi.setProductVersion(version)
  vi.setStringValues(english,{
    ProductName:'TermDesk', FileDescription:'TermDesk', InternalName:'TermDesk',
    OriginalFilename:'TermDesk.exe', CompanyName:'Work', FileVersion:version, ProductVersion:version
  })
  vi.outputToResourceEntries(res.entries)
  res.outputResource(exe)
  writeFileSync(file,Buffer.from(exe.generate()))
  verifyWindowsExe(file,version)
}

export function verifyWindowsExe(file,version) {
  const res = NtExecutableResource.from(NtExecutable.from(readFileSync(file)))
  const info = Resource.VersionInfo.fromEntries(res.entries)[0].getStringValues(english)
  assert.equal(info.ProductName,'TermDesk')
  assert.equal(info.OriginalFilename,'TermDesk.exe')
  if (version) assert.equal(info.FileVersion,version)
  const expected = icons().map(i=>Buffer.from(i.bin))
  assert.ok(expected.length && expected.every(b=>b.length))
  const groups = Resource.IconGroupEntry.fromEntries(res.entries)
  assert.deepEqual(groups.map(g=>g.id),[3,32512])
  for (const group of groups) {
    assert.deepEqual(group.getIconItemsFromEntries(res.entries).map(i=>Buffer.from(i.bin)),expected)
  }
  return info.FileVersion
}

export function verifyWindowsInstaller(file,version) {
  const res=NtExecutableResource.from(NtExecutable.from(readFileSync(file)))
  const info=Resource.VersionInfo.fromEntries(res.entries)[0].getStringValues(english)
  assert.equal(info.ProductName,'TermDesk')
  assert.equal(info.FileVersion,version)
  const actual=res.entries.filter(e=>e.type===3).map(e=>Buffer.from(e.bin))
  assert.deepEqual(actual.sort(Buffer.compare),icons().map(i=>Buffer.from(i.bin)).sort(Buffer.compare))
}
