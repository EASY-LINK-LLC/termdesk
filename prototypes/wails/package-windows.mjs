// Use the same NSIS template and upgrade identity as Electron. Only the
// prepackaged Go directory is archived, with no Electron runtime or npm files.
import builder from 'electron-builder'
import {readFileSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
import {join} from 'node:path'
import {audit} from './audit.mjs'

const projectDir=fileURLToPath(new URL('../../',import.meta.url))
const config=JSON.parse(readFileSync(join(projectDir,'config/electron-builder.json'),'utf8'))
const tag=process.argv[2]
if(tag && !/^\d+\.\d+\.\d+(?:\.\d+)?$/.test(tag))throw Error('Invalid build version')
const packageVersion=JSON.parse(readFileSync(join(projectDir,'package.json'),'utf8')).version
const output=join(projectDir,'release/wails/.packages.noindex',tag||packageVersion)
const prepackaged=join(output,'windows-x64')
const buildVersion=tag||packageVersion
const version=buildVersion.split('.').slice(0,3).join('.')
audit(prepackaged,{version:buildVersion})
await builder.build({
  projectDir,prepackaged,publish:'never',
  targets:builder.Platform.WINDOWS.createTarget('nsis',builder.Arch.x64),
  config:{
    extends:null,appId:config.appId,productName:config.productName,
    compression:config.compression,toolsets:config.toolsets,
    directories:{...config.directories,output},
    extraMetadata:{version},buildVersion,buildNumber:buildVersion.split('.')[3]||'0',
    win:{icon:config.win.icon,signExecutable:config.win.signExecutable},
    nsis:{...config.nsis,include:'prototypes/wails/windows-upgrade.nsh',
      artifactName:config.nsis.artifactName.replace('${version}',buildVersion),
      createDesktopShortcut:'always'}
  }
})
