import { expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { clearWindowsTemp, configureWindowsStorage, terminalSettingsFile } from '../src/main/windowsStorage'

it('moves legacy Chromium state, preserves personal settings and deletes only runtime files on quit', () => {
  const base = mkdtempSync(join(tmpdir(), 'termdesk-storage-test-'))
  try {
    const personal = join(base, 'roaming', 'TermDesk')
    const local = join(base, 'local'), temporary = join(local, 'Temp')
    const paths = new Map<string,string>([['userData', personal]])
    const app = {getPath:(name:string)=>paths.get(name)!, setPath:(name:string, path:string)=>{paths.set(name, path)}}
    for (const name of ['Code Cache','GPUCache','Network','Local Storage']) {
      mkdirSync(join(personal, name), {recursive:true})
      writeFileSync(join(personal, name, 'entry'), name)
    }
    for (const name of ['termdesk.db','Local State']) writeFileSync(join(personal, name), 'original')
    const {temp,cache} = configureWindowsStorage(app, local, temporary)
    expect(paths.get('sessionData')).toBe(join(local, 'TermDesk'))
    expect(paths.get('temp')).toBe(join(temporary, 'TermDesk'))
    for (const name of ['Code Cache','GPUCache','Network','Local Storage']) {
      expect(readFileSync(join(cache,name,'entry'),'utf8')).toBe(name)
      expect(existsSync(join(personal,name))).toBe(false)
    }
    const settings = '{"theme":"monokai","fontSize":18}'
    expect(terminalSettingsFile(personal,settings)).toBe(settings)
    expect(()=>terminalSettingsFile(personal,'{"theme":"bad","fontSize":0}')).toThrow()
    writeFileSync(join(temp,'transfer'), 'temporary')
    clearWindowsTemp(temp)
    expect(existsSync(temp)).toBe(false)
    for(const name of ['termdesk.db','Local State']) expect(readFileSync(join(personal,name),'utf8')).toBe('original')
    expect(readFileSync(join(cache,'Network','entry'),'utf8')).toBe('Network')
    rmSync(cache,{recursive:true})
    configureWindowsStorage(app,local,temporary)
    expect(terminalSettingsFile(personal)).toBe(settings)
    expect(()=>configureWindowsStorage(app,local,join(base,'roaming'))).toThrow('独立')
  } finally { rmSync(base,{recursive:true,force:true}) }
})
