'use strict'
const { contextBridge, ipcRenderer, webUtils } = require('electron')
const invoke = (method, value) => ipcRenderer.invoke(`rdp-prototype:${method}`, value)
contextBridge.exposeInMainWorld('rdpPrototype', {
  info: () => invoke('info'),
  connect: value => invoke('connect', value),
  activate: id => invoke('activate', id),
  bounds: value => invoke('bounds', value),
  close: id => invoke('close', id),
  command: value => invoke('command', value),
  suspend: value => invoke('suspend', value),
  input: value => invoke('input', value),
  releaseInput: id => invoke('release-input', id),
  clipboard: value => invoke('clipboard', value),
  dropFiles: (id, files) => {
    if (!Array.isArray(files) || !files.length || files.length > 64) return Promise.reject(new Error('每次最多放入 64 个文件或目录'))
    const paths = files.map(file => { const path = webUtils.getPathForFile(file); if (!path) throw new Error('请从系统文件管理器拖入实际文件'); return path })
    return invoke('drop-files', { id, paths })
  },
  startFileDrag: id => ipcRenderer.send('rdp-prototype:file-drag', id),
  present: value => invoke('present', value),
  onEvent(callback) {
    if (typeof callback !== 'function') throw new TypeError('callback required')
    const listener = (_event, value) => callback(value)
    ipcRenderer.on('rdp-prototype:event', listener)
    return () => ipcRenderer.removeListener('rdp-prototype:event', listener)
  }
})
