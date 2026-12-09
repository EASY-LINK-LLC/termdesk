import type { Host } from './model'
import type { RdpPrototypeApi } from '../../prototypes/rdp/renderer/model'
export type RdpListing = import('./files').Listing & {rootLabel:string;shareId:string}
export interface RdpConnect { host:Host; password?:string; useSaved?:boolean; remember?:boolean; width:number; height:number }
export interface RdpApi extends Omit<RdpPrototypeApi,'connect'|'suspend'> {
 portScript(id:string, port:number, delivery:'send'|'save'):Promise<boolean>
 connect(input:RdpConnect):Promise<{id:string}>
 sendLocalFiles(input:{id:string;root:string;path:string;names:string[]}):Promise<void>
 receiveFiles(input:{id:string;root:string;path:string}):Promise<void>
 fileList(input:{id:string;path:string;probe?:boolean},onPreview?:(listing:RdpListing)=>void):Promise<RdpListing|null>
 fileMutate(input:{id:string;share:string;action:'mkdir'|'rename'|'delete';parent:string;name:string;newName?:string}):Promise<boolean>
 fileCopy(input:{id:string;root:string;path:string;remoteDir:string;names:string[];direction:'upload'|'download'}):Promise<boolean>
 sendFilePlugin(id:string):Promise<void>
 obstruct(value:boolean):Promise<void>
}
