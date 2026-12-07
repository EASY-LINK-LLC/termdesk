import { expect,it } from 'vitest'
import { reserveFileAccess } from '../src/main/fileAccess'

it('shares reads but reserves overlapping writes across windows and releases on completion',()=>{
 const path={store:'server:22',path:'/files/photos',write:false}
 const releaseA=reserveFileAccess([path]),releaseB=reserveFileAccess([{...path}])
 const child={...path,path:path.path+'/one',write:true}
 try{
  expect(()=>reserveFileAccess([child])).toThrow('正在被')
  reserveFileAccess([{...child,store:'other:22'}])()
  reserveFileAccess([{...child,path:'/files/photos-old'}])()
  releaseA();expect(()=>reserveFileAccess([child])).toThrow()
 }finally{releaseA();releaseB()}
 const release=reserveFileAccess([child])
 try{expect(()=>reserveFileAccess([path])).toThrow()}finally{release()}
})
