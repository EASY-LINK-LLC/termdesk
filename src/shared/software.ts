import type { DatabaseInventory } from './dockerDatabase'

export const softwareNames = {
  supervisor: 'Supervisor', docker: 'Docker', nginx: 'Nginx', mysql: 'MySQL', postgresql: 'PostgreSQL', redis: 'Redis'
} as const
export type SoftwareId = keyof typeof softwareNames

export function dockerEngineVersion(packages:Record<string,string>) {
  return packages['docker-ce'] || packages['docker.io'] || packages['moby-engine']
}

export interface SoftwareChoice {
  name: string
  version: string
  packages: Record<string,string>
  action: 'install' | 'upgrade' | 'downgrade' | 'same' | 'complete'
  preferred: boolean
}
export interface SoftwareCatalog {
  manager: 'apt' | 'dnf'
  installed: Record<string,string>
  choices: SoftwareChoice[]
  reason: string
}
export interface SoftwareSelection {
  product: SoftwareId | 'systemd'
  manager: SoftwareCatalog['manager']
  choice: SoftwareChoice
}


export interface SoftwareInventory {
  databases?: DatabaseInventory
  manager: SoftwareCatalog['manager'] | 'none'
  products: Record<SoftwareId, Record<string,string>>
}
export interface SoftwareRemoval {
  product: SoftwareId
  manager: SoftwareInventory['manager']
  packages: Record<string,string>
}
