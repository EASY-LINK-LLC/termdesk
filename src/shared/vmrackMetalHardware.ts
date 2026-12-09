export type HardwareField={name:string;value:string}
const key=(name:string)=>name.trim().toLowerCase().replace(/[\s_.-]+/g,'')
const groups=[
  {name:'CPU',keys:['cpu','cpumodel','cpuname','processor','processormodel','处理器','处理器型号','cpu型号','cpucount','cpunum','cpucores','cputhreads']},
  {name:'内存',keys:['ram','memory','memorygb','ramgb','memorysize','memorysizegb','ramtype','memorytype','内存','内存容量','内存类型']},
  {name:'存储',keys:['disk','disks','diskmodel','disksize','disksizegb','diskgb','disktype','ssd','nvme','hdd','storage','storagegb','storagesize','storagetype','存储','硬盘','磁盘','硬盘容量','硬盘类型']}
]
const hardwareKeys=new Set(groups.flatMap(g=>g.keys))
const counters:Record<string,string>={cpucount:'颗',cpunum:'颗',cpucores:' 核',cputhreads:' 线程'}
function displayValue(k:string,v:string){
  if(!/^\d+(\.\d+)?$/.test(v))return v
  if(k in counters)return v+counters[k]
  if(k.endsWith('gb')||['memory','ram','memorysize','内存','内存容量'].includes(k))return v+' GB'
  return v
}
export function metalHardware(configuration:HardwareField[]=[]){
  return groups.map(group=>{
    const values=group.keys.flatMap(k=>configuration.filter(f=>key(f.name)===k).map(f=>displayValue(k,f.value)))
    return {name:group.name,value:[...new Set(values)].join(' · ')||'未提供'}
  })
}
export function otherMetalFields(configuration:HardwareField[]){
  return configuration.filter(f=>!hardwareKeys.has(key(f.name)))
}
// Forward catalog metadata only. Preserve the provider's model names and units.
export function readMetalConfiguration(row:Record<string,unknown>):HardwareField[]{
  const fields:HardwareField[]=[]
  function add(k:unknown,v:unknown){
    if(typeof k!=='string'||!(typeof v==='string'||typeof v==='number'&&Number.isFinite(v)))return
    const name=k.trim().slice(0,100),value=String(v).trim().slice(0,220)
    if(name&&value)fields.push({name,value})
  }
  const config=row.configuration
  if(Array.isArray(config)){
    for(const item of config)if(item&&typeof item==='object')add(item.key??item.name,item.value)
  }else if(config&&typeof config==='object'){
    for(const [k,v] of Object.entries(config))add(k,v)
  }
  for(const [k,v] of Object.entries(row)){
    if(hardwareKeys.has(key(k))&&!fields.some(f=>key(f.name)===key(k)))add(k,v)
  }
  return fields
}
