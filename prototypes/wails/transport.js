import { Call, Events } from '/wails/runtime.js'

// Serialise before returning. The original renderer clears credential objects
// immediately after invoking the preload. Keep terminal writes in input order.
const subscriptions = new Map()
const writes = new Map()
function invoke(channel, ...args) {
  const payload = JSON.stringify(args)
  const missing = args.flatMap((arg,index)=>arg===undefined?[index]:[])
  const call = () => Call.ByName('main.Desktop.Invoke',channel,payload,missing)
    .catch(() => { throw new Error('桌面服务调用失败，请检查程序是否正常运行') })
    .then(result => {
      if (result.error) throw new Error(result.error)
      return result.value
    })
  if (channel !== 'ssh:write') return call()
  const id = args[0]
  const pending = (writes.get(id) || Promise.resolve()).then(call)
  writes.set(id, pending)
  const done = () => { if (writes.get(id) === pending) writes.delete(id) }
  pending.then(done,done)
  return pending
}
export const ipcRenderer = {
  invoke,
  send(channel, ...args) { void invoke(channel,...args).catch(()=>{}) },
  sendSync(channel, value) {
    if(channel === 'files:native-drag-available') return false
    if(channel === 'settings:terminal'){
      if(value !== undefined) localStorage.setItem('lab-theme',value)
      return localStorage.getItem('lab-theme')
    }
    return null
  },
  on(channel, listener) {
    const off = Events.On('td:'+channel, event => {
      const args=event.data
      if(channel==='rdp:event' && args[0]?.type==='frame'){
        const frame=args[0].frame
        if(typeof frame.data!=='string')return
        if(Uint8Array.fromBase64)frame.data=Uint8Array.fromBase64(frame.data)
        else {
          const text=atob(frame.data)
          const bytes=new Uint8Array(text.length)
          for(let i=0;i<text.length;i++)bytes[i]=text.charCodeAt(i)
          frame.data=bytes
        }
      }
      listener(null,...args)
    })
    subscriptions.set(listener,off)
  },
  removeListener(_channel, listener) {
    subscriptions.get(listener)?.()
    subscriptions.delete(listener)
  }
}
export const contextBridge = {
  exposeInMainWorld(key, api) {
    // Use the OS title bar on Windows until overlay hit-testing is validated.
    delete api.window.setTitleBarColors
    Object.defineProperty(window,key,{value:api})
  }
}
export const webUtils = {getPathForFile(){ return '' }}
