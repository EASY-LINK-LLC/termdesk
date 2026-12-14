import {createECDH} from 'node:crypto'
import {describe,expect,it} from 'vitest'
import {eligibleDevices,validPair,validStoredPair, type HardwareKey, type Pair} from '../src/main/secureNative'

function key(serial:number):HardwareKey{
  return {serial,public:createECDH('prime256v1').generateKeys().toString('base64')}
}
const primary=key(1),backup=key(2),other=key(3)
const pair:Pair=[primary,backup]
describe('PIV device eligibility before touch',()=>{
  it('prefers the primary even if the OS lists the backup first',()=>{
    expect(eligibleDevices([backup,other,primary],'open',pair)).toEqual(pair)
    expect(eligibleDevices([other,backup],'open',pair)).toEqual([backup])
    expect(eligibleDevices([other,primary],'open',[primary])).toEqual([primary])
  })
  it('reads legacy rosters without allowing new enrollment above nine and preserves recipient order for all currently paired keys',()=>{
    const keys:Pair=[primary,backup,...Array.from({length:98},(_,i)=>key(i+4))]
    const devices=[keys[99],other,keys[76],primary]
    expect(validPair(keys.slice(0,9))).toBe(true)
    expect(validPair(keys.slice(0,10))).toBe(false)
    expect(validPair(keys)).toBe(false)
    expect(validStoredPair(keys)).toBe(true)
    expect(validStoredPair([...keys,other])).toBe(false)
    expect(validStoredPair([...keys.slice(0,99),{...other,serial:keys[76].serial}])).toBe(false)
    expect(validStoredPair([...keys.slice(0,99),{...other,public:keys[76].public}])).toBe(false)
    expect(eligibleDevices(devices,'open',keys)).toEqual([primary,keys[76],keys[99]])
    expect(eligibleDevices([keys[99]],'open',keys)).toEqual([keys[99]])
    expect(eligibleDevices(devices,'pair',keys)).toEqual([other])
  })
  it('uses the supplied backup identities, independently of the current workspace',()=>{
    const devices=[primary,backup,other]
    expect(eligibleDevices(devices,'open',[other,backup])).toEqual([other,backup])
    expect(eligibleDevices(devices,'open',[other])).toEqual([other])
  })
  it('offers all new candidates only, excluding both current roles',()=>{
    expect(eligibleDevices([primary,backup],'pair')).toEqual(pair)
    expect(eligibleDevices([primary,backup],'pair',[primary])).toEqual([backup])
    expect(eligibleDevices([primary,other,backup],'pair',pair)).toEqual([other])
    expect(eligibleDevices([backup,primary],'pair',pair)).toEqual([])
  })
  it('never accepts a partial identity match or ambiguous device list',()=>{
    for(const partial of [{...other,serial:primary.serial},{...other,public:primary.public}]){
      expect(eligibleDevices([partial],'open',pair)).toEqual([])
      expect(eligibleDevices([partial],'pair',pair)).toEqual([])
      expect(()=>eligibleDevices([partial,primary],'open',pair)).toThrow('设备列表无效')
    }
  })
})
