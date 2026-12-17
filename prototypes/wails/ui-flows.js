// Runs unmodified in both renderers, only on isolated empty test profiles.
// Record structural fingerprints, control counts and dimensions. Never
// collect form values, labels, markup, screenshots or IPC data in the report.
export async function exerciseUI(){
 const api=window.termdesk, points=[]
 let stage=30
 const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms))
 async function wait(check){
  for(let n=0;n<150;n++){
   const result=await check()
   if(result)return result
   await sleep(35)
  }
  throw Error()
 }
 const all=(sel,root=document)=>Array.from(root.querySelectorAll(sel))
 const visible=node=>node&&node.getClientRects().length&&getComputedStyle(node).visibility!=='hidden'
 const find=sel=>wait(()=>all(sel).find(visible))
 const button=(label,sel='button')=>wait(()=>all(sel).find(b=>!b.disabled&&visible(b)&&(b.getAttribute('aria-label')===label||b.textContent.trim()===label)))
 const press=async(label,sel)=>{const b=await button(label,sel);b.click()}
 const field=label=>find('input[aria-label="'+label+'"]')
 function edit(el,value){
  el.value=value
  el.dispatchEvent(new Event('input',{bubbles:true}))
 }
 const check=value=>{if(!value)throw Error()}
 async function submit(form){
  await sleep(70)
  const b=await find(form+' button[type="submit"]:not(:disabled)')
  b.click()
 }
 const dialog='.dialog-content'
 const closed=()=>wait(()=>!document.querySelector(dialog))
 async function cancel(){
  await press('取消',dialog+' button')
  await closed()
 }
 async function point(id,selector){
  stage=id
  const el=await find(selector)
  await document.fonts.ready
  await sleep(220)
  const box=el.getBoundingClientRect()
  check(box.width>10&&box.height>10&&box.left>=-1&&box.right<=innerWidth+1)
  let hash=0
  const controls=all('button,input,textarea,[role="combobox"],[role="radio"]',el).filter(visible)
  for(const control of controls){
   const caption=control.tagName==='BUTTON'&&control.getAttribute('role')!=='combobox'?control.textContent.trim():''
   const token=[control.tagName,control.getAttribute('role'),control.getAttribute('aria-label'),control.getAttribute('type'),control.getAttribute('placeholder'),caption].join('|')
   for(const ch of token)hash=(Math.imul(hash,31)+ch.codePointAt(0))|0
  }
  points.push(id,controls.length,hash,Math.round(box.width),Math.round(box.height))
 }
 const nav=async label=>{
  const b=await wait(()=>all('nav[aria-label="主导航"] button').find(node=>visible(node)&&node.textContent.trim().startsWith(label)))
  b.click()
 }
 try{
  let password=crypto.randomUUID()
  await button('使用主密码创建')
  await point(30,'.security-gate')
  await press('使用主密码创建')
  await find('.security-secret-field input')
  await point(31,'form.security-form')
  for(const input of all('.security-secret-field input'))edit(input,password)
  await submit('form.security-form')
  await point(32,'.host-library-actions')
  const fixtures=[
   ['新增 Linux SSH','ssh','linux.example.test','root',22],
   ['新增 Windows RDP','rdp','win.example.test','administrator',3389],
   ['新增串口','serial','COM3','',0]
  ]
  for(const [i,[title,protocol,address,user,port]] of fixtures.entries()){
   const serial=protocol==='serial'
   const label=serial?'串口设备':'主机地址'
   stage=33+2*i
   await press(title)
   await field(label)
   await point(stage,dialog)
   check((await field('主机名称')).value==='')
   if(serial)check((await field('波特率')).value==='115200')
   else {
    check((await field('用户名')).value===user&&Number((await field('端口')).value)===port)
    if(protocol==='rdp')edit(await field('RDP 域'),'LAB')
    else edit(await field('用户名'),'fixture')
   }
   edit(await field(label),address)
   await press('保存主机',dialog+' button')
   await closed()
   const card=await wait(()=>all('.host-library-card').find(c=>c.textContent.includes(address)))
   check(visible(card))
   card.querySelector('.host-library-edit').click()
   await find('#host-form-edit')
   await point(stage+1,dialog)
   check((await field(label)).value===address)
   await cancel()
  }
  stage=39
  await press('新增 Windows RDP')
  edit(await field('主机名称'),'discard')
  edit(await field('端口'),'3399')
  await cancel()
  await press('新增 Windows RDP')
  check((await field('主机名称')).value===''&&(await field('端口')).value==='3389')
  await cancel()
  await press('新建分组')
  await point(40,dialog)
  edit(await find('#group-form input'),'Lab')
  await press('创建分组',dialog+' button')
  await closed()
  await wait(()=>all('.group-select').some(b=>b.textContent.includes('Lab')))
  ;(await find('.group-select')).click()
  await find('.host-library-card')
  await press('列表视图','.view-switch button')
  await find('.host-library-list')
  await point(41,'.hosts-body')
  await press('卡片视图','.view-switch button')
  await find('.host-library-card')
  await wait(()=>!document.querySelector('.host-library-list'))
  await point(42,'.hosts-body')
  const data=await api.load()
  check(data.hosts.length===3&&data.groups.length===1)
  const host=data.hosts.find(h=>h.protocol==='ssh')
  check(host?.username==='fixture'&&data.hosts.find(h=>h.protocol==='rdp')?.domain==='LAB'&&data.hosts.find(h=>h.protocol==='serial')?.serial.baudRate===115200)
  if(!(await api.rdp.info()).available||!(await api.vault.available()))throw Error()
  const sid=await api.ssh.create(host)
  await api.ssh.close(sid)
  await nav('密钥管理')
  await point(43,'.keychain-toolbar')
  for(const [i,label] of ['导入私钥','生成密钥','新增密码'].entries()){
   const direct=all('.keychain-direct-action').find(b=>b.textContent.includes(label))
   if(visible(direct))await press(label,'.keychain-direct-action')
   else{
    const group=await find('.keychain-action-group:first-child .keychain-group-menu:not(:disabled)')
    group.focus()
    group.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',code:'Enter',bubbles:true,cancelable:true}))
    await press(label,'.action-menu-item')
   }
   await point(44+i,dialog)
   if(i<2)await cancel()
  }
  const secret=crypto.randomUUID(),name='Desktop credential'
  edit(await field('凭据名称'),name)
  edit(await field('凭据账号'),host.username)
  edit(await field('保存的密码'),secret)
  await press('保存','button[form="vault-form"]')
  await closed()
  await wait(()=>document.querySelector('.keychain-content')?.textContent.includes(name))
  const [item]=await api.vault.list()
  check(item.name===name&&item.password===undefined)
  await api.vault.bind(host,item.id,null)
  check((await api.vault.forHost(host))?.id===item.id)
  check(await api.vault.exportCredential(item.id,item.revision??0,password)===secret)
  const snippet=await api.snippets.save({name:'Desktop snippet',command:'pwd'})
  check((await api.snippets.list()).some(row=>row.id===snippet.id))
  await nav('防火墙模板')
  await point(47,'.ft-empty')
  await press('新建模板')
  await point(48,'.ft-editor')
  await cancel()
  await nav('VMRack')
  await point(49,'.vm-accounts')
  await press('添加账号','.vm-page button')
  await point(56,dialog)
  await cancel()
  ;(await find('.sidebar-bottom button')).click()
  await point(50,'.settings-page')
  for(const [i,label] of ['导入数据库','切换到 YubiKey','修改主密码'].entries()){
   await press(label,'.settings-page button')
   await point(51+i,dialog)
   if(i===2){
    const newPassword=crypto.randomUUID()
    edit(await field('当前主密码'),password)
    edit(await field('新主密码'),newPassword)
    edit(await field('确认新主密码'),newPassword)
    await sleep(70)
    ;(await find('button[form="security-password-form"]:not(:disabled)')).click()
    await closed()
    password=newPassword
   }else await cancel()
  }
  await nav('主机')
  await find('.host-library-card')
  await press('锁定工作区')
  await wait(()=>api.security.status().then(state=>state.locked))
  await point(54,'.workspace-lock')
  stage=57
  edit(await find('.workspace-lock input[type="password"]'),password)
  await submit('.workspace-lock form.security-form')
  await wait(()=>!document.querySelector('.workspace-lock'))
  await point(55,'.host-library-actions')
  check(await api.vault.exportCredential(item.id,item.revision??0,password)===secret)
  check((await api.load()).hosts.some(h=>h.id===host.id)&&(await api.vault.forHost(host))?.id===item.id)
  await api.snippets.remove(snippet.id,snippet.updatedAt)
  check((await api.snippets.list()).length===0)
  stage=100
 }catch{
  // No values or exception details are exported.
 }
 return [stage,...points]
}
