import { expect,it } from 'vitest'
import { generateSoftwareConfig } from '../src/shared/softwareConfig'

it('generates native configuration formats with the selected values',()=>{
  expect(JSON.parse(generateSoftwareConfig('docker','25').text)['log-opts']['max-size']).toBe('25m')
  for(const product of ['nginx','mysql','postgresql','redis'] as const){
    const result=generateSoftwareConfig(product,'5433')
    expect(result.text).toContain('5433')
    expect(result.text).toMatch(/localhost|127\.0\.0\.1/)
    expect(()=>generateSoftwareConfig(product,'65536')).toThrow()
  }
  expect(generateSoftwareConfig('supervisor','worker','/opt/bin/worker').text).toContain('[program:worker]\ncommand=/opt/bin/worker')
  expect(()=>generateSoftwareConfig('supervisor','worker','/opt/bin/worker\nuser=root')).toThrow()
})
