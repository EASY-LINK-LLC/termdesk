import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { FinderDragController, loadFinderDragBridge } from '../src/main/finderDrag'
import type { FinderDragBridge, FinderDragBridgeEvent, FinderDragEvent, FinderDragFiles } from '../src/main/finderDrag'
import type { Transfer, TransferRequest } from '../src/shared/files'

let controller:FinderDragController,bridge:FinderDragBridge,files:FinderDragFiles,events:FinderDragEvent[]
let callback:(event:FinderDragBridgeEvent)=>void,items:{id:string;name:string;directory:boolean}[]
let enqueueResolve:(job:{id:string;request:TransferRequest})=>void,waitResolve:(task:Transfer)=>void
const request:TransferRequest={direction:'download',session:'session',root:'private',localDir:'',remoteDir:'/source',name:'file.txt'}
const task=(state:Transfer['state'],message=''):Transfer=>({id:'job',session:'session',direction:'download',name:'file.txt',total:4,done:state==='completed'?4:0,state,message})
const writes=async()=>{for(let i=0;i<6;i++)await Promise.resolve()}
beforeEach(()=>{
 vi.useFakeTimers();events=[]
 bridge={startDrag:vi.fn((_handle,value,_token,notify)=>{items=value;callback=notify}),complete:vi.fn(),cancel:vi.fn()}
 files={enqueuePromisedDownload:vi.fn(()=>new Promise<{id:string;request:TransferRequest}>(resolve=>{enqueueResolve=resolve})),waitForTransfer:vi.fn(()=>new Promise<Transfer>(resolve=>{waitResolve=resolve})),cancel:vi.fn()}
 controller=new FinderDragController({bridge,files,nativeHandle:()=>Buffer.alloc(8),verifySession:vi.fn(),notify:event=>events.push(event)})
})
afterEach(()=>{controller.dispose();vi.useRealTimers()})
function start(){controller.start('drag','session','/source',[{name:'file.txt',kind:'file'},{name:'folder',kind:'directory'}])}
function write(index=0){callback({type:'write',token:'drag',itemId:items[index].id,destination:'/chosen/'+items[index].name})}

it('starts synchronously with captured names and native directory types, without downloading before a drop',()=>{
 const values=[{name:'file.txt',kind:'file' as const}]
 controller.start('drag','session','/source',values);values[0].name='changed'
 expect(bridge.startDrag).toHaveBeenCalledOnce();expect(items[0].name).toBe('file.txt');expect(items[0].directory).toBe(false)
 expect(files.enqueuePromisedDownload).not.toHaveBeenCalled()
 controller.cancel('drag');start();expect(items.map(item=>item.directory)).toEqual([false,true])
})

it('keeps a copied drag alive when the native end event arrives before promise requests',async()=>{
 start();callback({type:'end',token:'drag',cancelled:false});expect(events).toEqual([{type:'end',token:'drag',cancelled:false}])
 vi.advanceTimersByTime(29_999);write()
 expect(files.enqueuePromisedDownload).toHaveBeenCalledWith('session','/source','file.txt','/chosen/file.txt','file')
 enqueueResolve({id:'job',request});await writes();expect(events).toContainEqual({type:'transfer',token:'drag',id:'job',request})
 vi.advanceTimersByTime(300_000);expect(bridge.complete).not.toHaveBeenCalled();expect(events.some(event=>event.type==='finished')).toBe(false)
 waitResolve(task('completed'));await writes();expect(bridge.complete).toHaveBeenCalledWith(items[0].id,undefined)
 // A receiver may request the next promise only after the prior download finishes.
 vi.advanceTimersByTime(29_999);write(1);expect(files.enqueuePromisedDownload).toHaveBeenLastCalledWith('session','/source','folder','/chosen/folder','directory')
 enqueueResolve({id:'second',request:{...request,name:'folder'}});await writes();waitResolve({...task('completed'),id:'second'});await writes()
 expect(events.filter(event=>event.type==='finished')).toEqual([{type:'finished',token:'drag'}])
 expect(bridge.complete).toHaveBeenCalledTimes(2)
})

it('expires unused consumers after native end, clears its timer and ignores stale callbacks',()=>{
 start();const old=callback;callback({type:'end',token:'drag',cancelled:false});vi.advanceTimersByTime(30_000)
 expect(events.filter(event=>event.type==='finished')).toHaveLength(1);expect(bridge.cancel).toHaveBeenCalledWith('drag')
 controller.start('drag','session','/source',[{name:'new.txt',kind:'file'}])
 old({type:'end',token:'drag',cancelled:true});expect(events.filter(event=>event.type==='finished')).toHaveLength(1)
 expect(files.enqueuePromisedDownload).not.toHaveBeenCalled()
})

