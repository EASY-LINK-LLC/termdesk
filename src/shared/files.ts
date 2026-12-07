export interface FileItem { name: string; kind: 'directory' | 'file' | 'symlink' | 'other'; size: number; modified: number; permissions?: string }
export interface Listing { path: string; items: FileItem[] }
export interface LocalFolder { token: string; label: string }
export interface LocalNavigation { root: LocalFolder; listing: Listing }
export type TransferRequest =
 | { session: string; direction: 'upload' | 'download'; root: string; localDir: string; remoteDir: string; name: string; localName?: string }
 | { session: string; direction: 'remote-copy'; targetSession: string; sourceDir: string; targetDir: string; name: string }
export interface DroppedUploadResult { jobs: { id: string; name: string; request: TransferRequest }[]; error?: string }
export interface NativeDragItem { name: string; kind: 'file' | 'directory' }
export type NativeDragEvent =
 | { type: 'transfer'; token: string; id: string; request: TransferRequest }
 | { type: 'error'; token: string; message: string }
 | { type: 'end'; token: string; cancelled: boolean }
 | { type: 'finished'; token: string }
export interface Transfer { id: string; session: string; targetSession?: string; direction: 'upload' | 'download' | 'remote-copy'; name: string; total: number; done: number; state: 'queued' | 'running' | 'completed' | 'cancelled' | 'failed'; message: string }
export function transferSessions(value: { session: string; targetSession?: string }): string[] { return [...new Set(value.targetSession ? [value.session, value.targetSession] : [value.session])] }
export interface FileApi {
 defaultLocal(): Promise<LocalFolder>
 chooseLocal(): Promise<LocalFolder | null>
 localList(root:string,path:string): Promise<Listing>
 localAncestor(root:string,levels:number): Promise<LocalNavigation>
 remoteList(session:string,path:string): Promise<Listing>
 mutate(session:string,action:'mkdir'|'rename'|'delete',path:string,name?:string): Promise<boolean>
 chmod(session:string,path:string,mode:number): Promise<boolean>
 previewText(session:string,path:string): Promise<string>
 openRemote(session:string,path:string,chooseApp?:boolean): Promise<boolean>
 transfer(request:TransferRequest): Promise<string>
 uploadDropped(session:string,remoteDir:string,files:File[]): Promise<DroppedUploadResult>
 nativeDragAvailable(): boolean
 startRemoteDrag(token:string,session:string,remoteDir:string,items:NativeDragItem[]): boolean
 cancelRemoteDrag(token:string): void
 onNativeDrag(callback:(event:NativeDragEvent)=>void):()=>void
 transfers(): Promise<Transfer[]>
 cancel(id:string): Promise<void>
 onTransfer(callback:(transfer:Transfer)=>void):()=>void
}
