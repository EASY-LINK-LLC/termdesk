'use strict'
const fs = require('node:fs/promises')
const { constants } = require('node:fs')
const { join, dirname } = require('node:path')
const { randomUUID } = require('node:crypto')

const chunkSize = 8192
const maxPending = 8
// The Windows ActiveX helper accepts at most 32 pending UI commands.
const maxUploadWindow = process.platform === 'win32' ? 24 : 128
function fileName(name) {
  if (typeof name !== 'string' || !name.length || name.length > 255 || /[<>:"/\\|?*\x00-\x1f\x7f]|[. ]$/.test(name) ||
      /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[0-9¹²³]|LPT[0-9¹²³])(?:\.|$)/i.test(name))
    throw new Error('名称不适用于 Windows 文件传输')
  return name
}
function directory(path) {
  if (path === '/') return path
  if (typeof path !== 'string' || !path.startsWith('/') || path.length > 4096) throw new Error('无效的远程目录')
  path.slice(1).split('/').forEach(fileName)
  return path
}
function child(path, name) { return directory((path === '/' ? '' : path) + '/' + fileName(name)) }
function createFileChannel(send, available, waitForUploadDrain) {
  const pending = new Map(), appends = new Map()
  let editing = false, fileEdits = false, copying = false, generation = 0, browseRevision = 0, currentShare, wakeUpload
  function cancel() {
    generation++
    for (const job of [...pending.values(), ...appends.values()]) job.reject(new Error('RDP 文件会话已中断'))
    wakeUpload?.()
  }
  function request(op, fields, id = randomUUID(), browseOptions) {
    const jobs = op === 'append' ? appends : pending
    if (!available() || jobs.size >= (op === 'append' ? maxUploadWindow : maxPending)) throw new Error('RDP 文件会话不可用')
    return new Promise((resolve, reject) => {
      const rows = [], ids = new Set([id])
      const retryTimers = []
      let previewSent = false
      function stopRetries() {
        for (const timeout of retryTimers) clearTimeout(timeout)
      }
      function finish(){
        clearTimeout(timer); stopRetries()
        for (const key of ids) jobs.delete(key)
      }
      const fail = error => { finish(); reject(error) }
      const probe = browseOptions?.probe && fields.path === '/'
      let responded = false
      const timer = setTimeout(() => {
        if (probe && !responded) { finish(); resolve(null); return }
        fail(new Error('当前 RDP 文件通道未返回数据，请重试'))
      }, probe ? 8000 : 20000)
      const job = { reject: fail, accept(value, more, rootLabel, share, responseId, supportsEdits) {
        // The first responding request owns the entire paged result.
        responded = true
        stopRetries()
        for (const key of ids) if (key !== responseId) { jobs.delete(key); ids.delete(key) }
        timer.refresh()
        if (value && typeof value.error === 'string') return fail(new Error(value.error.slice(0, 500)))
        if (op === 'list') {
          if (!Array.isArray(value) || value.length > 16 || rows.length + value.length > 50000) throw new Error('无效目录响应')
          for (const item of value) {
            if (typeof item?.name !== 'string' || !item.name.length || item.name.length > 255 || /[\\/\0]/.test(item.name) ||
                !['file','directory','symlink'].includes(item.kind) || !Number.isSafeInteger(item.size) || item.size < 0 || !Number.isSafeInteger(item.modified))
              throw new Error('无效的远程目录项')
            rows.push({name:item.name,kind:item.kind,size:item.size,modified:item.modified})
          }
          if (typeof share !== 'string' || !/^[0-9a-f-]{36}$/i.test(share)) throw new Error('Windows 文件插件版本不匹配')
          if (fields.share && fields.share !== share) throw new Error('共享目录已更换，请刷新文件栏')
          const label = typeof rootLabel === 'string' ? rootLabel.slice(0,4096) : ''
          if (more) {
            if (!previewSent && browseOptions?.onPreview && rows.length) {
              previewSent = true
              browseOptions.onPreview({path:fields.path,items:rows.slice(),shareId:share,rootLabel:label})
            }
            return
          }
          value = {path: fields.path, items: rows, fileEdits:supportsEdits, shareId: share, rootLabel: label}
        } else if (more) throw new Error('无效文件响应')
        finish(); resolve(value)
      } }
      function transmit(key){
        ids.add(key); jobs.set(key,job)
        const packet = Buffer.from(JSON.stringify({ ...fields, op, id:key })).toString('base64')
        if (packet.length > 30000 || !send({type:'file-channel',packet})) throw new Error('文件通道不可用')
      }
      if (browseOptions && (currentShare || probe)) {
        // A newly connected desktop can precede the plug-in's channel reader.
        const delays = probe ? [350, 1250, 4000] : [1500]
        for (const delay of delays) {
          retryTimers.push(setTimeout(() => {
            if (!available() || !browseOptions.current() || pending.size >= maxPending) return
            try { transmit(randomUUID()) } catch (error) { fail(error) }
          }, delay))
        }
      }
      try { transmit(id) } catch(error) { fail(error) }
    })
  }
  function observe(packet) {
    if ((!pending.size && !appends.size) || typeof packet !== 'string' || packet.length > 32000) return
    let job
    try {
      const message = JSON.parse(Buffer.from(packet, 'base64').toString('utf8'))
      job = pending.get(message.id) || appends.get(message.id)
      job?.accept(message.value, message.more === true, message.rootLabel, message.share, message.id, message.fileEdits === true)
    } catch (error) { job?.reject(error) }
  }
  const list = (path, share) => request('list', {path: directory(path), share})
  async function copy({ remoteDir, localDir, names, direction, signal, onProgress }) {
    directory(remoteDir)
    if (!['upload','download'].includes(direction) || !Array.isArray(names) || !names.length || names.length > 64) throw new Error('无效文件传输请求')
    names.forEach(fileName)
    if (copying || editing) throw new Error('此 RDP 会话正在处理文件')
    if (!currentShare) throw new Error('请先读取共享目录')
    copying = true
    const share = currentShare
    const fileRequest = (op,fields,id) => request(op,{...fields,share},id)
    const epoch = generation
    let count = 0
    const check = () => { signal?.throwIfAborted(); if (generation !== epoch || !available()) throw new Error('RDP 文件会话已中断') }
    async function uploadFile(handle, token, name, expected) {
      const buffer = Buffer.alloc(128 * 1024)
      let offset = 0, acknowledged = 0, inFlight = 0, windowSize = 6
      let failure, wakeSender, active = true
      function wake() { wakeSender?.() }
      function checkUpload() {
        if (failure) throw failure
        check()
      }
      async function waitForChange() {
        checkUpload()
        await new Promise(resolve => { wakeSender = resolve })
        wakeSender = undefined
        checkUpload()
      }
      async function waitForPipe(drain) {
        let flushed = false
        drain.then(() => { flushed = true; wake() }, error => { failure ??= error; wake() })
        const timeout = setTimeout(() => { failure ??= new Error('本机 RDP 文件通道写入超时'); wake() }, 20000)
        try {
          while (!flushed) await waitForChange()
        } finally { clearTimeout(timeout) }
      }
      async function append(block) {
        const sentAt = performance.now()
        inFlight++
        try {
          const ok = await fileRequest('append', {token, data: block.toString('base64')})
          if (!active || failure) return
          if (ok !== true) throw new Error('Windows 文件块写入未确认')
          check()
          acknowledged += block.length
          onProgress?.(name, acknowledged, expected)
          // Grow on prompt acknowledgements; avoid building a long queue on slow links.
          const latency = performance.now() - sentAt
          if (latency < 1000) windowSize = Math.min(maxUploadWindow, windowSize + 1)
          else if (latency > 2000) windowSize = Math.max(1, windowSize - 1)
        } catch (error) { failure ??= error }
        finally { inFlight--; wake() }
      }

      wakeUpload = wake
      signal?.addEventListener('abort', wake)
      try {
        while (offset < expected) {
          checkUpload()
          const {bytesRead} = await handle.read(buffer, 0, Math.min(buffer.length, expected - offset), offset)
          if (!bytesRead) throw new Error('源文件已发生变化')
          for (let pos = 0; pos < bytesRead; pos += chunkSize) {
            checkUpload()
            while (inFlight >= windowSize) await waitForChange()
            const drain = waitForUploadDrain?.()
            if (drain) { await waitForPipe(drain); checkUpload() }
            // append serializes the block before yielding, preserving file order.
            void append(buffer.subarray(pos, Math.min(pos + chunkSize, bytesRead)))
          }
          offset += bytesRead
        }
        while (inFlight) await waitForChange()
        checkUpload()
      } finally {
        active = false
        wakeUpload = undefined
        signal?.removeEventListener('abort', wake)
        // A cancelled write can still receive delayed replies after a new copy starts.
        for (const job of appends.values()) job.reject(new Error('上传已停止'))
      }
    }
    async function copyFile(remote, local, upload, expected) {
      const name = remote.slice(remoteDir === '/' ? 1 : remoteDir.length + 1)
      onProgress?.(name,0,expected)
      const token = randomUUID()
      let handle, partial, started = false
      try {
        if (upload) {
          handle = await fs.open(local, constants.O_RDONLY | (constants.O_NOFOLLOW || 0))
          const stat = await handle.stat()
          if (!stat.isFile() || stat.size !== expected) throw new Error('源文件已发生变化')
        } else {
          try { await fs.lstat(local); throw new Error('本机已有同名项目') }
          catch (error) { if (error.code !== 'ENOENT') throw error }
          const tempPath = join(dirname(local),'.termdesk-' + randomUUID() + '.partial')
          handle = await fs.open(tempPath,'wx',0o600); partial = tempPath
        }
        check()
        const remoteSize = await fileRequest(upload?'write':'read',{path:remote},token)
        started = true
        if (!upload && remoteSize !== expected) throw new Error('远程文件大小已发生变化，请刷新后重试')
        if (upload) {
          await uploadFile(handle, token, name, expected)
        } else {
          let offset = 0
          while (offset < expected) {
            check()
            const value = await fileRequest('next',{token})
            if (typeof value !== 'string' || value.length > 10924) throw new Error('无效文件数据')
            const bytes = Buffer.from(value,'base64')
            if (!bytes.length || bytes.length > Math.min(chunkSize,expected-offset)) throw new Error('远程文件长度异常')
            await handle.writeFile(bytes); offset += bytes.length
            onProgress?.(name,offset,expected)
          }
        }
        check(); await fileRequest('finish',{token}); started = false
        await handle.close(); handle = null
        if (!upload) {
          check()
          try { await fs.link(partial,local) }
          catch (error) {
            if (!['ENOTSUP','EOPNOTSUPP','EPERM','ENOSYS'].includes(error.code)) throw error
            await fs.copyFile(partial,local,constants.COPYFILE_EXCL)
          }
        }
      } finally {
        if (handle) await handle.close().catch(()=>{})
        if (partial) await fs.unlink(partial).catch(()=>{})
        if (started && available()) await fileRequest('cancel',{token}).catch(()=>{})
      }
    }
    async function walk(remoteParent, localParent, item, depth) {
      check()
      if (depth > 64 || ++count > 50000) throw new Error('超出目录传输上限')
      const remote = child(remoteParent,item.name), local = join(localParent,fileName(item.name))
      const upload = direction === 'upload'
      if (!['file','directory'].includes(item.kind)) throw new Error('仅支持普通文件和目录')
      if (item.kind === 'file') return copyFile(remote,local,upload,item.size)
      if (upload) await fileRequest('mkdir',{path:remote})
      else await fs.mkdir(local,{mode:0o700})
      const children = upload ? await localEntries(local,await fs.readdir(local)) : (await list(remote,share)).items
      for (const entry of children) await walk(remote,local,entry,depth+1)
    }
    async function localEntries(parent,names) {
      if (names.length > 50000) throw new Error('目录超过 50000 项')
      const result = []
      for (const name of names) {
        check(); const stat = await fs.lstat(join(parent,fileName(name)))
        result.push({name,kind:stat.isDirectory()?'directory':stat.isFile()?'file':'other',size:stat.size})
      }
      return result
    }
    try {
      const selected = direction === 'upload' ? await localEntries(localDir,names) : (await list(remoteDir,share)).items.filter(item=>names.includes(item.name))
      if (selected.length !== names.length) throw new Error('选中的文件已发生变化，请刷新')
      check()
      for (const item of selected) await walk(remoteDir,localDir,item,0)
    } finally { copying = false }
  }
  async function browse(path,onPreview,probe=false) {
    const revision = ++browseRevision
    const listing = await request('list',{path:directory(path)},randomUUID(),{current:()=>revision===browseRevision,onPreview,probe})
    if (listing && revision === browseRevision) { currentShare = listing.shareId; fileEdits = listing.fileEdits }
    return listing
  }
  async function mutate({action,parent,name,newName,share,confirmDelete}) {
    if (!['mkdir','rename','delete'].includes(action)) throw new Error('无效文件操作')
    if (!currentShare || currentShare !== share) throw new Error('共享目录已更换，请刷新文件栏')
    if (action !== 'mkdir' && !fileEdits) throw new Error('请在 Windows 端更新并重新打开 TermDeskFiles.exe，然后刷新文件栏')
    if (editing || copying) throw new Error('此 RDP 会话正在处理文件')
    const path = child(directory(parent),name)
    const fields = {path,share}
    if (action === 'rename') fields.name = fileName(newName)
    const epoch = generation
    editing = true
    try {
      if (action === 'delete' && !await confirmDelete(path)) return false
      if (generation !== epoch || currentShare !== share || !available()) throw new Error('RDP 文件会话已变更')
      if (await request(action,fields) !== true) throw new Error('无效文件操作响应')
      return true
    } finally { editing = false }
  }
  return {list:browse,copy,mutate,cancel,observe}
}
module.exports = {createFileChannel}
