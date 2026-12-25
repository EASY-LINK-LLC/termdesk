import {evidenceHint} from '../../shared/team'

// This script runs only in the trusted sandboxed confirmation window.
export function consentScript(title:string,display:string[][],allowCopy:boolean){
  return `new Promise(resolve=>{
  document.querySelector('h1').textContent=${JSON.stringify(title)}
  for(const [k,v] of ${JSON.stringify(display)}){
    const row=document.createElement('div'),dt=document.createElement('dt'),dd=document.createElement('dd')
    if(k.endsWith('SHA-256'))dd.className='digest'
    dt.textContent=k;dd.textContent=v;row.append(dt,dd);document.querySelector('dl').append(row)
  }
  const approve=document.getElementById('approve')
  const list=document.querySelector('dl')
  const status=document.getElementById('status')
  const original=document.getElementById('original'),keep=document.getElementById('keep')
  const allowCopy=${JSON.stringify(allowCopy)}
  let selected=false
  if(allowCopy){
    original.hidden=false
    original.querySelector('p').textContent=${JSON.stringify('签署成功后，另存为新的 JSON 文件。'+evidenceHint)}
    keep.onclick=e=>{if(!e.isTrusted||keep.disabled)e.preventDefault();else selected=keep.checked}
  }
  const enable=()=>{approve.disabled=false;keep.disabled=!allowCopy}
  const reviewed=()=>{
    if(list.scrollTop+list.clientHeight+3>=list.scrollHeight){
      enable()
      status.textContent='请核对全部目标、操作和有效期。'
      list.removeEventListener('scroll',reviewed)
    }
  }
  list.tabIndex=0
  if(list.scrollHeight>list.clientHeight+3){
    status.textContent='请向下滚动，核对全部内容后再确认。'
    list.addEventListener('scroll',reviewed)
  }else enable()
  document.getElementById('cancel').onclick=e=>{if(e.isTrusted)window.close()}
  window.addEventListener('keydown',e=>{if(e.isTrusted&&e.key==='Escape')window.close()})
  approve.onclick=e=>{
    if(!e.isTrusted||approve.disabled)return
    approve.disabled=true
    const save=allowCopy&&!keep.disabled&&selected&&keep.checked
    keep.disabled=true;original.hidden=true
    document.getElementById('status').textContent='正在签署，指示灯闪烁时请触摸 YubiKey。'
    resolve(save?'original':true)
  }
})`
}
