import {describe,it,expect} from 'vitest'
import {metalHardware,otherMetalFields,readMetalConfiguration} from '../src/shared/vmrackMetalHardware'
describe('bare-metal hardware display',()=>{
  it('preserves processor and storage descriptions and adds the documented GB unit to numeric memory',()=>{
    const fields=readMetalConfiguration({configuration:[{key:'CPU',value:'2 × Xeon Gold 6140 · 36C/72T'},{key:'memory',value:'64'},{key:'storage',value:'1.6TB NVMe'},{key:'flavor',value:'example'}]})
    expect(metalHardware(fields).map(f=>f.value)).toEqual(['2 × Xeon Gold 6140 · 36C/72T','64 GB','1.6TB NVMe'])
    expect(otherMetalFields(fields)).toEqual([{name:'flavor',value:'example'}])
  })
  it('handles keyed configuration and known scalar hardware fields without inventing missing hardware',()=>{
    const fields=readMetalConfiguration({configuration:{CPU_Model:'Xeon',ramType:'DDR4'},cpu_model:'outdated',memory_gb:64,unrelated:'unknown'})
    expect(metalHardware(fields).map(f=>f.value)).toEqual(['Xeon','64 GB · DDR4','未提供'])
    expect(metalHardware(readMetalConfiguration({configuration:[{key:'flavor',value:'x64'}]})).every(f=>f.value==='未提供')).toBe(true)
  })
})
