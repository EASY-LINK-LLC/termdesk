export interface TuningOverview {
  host:string
  login:string
  root:boolean
  algorithm:string|null
  available:string[]
  bbrModule:boolean
  savedAlgorithm:string
  version:string
  iface:string
  qdisc:string|null
  listeners:{address:string;queued:number;limit:number}[]
  listenersTotal:number|null
  somax:string|null
  syn:string|null
  overflows:number|null
  seconds:number
  connCount:string|null
  connMax:string|null
  swapTotal:number|null
  swapFree:number|null
  memAvailable:number|null
  swapRates:(number|null)[]
  swappiness:string|null
  nrOpen:string|null
  fileNr:string[]
}

export interface LimitDetails {
  target:string
  path:string
  soft:string
  hard:string
  saved:string[]
  version:string
  pam:boolean|null
  usePam:boolean|null
  active:boolean
  processes:{pid:string;used:number|null;soft:string|null;hard:string|null}[]
  processCount:number
}

export type TuningChange =
  | {setting:'algorithm';algorithm:string;previous:string;persist:boolean;version:string}
  | {setting:'nofile';unit:string;soft:number;hard:number;previous:string[];restart:boolean;version:string}
