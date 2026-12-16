import type { InjectionKey } from 'vue'

export const supervisorTemplateKey: InjectionKey<{
  read(): string | undefined
  save(original: string | undefined, text: string): Promise<void>
}> = Symbol('supervisorTemplate')
