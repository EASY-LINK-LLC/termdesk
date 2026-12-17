// Local Apple Silicon packaging. Publish only verified archives, never a live
// .app in the release folder. Keep the unpacked build in the hidden stage.
import {audit} from './audit.mjs'
import {verifyWindowsInstaller} from './windows-resources.mjs'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {copyFileSync,existsSync,mkdirSync,mkdtempSync,readFileSync,renameSync,rmSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {tmpdir} from 'node:os'

const root=fileURLToPath(new URL('../../',import.meta.url))
const {version}=JSON.parse(readFileSync(join(root,'package.json'),'utf8'))
assert.match(version,/^\d+\.\d+\.\d+$/)
const stage=join(root,'release/wails/.packages.noindex',version)
const platform=process.argv[2]
assert.ok(platform==='mac'||platform==='win')
const parent=join(root,'release',platform)
mkdirSync(parent,{recursive:true})
const output=join(parent,version)
const dir=mkdtempSync(join(parent,'.archive-'))
const tmp=mkdtempSync(join(tmpdir(),'termdesk-check-'))
const run=(cmd,...args)=>execFileSync(cmd,args,{cwd:dir,encoding:'utf8'}).trim()
const files=[]
try {
  if(platform==='mac'){
    const src=join(stage,'mac-arm64')
    audit(src,{version})
    const app=join(src,'TermDesk.app')
    const plist=join(app,'Contents/Info.plist')
    for(const [key,value] of Object.entries({CFBundleName:'TermDesk',CFBundleExecutable:'TermDesk',CFBundleIdentifier:'com.laya.termdesk',
        CFBundleShortVersionString:version,CFBundleVersion:version,CFBundleIconFile:'icon.icns'})){
      assert.equal(run('plutil','-extract',key,'raw',plist),value)
    }
    run('cmp',join(root,'build/icon.icns'),join(app,'Contents/Resources/icon.icns'))
    run('lipo',join(app,'Contents/MacOS/TermDesk'),'-verify_arch','arm64')
    const zip='TermDesk-'+version+'-mac-arm64.zip'
    const dmg='TermDesk-'+version+'-mac-arm64.dmg'
    run('ditto','-c','-k','--keepParent','--norsrc',app,zip)
    run('unzip','-tq',zip)
    run('ditto','-xk',zip,tmp)
    run('codesign','--verify','--deep','--strict',join(tmp,'TermDesk.app'))
    run('diff','-qr',app,join(tmp,'TermDesk.app'))
    files.push(zip)
    if(!process.argv.includes('--zip-only')){
      run('hdiutil','create','-quiet','-format','ULMO','-fs','HFS+','-volname','TermDesk','-srcfolder',src,dmg)
      run('hdiutil','verify','-quiet',dmg)
      files.push(dmg)
    }
  }else{
    audit(join(stage,'windows-x64'),{version})
    const name='TermDesk-'+version+'-windows-x64'
    const exe=name+'-setup.exe',zip=name+'.zip'
    verifyWindowsInstaller(join(stage,exe),version)
    copyFileSync(join(stage,exe),join(dir,exe))
    run('zip','-q','-X',zip,exe)
    run('unzip','-tq',zip)
    run('unzip','-q',zip,'-d',tmp)
    run('cmp',exe,join(tmp,exe))
    files.push(exe,zip)
  }
  const sums=files.map(name=>createHash('sha256').update(readFileSync(join(dir,name))).digest('hex')+'  '+name)
  writeFileSync(join(dir,'SHA256SUMS.txt'),sums.join('\n')+'\n')
  run('shasum','-a','256','-c','SHA256SUMS.txt')
  if(!existsSync(output))renameSync(dir,output)
  else for(const file of [...files,'SHA256SUMS.txt'])renameSync(join(dir,file),join(output,file))
  console.log(output,files)
}catch(error){
  if(process.env.GITHUB_ACTIONS){
    const message=[error.message,error.stderr,error.stdout].filter(Boolean).join(' ').replace(/[\r\n]+/g,' ').slice(0,850)
    console.log('::error title=Archive verification::'+message.replaceAll('%','%25'))
  }
  throw error
}finally{
  rmSync(tmp,{recursive:true,force:true})
  if(existsSync(dir))rmSync(dir,{recursive:true,force:true})
}
