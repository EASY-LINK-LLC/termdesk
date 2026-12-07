/// <reference types="vite/client" />
import type { RdpPrototypeApi } from './model'
declare global { interface Window { rdpPrototype?: RdpPrototypeApi } }
export {}
