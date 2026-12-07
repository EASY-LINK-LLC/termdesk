/// <reference types="vite/client" />
import type { DesktopApi } from '../../shared/model'
declare global { interface Window { termdesk?: DesktopApi } }
export {}
