import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type { DesktopApi } from '../shared/model'
import type { NativeDragEvent, Transfer } from '../shared/files'
import type { SshEvent } from '../shared/ssh'
import type { RdpListing } from '../shared/rdp'
let fileListSequence=0
const api: DesktopApi = {
  toolbox: {
    probe:(kind,fields)=>ipcRenderer.invoke('tools:probe',kind,fields),
    cancel:()=>ipcRenderer.invoke('tools:cancel'),
    connect:address=>ipcRenderer.invoke('tools:connect',address),
    send:text=>ipcRenderer.invoke('tools:send',text),
    disconnect:()=>ipcRenderer.invoke('tools:disconnect'),
    onSocket:callback=>{
      const listener=(_event:Electron.IpcRendererEvent,update:import('../shared/toolbox').SocketUpdate)=>callback(update)
      ipcRenderer.on('tools:socket',listener)
      return ()=>ipcRenderer.off('tools:socket',listener)
    }
  },
  apiClient: {
    grpcMethods:request=>ipcRenderer.invoke('api:grpc-methods',request),
    onGrpcMessage:callback=>{
      const listener=(_event:Electron.IpcRendererEvent,message:string)=>callback(message)
      ipcRenderer.on('api:grpc-message',listener)
      return ()=>ipcRenderer.off('api:grpc-message',listener)
    },
    variables:()=>ipcRenderer.invoke('api:variables'),
    updateVariables:(origin,values)=>ipcRenderer.invoke('api:update-variables',origin,values),
    list:()=>ipcRenderer.invoke('api:list'),
    change:change=>ipcRenderer.invoke('api:change',change),
    send:request=>ipcRenderer.invoke('api:send',request),
    cancel:()=>ipcRenderer.invoke('api:cancel')
  },
  dataSources: {
    list:()=>ipcRenderer.invoke('sources:list'),
    save:input=>ipcRenderer.invoke('sources:save',input),
    remove:(id,revision)=>ipcRenderer.invoke('sources:remove',id,revision),
    test:input=>ipcRenderer.invoke('sources:test',input),
    connect:(id,revision)=>ipcRenderer.invoke('sources:connect',id,revision),
    catalog:(id,search,cursor)=>ipcRenderer.invoke('sources:catalog',id,search,cursor),
    browse:(id,request)=>ipcRenderer.invoke('sources:browse',id,request),
    disconnect:()=>ipcRenderer.invoke('sources:disconnect'),
    onClose:callback=>{
      const listener=(_event:Electron.IpcRendererEvent,id:string)=>callback(id)
      ipcRenderer.on('sources:closed',listener)
      return ()=>ipcRenderer.removeListener('sources:closed',listener)
    }
  },
  team:{
    profiles:()=>ipcRenderer.invoke('team:profiles'),
    renameProfile:(id,note)=>ipcRenderer.invoke('team:renameProfile',id,note),
    removeProfile:id=>ipcRenderer.invoke('team:removeProfile',id),
    enterProfile:(id,manual)=>ipcRenderer.invoke('team:enterProfile',id,manual),
    login:server=>ipcRenderer.invoke('team:login',server),
    authenticate:(id,credentials)=>ipcRenderer.invoke('team:authenticate',id,credentials),
    logout:()=>ipcRenderer.invoke('team:logout'),
    refresh:()=>ipcRenderer.invoke('team:refresh'),
    connect:(id,grantId,cols,rows,local)=>ipcRenderer.invoke('team:connect',id,grantId,cols,rows,local),
    write:(id,data)=>ipcRenderer.invoke('team:write',id,data),
    resize:(id,cols,rows)=>ipcRenderer.invoke('team:resize',id,cols,rows),
    history:id=>ipcRenderer.invoke('team:history',id),
    performance:id=>ipcRenderer.invoke('team:performance',id),
    close:id=>ipcRenderer.invoke('team:close',id),
    file:(id,request)=>ipcRenderer.invoke('team:file',id,request),
    rdp:(id,instruction)=>ipcRenderer.invoke('team:rdp',id,instruction),
    saveDesktopFile:(id,name,type,data)=>ipcRenderer.invoke('team:saveDesktopFile',id,name,type,data),
    sign:payload=>ipcRenderer.invoke('team:sign',payload),
    plans:()=>ipcRenderer.invoke('team:plans'),
    signPlan:id=>ipcRenderer.invoke('team:signPlan',id),
    stopPlan:id=>ipcRenderer.invoke('team:stopPlan',id),
    onEvent:callback=>{
      const listener=(_event:Electron.IpcRendererEvent,value:import('../shared/team').TeamEvent)=>callback(value)
      ipcRenderer.on('team:event',listener)
      return ()=>ipcRenderer.removeListener('team:event',listener)
    }
  },
  terminalSettings: process.platform==='win32' ? {
    read:()=>ipcRenderer.sendSync('settings:terminal'),
    write:value=>ipcRenderer.sendSync('settings:terminal',value)!==null
  } : undefined,
  vmrack:{
    recharge:(revision,account,network,amount)=>ipcRenderer.invoke('vmrack:recharge',revision,account,network,amount),
    connection:()=>ipcRenderer.invoke('vmrack:connection'),list:(revision,account)=>ipcRenderer.invoke('vmrack:list',revision,account),
    metalDetail:(revision,account,id)=>ipcRenderer.invoke('vmrack:metal-detail',revision,account,id),
    metalIps:(revision,account,id)=>ipcRenderer.invoke('vmrack:metal-ips',revision,account,id),
    metalLogs:(revision,account,id)=>ipcRenderer.invoke('vmrack:metal-logs',revision,account,id),
    metalCommand:(revision,account,id,command)=>ipcRenderer.invoke('vmrack:metal-command',revision,account,id,command),
    metalReinstall:(revision,account,id,input)=>ipcRenderer.invoke('vmrack:metal-reinstall',revision,account,id,input),
    metalWeb:(revision,account,id,action)=>ipcRenderer.invoke('vmrack:metal-web',revision,account,id,action),
    metalOpen:(revision,account,id,page)=>ipcRenderer.invoke('vmrack:metal-open',revision,account,id,page),
    metalLimits:(revision,account,id)=>ipcRenderer.invoke('vmrack:metal-limits',revision,account,id),
    detail:(revision,account,id)=>ipcRenderer.invoke('vmrack:detail',revision,account,id),
    serverRows:(revision,account,id,kind)=>ipcRenderer.invoke('vmrack:server-rows',revision,account,id,kind),
    serverCommand:(revision,account,id,command)=>ipcRenderer.invoke('vmrack:server-command',revision,account,id,command),
    enablePrivateIp:(revision,account,id)=>ipcRenderer.invoke('vmrack:enable-private-ip',revision,account,id),
    serverWeb:(revision,account,id,page)=>ipcRenderer.invoke('vmrack:server-web',revision,account,id,page),
    snapshotCommand:(revision,account,id,command)=>ipcRenderer.invoke('vmrack:snapshot-command',revision,account,id,command),
    backupCommand:(revision,account,id,command)=>ipcRenderer.invoke('vmrack:backup-command',revision,account,id,command),
    diskCommand:(revision,account,id,command)=>ipcRenderer.invoke('vmrack:disk-command',revision,account,id,command),
    renewalQuotes:(revision,account,id,resource)=>ipcRenderer.invoke(resource==='metal'?'vmrack:metal-renewal-quotes':resource==='disk'?'vmrack:disk-renewal-quotes':'vmrack:renewal-quotes',revision,account,id),
    reinstall:(revision,account,id,input)=>ipcRenderer.invoke('vmrack:reinstall',revision,account,id,input),
    quote:(revision,account,kind,values)=>ipcRenderer.invoke('vmrack:quote',revision,account,kind,values),
    purchaseWithPassword:(revision,account,ticket,password)=>ipcRenderer.invoke('vmrack:purchase-with-password',revision,account,ticket,password),
    purchase:(revision,account,ticket)=>ipcRenderer.invoke('vmrack:purchase',revision,account,ticket),
    order:(revision,account,id)=>ipcRenderer.invoke('vmrack:order',revision,account,id),
    orders:(revision,account,offset,limit)=>ipcRenderer.invoke('vmrack:orders',revision,account,offset,limit),
    catalog:(revision,account,which)=>ipcRenderer.invoke('vmrack:catalog',revision,account,which),
    firewallDetail:(revision,account,id)=>ipcRenderer.invoke('vmrack:firewall-detail',revision,account,id),
    firewallBindings:(revision,account,id)=>ipcRenderer.invoke('vmrack:firewall-bindings',revision,account,id),
    firewallCommand:(revision,account,id,command)=>ipcRenderer.invoke('vmrack:firewall-command',revision,account,id,command),
    resources:(revision,account,kind,relatedId)=>ipcRenderer.invoke('vmrack:resources',revision,account,kind,relatedId),
    createResource:(revision,account,kind,input)=>ipcRenderer.invoke('vmrack:create-resource',revision,account,kind,input),
    editResource:(revision,account,kind,id,edit)=>ipcRenderer.invoke('vmrack:edit-resource',revision,account,kind,id,edit),
    summary:(revision,id)=>ipcRenderer.invoke('vmrack:summary',revision,id),
    transferToken:(revision,id)=>ipcRenderer.invoke('vmrack:transfer-token',revision,id),
    userInfo:(revision,account)=>ipcRenderer.invoke('vmrack:user-info',revision,account),
    rename:(revision,id,alias)=>ipcRenderer.invoke('vmrack:rename',revision,id,alias),
    disconnect:(revision,id)=>ipcRenderer.invoke('vmrack:disconnect',revision,id),developer:region=>ipcRenderer.invoke('vmrack:developer',region),
    onChange:callback=>{const listener=()=>callback();ipcRenderer.on('vmrack:changed',listener);return()=>ipcRenderer.removeListener('vmrack:changed',listener)}
  },
  serial: {
    list: () => ipcRenderer.invoke('serial:list'),
    open: (id, path, settings) => ipcRenderer.invoke('serial:open', id, path, settings),
    write: (id, data) => ipcRenderer.invoke('serial:write', id, data),
    close: id => ipcRenderer.invoke('serial:close', id),
    onEvent: callback => {
      const listener = (_event: Electron.IpcRendererEvent, event: import('../shared/serial').SerialEvent) => callback(event)
      ipcRenderer.on('serial:event', listener)
      return () => ipcRenderer.removeListener('serial:event', listener)
    }
  },
  pivCard:request=>ipcRenderer.invoke('piv:card',request),
  fido:{
    approveLogin:id=>ipcRenderer.invoke('fido:approve-login',id),
    removeLocal:id=>ipcRenderer.invoke('fido:remove-local',id),list:()=>ipcRenderer.invoke('fido:list'),
    manage:(action,session)=>ipcRenderer.invoke('fido:manage',action,session),
    submitPin:(id,request)=>ipcRenderer.invoke('fido:pin',id,request),
  },
  rdp:{
    portScript:(id,port,delivery)=>ipcRenderer.invoke('rdp:port-script',{id,port,delivery}),
    info:()=>ipcRenderer.invoke('rdp:info'),connect:input=>ipcRenderer.invoke('rdp:connect',input),
    activate:id=>ipcRenderer.invoke('rdp:activate',id),bounds:input=>ipcRenderer.invoke('rdp:bounds',input),close:id=>ipcRenderer.invoke('rdp:close',id),
    command:input=>ipcRenderer.invoke('rdp:command',input),input:value=>ipcRenderer.invoke('rdp:input',value),releaseInput:id=>ipcRenderer.invoke('rdp:release-input',id),
    clipboard:input=>ipcRenderer.invoke('rdp:clipboard',input),present:input=>ipcRenderer.invoke('rdp:present',input),obstruct:value=>ipcRenderer.invoke('rdp:obstruct',value),
    dropFiles:(id,files)=>{if(!Array.isArray(files)||!files.length||files.length>64)throw new Error('每次最多放入 64 个文件或目录');const paths=files.map(file=>{const path=webUtils.getPathForFile(file);if(!path)throw new Error('请从系统文件管理器拖入实际文件');return path});return ipcRenderer.invoke('rdp:drop-files',{id,paths})},
    fileList:async(input,onPreview)=>{
      if(!onPreview)return ipcRenderer.invoke('rdp:file-list',input)
      const sequence=++fileListSequence
      const listener=(_event:Electron.IpcRendererEvent,key:number,listing:RdpListing)=>{if(key===sequence)onPreview(listing)}
      ipcRenderer.on('rdp:file-list-preview',listener)
      try{return await ipcRenderer.invoke('rdp:file-list',{...input,sequence})}
      finally{ipcRenderer.removeListener('rdp:file-list-preview',listener)}
    },
    fileMutate:input=>ipcRenderer.invoke('rdp:file-mutate',input),
    fileCopy:input=>ipcRenderer.invoke('rdp:file-copy',input),
    sendFilePlugin:id=>ipcRenderer.invoke('rdp:send-file-plugin',id),
    sendLocalFiles:input=>ipcRenderer.invoke('rdp:send-local-files',input),
    receiveFiles:input=>ipcRenderer.invoke('rdp:receive-files',input),
    startFileDrag:id=>ipcRenderer.send('rdp:file-drag',id),
    onEvent:callback=>{const listener=(_event:Electron.IpcRendererEvent,value:import('../../prototypes/rdp/renderer/model').PrototypeEvent)=>callback(value);ipcRenderer.on('rdp:event',listener);return()=>ipcRenderer.removeListener('rdp:event',listener)}
  },
  hostSystems:{list:()=>ipcRenderer.invoke('host-systems:list'),onChange:callback=>{const listener=(_event:Electron.IpcRendererEvent,value:import('../shared/hostSystems').HostSystemSnapshot)=>callback(value);ipcRenderer.on('host-systems:changed',listener);return()=>ipcRenderer.removeListener('host-systems:changed',listener)}},
  security:{beginTask:(kind,token)=>ipcRenderer.invoke('security:begin',kind,token),endTask:token=>ipcRenderer.invoke('security:end',token),focusTask:()=>ipcRenderer.invoke('security:focus'),
    prepareKeyChange:(target,token)=>ipcRenderer.invoke('security:prepare-key',target,token),
    registerNewKey:token=>ipcRenderer.invoke('security:register-key',token),
    confirmKeyChange:(name,token)=>ipcRenderer.invoke('security:confirm-key',name,token),
    removeKey:(serial,token)=>ipcRenderer.invoke('security:remove-key',serial,token),
    renameKey:(serial,name,token)=>ipcRenderer.invoke('security:rename-key',serial,name,token),
    verifyPasswordSwitch:token=>ipcRenderer.invoke('security:verify-switch',token),
    pair:(role,name,token)=>ipcRenderer.invoke('security:pair',role,name,token),
    useHardware:(minutes,current,token)=>ipcRenderer.invoke('security:hardware',minutes,current,token),
    openDatabaseDirectory:()=>ipcRenderer.invoke('database:open-directory'),
    onYubiKeyPrompt:callback=>{
      const listener=(_event:Electron.IpcRendererEvent,value:import('../shared/security').YubiKeyPromptEvent)=>callback(value)
      ipcRenderer.on('security:yubikey-prompt',listener)
      return ()=>ipcRenderer.removeListener('security:yubikey-prompt',listener)
    },
    selectDevice:(id,serial)=>ipcRenderer.invoke('security:select-device',id,serial),
    submitLoginPin:(id,pin)=>ipcRenderer.invoke('security:login-pin',id,pin),
    cancelOperation:id=>ipcRenderer.invoke('security:cancel',id),exportDatabase:token=>ipcRenderer.invoke('database:export',token),
    selectBackup:token=>ipcRenderer.invoke('database:select',token),importBackup:(password,token)=>ipcRenderer.invoke('database:import',password,token),status:()=>ipcRenderer.invoke('security:status'),setup:(password,minutes)=>ipcRenderer.invoke('security:setup',password,minutes),unlock:password=>ipcRenderer.invoke('security:unlock',password),lock:()=>ipcRenderer.invoke('security:lock'),setLockMinutes:minutes=>ipcRenderer.invoke('security:minutes',minutes),changePassword:(currentPassword,nextPassword,token)=>ipcRenderer.invoke('security:password',currentPassword,nextPassword,token),activity:()=>ipcRenderer.send('security:activity'),onChange:callback=>{const listener=(_event:Electron.IpcRendererEvent,state:import('../shared/security').SecurityState)=>callback(state);ipcRenderer.on('security:state',listener);return()=>ipcRenderer.removeListener('security:state',listener)}},
  window:{platform:process.platform,setTitleBarColors:colors=>ipcRenderer.invoke('window:titlebar-colors',colors),bootstrap:()=>ipcRenderer.invoke('window:bootstrap'),create:()=>ipcRenderer.invoke('window:create'),duplicate:host=>ipcRenderer.invoke('window:duplicate',host),onGeometry:callback=>{let active=true;const listener=(_event:Electron.IpcRendererEvent,value:import('../shared/window').WindowGeometry)=>{if(active)callback(value)};ipcRenderer.on('window:geometry',listener);void ipcRenderer.invoke('window:geometry').then(value=>{if(active)callback(value)}).catch(()=>{});return()=>{active=false;ipcRenderer.removeListener('window:geometry',listener)}}},
  load: async () => (await ipcRenderer.invoke('workspace:load')).data,
  snapshot: () => ipcRenderer.invoke('workspace:load'),
  save: (data,base) => ipcRenderer.invoke('workspace:save',data,base),
  onWorkspaceChange: callback => {
    const listener = (_event:Electron.IpcRendererEvent, snapshot:import('../shared/model').WorkspaceSnapshot) => callback(snapshot)
    ipcRenderer.on('workspace:changed',listener)
    return () => ipcRenderer.removeListener('workspace:changed',listener)
  },
  onVaultChange: callback => {
    const listener = () => callback()
    ipcRenderer.on('vault:changed',listener)
    return () => ipcRenderer.removeListener('vault:changed',listener)
  },
  snippets:{list:()=>ipcRenderer.invoke('snippets:list'),save:input=>ipcRenderer.invoke('snippets:save',input),remove:(id,updatedAt)=>ipcRenderer.invoke('snippets:remove',id,updatedAt)},
  vault:{yubiKeyHostIds:()=>ipcRenderer.invoke('vault:yubikey-hosts'),
    exportCredential:(id,revision,password)=>ipcRenderer.invoke('vault:export-credential',id,revision,password),revealRootPassword:hostId=>ipcRenderer.invoke('vault:reveal-root',hostId),unbind:hostId=>ipcRenderer.invoke('vault:unbind',hostId),available:()=>ipcRenderer.invoke('vault:available'),list:includeFido=>ipcRenderer.invoke('vault:list',includeFido),save:input=>ipcRenderer.invoke('vault:save',input),update:(id,input)=>ipcRenderer.invoke('vault:update',id,input),generate:(name,passphrase,username)=>ipcRenderer.invoke('vault:generate',name,passphrase,username),rename:(id,name)=>ipcRenderer.invoke('vault:rename',id,name),remove:(id,revision)=>ipcRenderer.invoke('vault:remove',id,revision),publicKey:id=>ipcRenderer.invoke('vault:public',id),forHost:host=>ipcRenderer.invoke('vault:host',host),bind:(host,id,expectedId,alternates)=>ipcRenderer.invoke('vault:bind',host,id,expectedId,alternates)},
  files: {
    defaultLocal:()=>ipcRenderer.invoke('files:default-local'),
    chooseLocal:()=>ipcRenderer.invoke('files:choose'),localList:(root,path)=>ipcRenderer.invoke('files:local',root,path),localAncestor:(root,levels)=>ipcRenderer.invoke('files:local-ancestor',root,levels),remoteList:(session,path)=>ipcRenderer.invoke('files:remote',session,path),
    mutate:(session,action,path,name)=>ipcRenderer.invoke('files:mutate',session,action,path,name),transfer:request=>ipcRenderer.invoke('files:transfer',request),transfers:()=>ipcRenderer.invoke('files:transfers'),cancel:id=>ipcRenderer.invoke('files:cancel',id),
    uploadDropped:(session,remoteDir,files)=>{
      if(!Array.isArray(files)||!files.length||files.length>200)throw new Error('每次最多拖入 200 个文件或目录')
      const paths=files.map(file=>{let path='';try{path=webUtils.getPathForFile(file)}catch{/* Only native files carry a disk-backed path. */}if(!path)throw new Error('请从 Finder 或系统文件管理器拖入实际文件或目录');return path})
      return ipcRenderer.invoke('files:upload-dropped',session,remoteDir,paths)
    },
    nativeDragAvailable:()=>ipcRenderer.sendSync('files:native-drag-available')===true,
    startRemoteDrag:(token,session,remoteDir,items)=>{ipcRenderer.send('files:start-native-drag',token,session,remoteDir,items);return true},
    cancelRemoteDrag:token=>ipcRenderer.send('files:cancel-native-drag',token),
    onNativeDrag:callback=>{const listener=(_event:Electron.IpcRendererEvent,value:NativeDragEvent)=>callback(value);ipcRenderer.on('files:native-drag-event',listener);return()=>ipcRenderer.removeListener('files:native-drag-event',listener)},
    chmod:(session,path,mode)=>ipcRenderer.invoke('files:chmod',session,path,mode),previewText:(session,path)=>ipcRenderer.invoke('files:preview-text',session,path),openRemote:(session,path,chooseApp=false)=>ipcRenderer.invoke('files:open-remote',session,path,chooseApp),
    onTransfer:callback=>{const listener=(_event:Electron.IpcRendererEvent,value:Transfer)=>callback(value);ipcRenderer.on('files:event',listener);return()=>ipcRenderer.removeListener('files:event',listener)}
  },
  ssh: {
    create: (host,mode) => ipcRenderer.invoke('ssh:create',host,mode), connect: (id,credentials) => ipcRenderer.invoke('ssh:connect',id,credentials),
    loginAccountAdminEnabled:id=>ipcRenderer.invoke('ssh:login-account-admin-enabled',id),
    listAuthorizedAccountKeys:id=>ipcRenderer.invoke('ssh:list-authorized-account-keys',id),
    configureLoginAccount:(id,username,ids,admin,change)=>ipcRenderer.invoke('ssh:configure-login-account',id,username,ids,admin,change),
    isRootSession:id=>ipcRenderer.invoke('ssh:is-root-session',id),
    listLinuxUsers:id=>ipcRenderer.invoke('ssh:list-linux-users',id),
    removeLinuxUser:(id,user)=>ipcRenderer.invoke('ssh:remove-linux-user',id,user),
    initializationUsed:id=>ipcRenderer.invoke('ssh:initialization-used',id),
    rootLoginPolicy:id=>ipcRenderer.invoke('ssh:root-policy',id),
    createAccount: (id,input) => ipcRenderer.invoke('ssh:create-account',id,input),
    enableAccountSu: (id,username) => ipcRenderer.invoke('ssh:enable-account-su',id,username),
    retryAccountKey: (id,username,rootPassword,port) => ipcRenderer.invoke('ssh:retry-account-key',id,username,rootPassword,port),
    operation:(id,kind,input)=>ipcRenderer.invoke('ssh:operation',id,kind,input),
    cancelScan:id=>ipcRenderer.invoke('ssh:cancel-scan',id),
    history: id => ipcRenderer.invoke('ssh:history',id),
    confirmElevation:(id,requestId,password)=>ipcRenderer.invoke('ssh:confirm-elevation',id,requestId,password),
    cancelElevation:(id,requestId)=>ipcRenderer.invoke('ssh:cancel-elevation',id,requestId),
    setHardwareForwarding:(id,enabled)=>ipcRenderer.invoke('ssh:hardware-forwarding',id,enabled),
    answerForwarding:(id,request,answer,pin)=>ipcRenderer.invoke('ssh:answer-forwarding',id,request,answer,pin),
    submitPin:(id,pin)=>ipcRenderer.invoke('ssh:fido-pin',id,pin),
    chooseKey: () => ipcRenderer.invoke('ssh:key'), write: (id,data) => ipcRenderer.invoke('ssh:write',id,data), resize: (id,cols,rows) => ipcRenderer.invoke('ssh:resize',id,cols,rows),
    ack: (id,bytes) => ipcRenderer.send('ssh:ack',id,bytes), close: id => ipcRenderer.invoke('ssh:close',id),
    onEvent: callback => {const listener=(_event:Electron.IpcRendererEvent,value:SshEvent)=>callback(value);ipcRenderer.on('ssh:event',listener);return()=>ipcRenderer.removeListener('ssh:event',listener)}
  }
}
contextBridge.exposeInMainWorld('termdesk',api)
