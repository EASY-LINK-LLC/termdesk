import type { InjectionKey } from 'vue'
import type { NginxPreset } from '../../shared/nginxSiteConfig'

export const nginxTemplateKey:InjectionKey<{
  read(key:NginxPreset):string|undefined
  save(key:NginxPreset,original:string|undefined,text:string):Promise<void>
}> = Symbol('nginxTemplate')