it('does not finish before native end even if all promises already completed',async()=>{
 controller.start('drag','session','/source',[{name:'file.txt',kind:'file'}]);write();enqueueResolve({id:'job',request});await writes();waitResolve(task('completed'));await writes()
 expect(events.some(event=>event.type==='finished')).toBe(false)
 callback({type:'end',token:'drag',cancelled:false});expect(events.at(-1)).toEqual({type:'finished',token:'drag'})
})

it('cancels late enqueue results without releasing the reservation while they can still create jobs',async()=>{
 start();write();controller.cancel('drag')
 expect(events).toContainEqual({type:'end',token:'drag',cancelled:true});expect(events.some(event=>event.type==='finished')).toBe(false)
 enqueueResolve({id:'job',request});await writes();expect(files.cancel).toHaveBeenCalledWith('job');expect(events).toContainEqual({type:'transfer',token:'drag',id:'job',request})
 waitResolve(task('cancelled'));await writes()
 expect(events.filter(event=>event.type==='finished')).toHaveLength(1);expect(events.some(event=>event.type==='error')).toBe(false)
 expect(bridge.complete).toHaveBeenCalledTimes(2)
})

it('settles enqueue errors and failed transfers without leaking destination paths',async()=>{
 controller.start('drag','session','/source',[{name:'file.txt',kind:'file'}])
 vi.mocked(files.enqueuePromisedDownload).mockRejectedValueOnce(Object.assign(new Error("EACCES /private/chosen"),{code:'EACCES',path:'/private/chosen'}))
 write();await writes();expect(events.find(event=>event.type==='error')).toMatchObject({type:'error',message:'无法下载到 Finder，请检查连接和目标目录权限'})
 expect(JSON.stringify(events)).not.toContain('/private/chosen');callback({type:'end',token:'drag',cancelled:false});expect(events.at(-1)?.type).toBe('finished')
 events=[];controller.start('second','session','/source',[{name:'file.txt',kind:'file'}]);callback({type:'write',token:'second',itemId:items[0].id,destination:'/chosen/file.txt'});enqueueResolve({id:'job',request});await writes();waitResolve(task('failed','没有权限'));await writes()
 expect(events).toContainEqual({type:'error',token:'second',message:'没有权限'});expect(bridge.complete).toHaveBeenLastCalledWith(items[0].id,'没有权限')
})

it('cancels only batches owned by a closed session and tolerates a synchronous native cancellation callback',()=>{
 start();const firstCallback=callback
 controller.start('other','other-session','/source',[{name:'file.txt',kind:'file'}])
 vi.mocked(bridge.cancel).mockImplementation(token=>{if(token==='drag')firstCallback({type:'end',token,cancelled:true})})
 controller.cancelSession('session');expect(events.filter(event=>event.type==='finished').map(event=>event.token)).toEqual(['drag'])
 controller.cancelSession('session');expect(events.filter(event=>event.type==='finished')).toHaveLength(1)
 controller.dispose();expect(()=>controller.start('new','session','/source',[{name:'file.txt',kind:'file'}])).toThrow('窗口已关闭')
})

it('rejects invalid selection and source metadata before calling the native bridge',()=>{
 for(const [token,path,values]of [
  ['', '/source',[{name:'file.txt',kind:'file'}]],
  ['drag','relative',[{name:'file.txt',kind:'file'}]],
  ['drag','/source/../other',[{name:'file.txt',kind:'file'}]],
  ['drag','/source',[]],
  ['drag','/source',[{name:'../file',kind:'file'}]],
  ['drag','/source',[{name:'link',kind:'symlink'}]],
  ['drag','/source',[{name:'same',kind:'file'},{name:'same',kind:'directory'}]],
  ['drag','/source',Array.from({length:201},(_,i)=>({name:String(i),kind:'file'}))],
 ] as const)expect(()=>controller.start(token,'session',path,values as never)).toThrow()
 expect(bridge.startDrag).not.toHaveBeenCalled()
})

it('rejects malformed native destinations and duplicate promise callbacks without starting downloads',async()=>{
 start();callback({type:'write',token:'other',itemId:items[0].id,destination:'/chosen/file.txt'});expect(files.enqueuePromisedDownload).not.toHaveBeenCalled()
 callback({type:'write',token:'drag',itemId:items[0].id,destination:'relative'});await writes();expect(files.enqueuePromisedDownload).not.toHaveBeenCalled()
 write(1);write(1);expect(files.enqueuePromisedDownload).toHaveBeenCalledTimes(1)
 enqueueResolve({id:'job',request});await writes();waitResolve(task('completed'));await writes()
})

it('reports native start failures without retaining a drag and loads no optional binary on other platforms',()=>{
 vi.mocked(bridge.startDrag).mockImplementation(()=>{throw Error('native module failed')})
 start();expect(events.map(event=>event.type)).toEqual(['error','end','finished'])
 expect(loadFinderDragBridge(['/missing/native/finder-drag.node'],'win32')).toBeNull()
 expect(loadFinderDragBridge(['relative.node','/missing/native/finder-drag.node'],'darwin')).toBeNull()
})
