'use strict'
// Small host API for the shared TermDesk services. Both ends use private
// inherited pipes. No command server, localhost listener or renderer-supplied
// filenames for native helpers. Stdout is reserved for framed messages.
const {EventEmitter}=require('node:events')
const {createInterface}=require('node:readline')
const {join,resolve}=require('node:path')
const {homedir,tmpdir}=require('node:os')
const {mkdirSync}=require('node:fs')
const root=resolve(__dirname,'../..')
process.resourcesPath=root
const profile=process.argv[2]
if(!profile||resolve(profile)!==profile)throw Error('Missing workspace directory')
mkdirSync(profile,{recursive:true,mode:0o700})
const handlers=new Map(),windows=new Map(),pending=new Map()
const ipcMain=exports.ipcMain=new EventEmitter()
ipcMain.handle=(name,fn)=>handlers.set(name,fn)
const relay=exports.relay=new EventEmitter()
relay.command=(action,options)=>native(action,null,options)
const powerMonitor=exports.powerMonitor=new EventEmitter()
const app=exports.app=new EventEmitter()
let sequence=0,windowSequence=0,quitting=false

function send(value){
  process.stdout.write(JSON.stringify(value)+'\n')
}
function native(op,window,options={},signal){
  const id=++sequence
  return new Promise((resolve,reject)=>{
    const abort=()=>{pending.delete(id);reject(Error('操作已取消'))}
    if(signal?.aborted)return abort()
    signal?.addEventListener('abort',abort,{once:true})
    pending.set(id,reply=>{
      signal?.removeEventListener('abort',abort)
      if(reply.error)reject(Error(reply.error))
      else resolve(reply.value)
    })
    send({native:op,id,window:window?.id||1,options})
  })
}
const bestEffort=(op,win,options)=>{void native(op,win,options).catch(()=>{})}
function close(){
  if(quitting)return
  const event={preventDefault(){quitting=true}}
  app.emit('will-quit',event)
  if(!quitting)process.exit(0)
  else setTimeout(()=>process.exit(1),5000).unref()
}
Object.assign(app,{
  isPackaged:true,
  // WebView2 flags are configured once by Desktop.setupApp before startup.
  commandLine:{getSwitchValue:key=>key==='disable-features'?'RemoveRedirectionBitmap':''},
  setName(){},setAppUserModelId(){},
  getPath(name){
    const paths={userData:profile,appData:resolve(profile,'..'),home:homedir(),temp:tmpdir()}
    if(!paths[name])throw Error('Unsupported path')
    return paths[name]
  },
  getAppPath:()=>root,
  requestSingleInstanceLock:()=>true, // Enforced by the Wails host.
  whenReady:()=>Promise.resolve(),
  quit(){if(quitting){app.emit('quit',{},0);process.exit(0)}else close()}
})
exports.session={fromPartition(){throw Error('此版本暂未接入 VMRack 独立网页会话')}}
exports.safeStorage={decryptStringAsync(){throw Error('请使用原版导出加密数据库后导入')}}
exports.shell={
  openPath:path=>native('openPath',null,{path}).then(()=>'',()=> '打开失败'),
  openExternal:url=>native('external',null,{url})
}
exports.dialog={
  showMessageBox(window,options){
    const {signal,...body}=options
    return native('confirm',window,body,signal)
  },
  showOpenDialog:(window,options)=>native('open',window,options),
  showSaveDialog:(window,options)=>native('save',window,options)
}
exports.screen=Object.assign(new EventEmitter(),{getDisplayMatching(bounds){return {scaleFactor:bounds.scale||1}}})
exports.clipboard={
  readText:()=>native('readClipboard'),
  writeText:text=>native('writeClipboard',null,{text})
}

class DesktopWindow extends EventEmitter{
  constructor(options){
    super()
    if(options.parent||options.modal)throw Error('此版本暂未接入此独立网页窗口')
    this.title=options.title
    this.id=++windowSequence
    this.geometry={x:0,y:0,width:options.width,height:options.height,scale:1}
    this.webContents=Object.assign(new EventEmitter(),{
      id:this.id,mainFrame:{},isDestroyed:()=>this.isDestroyed(),
      setWindowOpenHandler(){},setIgnoreMenuShortcuts(){},getBackgroundThrottling:()=>false,
      send:(event,...args)=>{
        if(this.isDestroyed())return
        if(event==='rdp:event'&&args[0]?.type==='frame'){
          const {data,...frame}=args[0].frame
          // Writes are synchronous with respect to the JS event loop. Use
          // binary frame bodies, never JSON arrays of millions of pixels.
          send({event,window:this.id,args:[{...args[0],frame}],bytes:data.length})
          process.stdout.write(data)
        }else send({event,window:this.id,args})
      }
    })
    windows.set(this.id,this)
  }
  loadFile(){send({event:'ready',window:this.id,title:this.title});return Promise.resolve()}
  isDestroyed(){return !windows.has(this.id)}
  isMinimized(){return !!this.geometry.minimized}
  isFullScreen(){return !!this.geometry.fullscreen}
  isFocused(){return !!this.geometry.focused}
  isVisible(){return !this.isMinimized()&&!this.isDestroyed()}
  getContentBounds(){return this.geometry}
  getBounds(){return this.geometry}
  getContentSize(){return [this.geometry.width,this.geometry.height]}
  getNativeWindowHandle(){
    const bytes=Buffer.alloc(8)
    bytes.writeBigUInt64LE(BigInt(this.geometry.handle||0))
    return bytes
  }
  setMenu(){}
  setTitleBarOverlay(){}
  setFullScreen(enabled){bestEffort('fullscreen',this,{enabled})}
  focus(){bestEffort('focus',this)}
  restore(){this.focus()}
  show(){this.focus()}
  destroy(){
    this.emit('close')
    windows.delete(this.id)
    this.emit('closed')
  }
}
exports.BrowserWindow=DesktopWindow

async function receive(packet){
  const {id,channel}=packet
  if(packet.relay){
    relay.emit(packet.relay,packet)
    return
  }
  if(packet.reply){
    const done=pending.get(id)
    pending.delete(id)
    done?.(packet)
    return
  }
  if(packet.shutdown)return close()
  const window=windows.get(packet.window)
  if(packet.lifecycle){
    if(packet.lifecycle==='lock'){powerMonitor.emit('lock-screen');return}
    if(!window)return
    if(packet.lifecycle==='closed'){window.destroy();return}
    if(packet.geometry)window.geometry=packet.geometry
    if(packet.lifecycle==='reload')window.webContents.emit('did-start-navigation',{},'',false,true)
    else window.emit(packet.lifecycle)
    return
  }
  try{
    if(!window||quitting)throw Error('窗口已关闭')
    const args=packet.args
    for(const index of packet.missing||[])args[index]=undefined
    const event={sender:window.webContents,senderFrame:window.webContents.mainFrame}
    const handler=handlers.get(channel)
    if(!handler&&!['security:activity','ssh:ack','files:cancel-native-drag'].includes(channel))throw Error('未支持此桌面操作')
    const value=handler?await handler(event,...args):(ipcMain.emit(channel,event,...args),event.returnValue)
    send({id,value})
  }catch(error){
    send({id,error:error instanceof Error?error.message:'操作失败'})
  }
}
const input=createInterface({input:process.stdin,crlfDelay:Infinity})
input.on('line',line=>{void receive(JSON.parse(line))})
input.on('close',close)
process.stdout.on('error',close)
