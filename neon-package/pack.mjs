import * as fs from 'node:fs/promises'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { build, Platform, Arch } from 'electron-builder'
import { getCurrentFuseWire, FuseV1Options, FuseState } from '@electron/fuses'
import { listPackage,extractFile } from '@electron/asar'
import assert from 'node:assert/strict'

const root=import.meta.dirname
const { stage, app, version }=JSON.parse(await fs.readFile(path.join(root,'current.json'),'utf8'))
assert.equal(path.dirname(stage),root)
assert.equal(path.dirname(app),stage)
const manifest=JSON.parse(await fs.readFile(path.join(stage,'manifest.json'),'utf8'))
assert.equal(manifest.version,version)
const reuse=process.argv.find(arg=>arg.startsWith('--verify='))
const output=reuse?path.join(stage,reuse.slice(9)):await fs.mkdtemp(path.join(stage,'win-'))
assert.equal(path.dirname(output),stage)
const exeDir=path.join(output,'win-unpacked')
const archive=path.join(exeDir,'resources/app.asar')
const runtime=path.resolve(root,'../framepress-source/node_modules/electron')
const electronVersion=JSON.parse(await fs.readFile(path.join(runtime,'package.json'),'utf8')).version
const cache=path.join(process.env.LOCALAPPDATA,'electron/Cache')
const name=`electron-v${electronVersion}-win32-x64.zip`
const checks=JSON.parse(await fs.readFile(path.join(runtime,'checksums.json'),'utf8'))
const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
const paths=await fs.readdir(cache,{recursive:true})
const zip=path.join(cache,paths.find(item=>path.basename(item)===name))
assert.equal(sha(await fs.readFile(zip)),checks[name])
const icon=path.join(stage,'NeonCompress.ico')
const artifactName=`NeonCompress-${version}-Instalador-x64.exe`
const full=!process.argv.includes('--dir')
const outputFiles=reuse?[path.join(output,artifactName)]:await build({
 projectDir:app,
 targets:Platform.WINDOWS.createTarget(full?'nsis':'dir',Arch.x64),
 publish:'never',
 config:{
   productName:'NeonCompress',appId:'local.neoncompress.desktop',
   directories:{app,output,buildResources:stage},electronVersion,electronDist:zip,
   files:['electron/**/*','shared/**/*','.output/public/**/*','package.json'],
   extraFiles:[{from:path.join(stage,'NeonCompressCLI.exe'),to:'NeonCompressCLI.exe'}],
   extraResources:[{from:path.join(stage,'engine.node'),to:'engine.node'},{from:path.join(stage,'motor'),to:'motor'},{from:path.join(stage,'AVISOS.txt'),to:'AVISOS.txt'}],
   asar:{smartUnpack:false},npmRebuild:false,buildDependenciesFromSource:false,compression:'normal',
   toolsets:{winCodeSign:'1.1.0',nsis:'1.2.1'},
   electronFuses:{
     onlyLoadAppFromAsar:true,enableEmbeddedAsarIntegrityValidation:true,
     runAsNode:false,enableNodeOptionsEnvironmentVariable:false,enableNodeCliInspectArguments:false,
     grantFileProtocolExtraPrivileges:false
   },
   win:{icon,signExecutable:false,artifactName,executableName:'NeonCompress'},
   nsis:{
     oneClick:false,allowElevation:false,perMachine:false,
     installerLanguages:['es_ES','en_US'],language:'3082',
     allowToChangeInstallationDirectory:true,installerIcon:icon,uninstallerIcon:icon,
     createDesktopShortcut:true,createStartMenuShortcut:true,shortcutName:'NeonCompress',
     packElevateHelper:false,deleteAppDataOnUninstall:false,runAfterFinish:true,
     differentialPackage:false,artifactName
   },
   async afterPack({appOutDir}){
      assert.equal(path.resolve(appOutDir),exeDir)
      await fs.rm(path.join(exeDir,'resources/default_app.asar'),{force:true})
      await fs.rm(path.join(exeDir,'version'),{force:true})
   }
 }
})
const exe=path.join(exeDir,'NeonCompress.exe')
const wire=await getCurrentFuseWire(exe)
for(const name of ['EnableEmbeddedAsarIntegrityValidation','OnlyLoadAppFromAsar','EnableNodeCliInspectArguments','RunAsNode','EnableNodeOptionsEnvironmentVariable','GrantFileProtocolExtraPrivileges']){
  const shouldEnable=['EnableEmbeddedAsarIntegrityValidation','OnlyLoadAppFromAsar'].includes(name)
  assert.equal(wire[FuseV1Options[name]],shouldEnable?FuseState.ENABLE:FuseState.DISABLE,name)
}
const files=listPackage(archive).map(k=>k.replaceAll('\\','/').replace(/^\//,''))
assert(files.includes('.output/public/index.html'))
assert(files.includes('electron/main.cjs'))
assert(files.includes('shared/track-indices.cjs') && files.includes('shared/audio-formats.json'))
assert(!files.some(k=>k.includes('node_modules')||/\.(map|vue|mts|ts|log|ps1)$/.test(k)))
const assets=files.filter(k=>/\.(js|cjs)$/.test(k))
assert.deepEqual(assets.sort(),Object.keys(manifest.hashes).sort())
for(const [file,row] of Object.entries(manifest.hashes)){
 assert.equal(sha(extractFile(archive,path.normalize(file))),row.distributed,file)
 const current=await fs.readFile(path.resolve(root,'../framepress-source',file))
 assert.equal(sha(current),row.source,'Fuente modificada durante la compilación: '+file)
}
assert.equal(sha(await fs.readFile(path.join(exeDir,'resources/engine.node'))),manifest.binding)
assert.equal(sha(await fs.readFile(path.join(exeDir,'NeonCompressCLI.exe'))),manifest.cli)
assert.equal(sha(await fs.readFile(path.resolve(root,'../framepress-source/native/engine.node'))),manifest.binding)
for(const [name,value] of Object.entries(manifest.media)){
 assert.equal(sha(await fs.readFile(path.join(exeDir,'resources/motor',name))),value,name)
}
const result={stage,output,exe,archive,files,wire,assets,setup:full?path.join(output,artifactName):undefined}
if(full)result.sha256=sha(await fs.readFile(result.setup))
await fs.writeFile(path.join(root,'built.json'),JSON.stringify(result,null,2))
console.log(JSON.stringify({version,outputFiles,exe,archive,setup:result.setup,sha256:result.sha256,protected:assets.length}))
