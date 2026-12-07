export const softwareNames = {
  docker: 'Docker', nginx: 'Nginx', mysql: 'MySQL', postgresql: 'PostgreSQL', redis: 'Redis', supervisor: 'Supervisor'
} as const
export type SoftwareId = keyof typeof softwareNames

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
  product: SoftwareId
  manager: SoftwareCatalog['manager']
  choice: SoftwareChoice
}


export interface SoftwareInventory {
  manager: SoftwareCatalog['manager']
  products: Record<SoftwareId, Record<string,string>>
}
export interface SoftwareRemoval {
  product: SoftwareId
  manager: SoftwareInventory['manager']
  packages: Record<string,string>
}
