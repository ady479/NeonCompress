import * as fs from 'node:fs/promises'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { minify } from 'terser'
import Obfuscator from 'javascript-obfuscator'
import { Resvg } from '@resvg/resvg-js'
import pngToIco from 'png-to-ico'
import assert from 'node:assert/strict'
import workerInfo from './worker-info.cjs'

const root = import.meta.dirname
const src = path.resolve(root, '../framepress-source')
const pkg = JSON.parse(await fs.readFile(path.join(src, 'package.json'), 'utf8'))
const stage = await fs.mkdtemp(path.join(root, 'release-'))
const app = path.join(stage, 'app')
const hashes = {}
const hash = data => createHash('sha256').update(data).digest('hex')
const exec = (file, args) => execFileSync(file, args, {windowsHide:true,encoding:'utf8'}).trim()
const exists = file => fs.stat(file).then(stat => stat.isFile(),()=>false)
const write = async (file,bytes) => {
  await fs.mkdir(path.dirname(file),{recursive:true})
  await fs.writeFile(file,bytes,{flag:'wx'})
}
const binding=await fs.readFile(path.join(src,'native/engine.node'))
await write(path.join(stage,'engine.node'),binding)
const cli = await fs.readFile(path.join(src,'native/NeonCompressCLI.exe'))
await write(path.join(stage,'NeonCompressCLI.exe'),cli)
async function protect(relative,source) {
  const renderer=relative.endsWith('.js')
  const content=relative==='electron/engine.cjs'?source.replace('__ENGINE_BINDING_SHA256__',hash(binding)):source
  const result=await minify(content,{
    ecma:2022,module:renderer,toplevel:true,compress:{passes:2},mangle:true,
    format:{comments:false},sourceMap:false,
  })
  const code=Obfuscator.obfuscate(result.code,{
    target:renderer?'browser-no-eval':'node',compact:true,seed:parseInt(hash(source).slice(0,7),16),
    identifierNamesGenerator:'hexadecimal',renameGlobals:false,renameProperties:false,
    stringArray:true,stringArrayThreshold:0.85,stringArrayEncoding:[],stringArrayRotate:true,
    stringArrayShuffle:true,stringArrayCallsTransform:false,stringArrayIndexShift:true,
    stringArrayWrappersCount:1,transformObjectKeys:false,sourceMap:false,
    controlFlowFlattening:false,deadCodeInjection:false,debugProtection:false,selfDefending:false,
    disableConsoleOutput:false,unicodeEscapeSequence:false,ignoreImports:true,
  }).getObfuscatedCode()
  assert(!code.includes('sourceMappingURL') && !code.includes('sourcesContent'))
  assert.notEqual(hash(source),hash(code))
  const f=path.join(app,relative)
  await write(f,code)
  exec(process.execPath,['--check',f])
  console.log('Ofuscado',relative,Buffer.byteLength(code))
  hashes[relative]={source:hash(source),distributed:hash(code)}
}
await write(path.join(app,'package.json'),JSON.stringify({
  name:pkg.name,version:pkg.version,description:pkg.description,productName:pkg.productName,
  main:pkg.main,private:true,author:pkg.productName,type:'module'
}))
const native=await fs.readdir(path.join(src,'electron'))
for (const name of ['track-indices.cjs','video-segment.cjs','audio-formats.json','video-extensions.json']) {
  const key = 'shared/' + name
  const data = await fs.readFile(path.join(src, key), 'utf8')
  if (name.endsWith('.cjs')) await protect(key, data)
  else await write(path.join(app,key),JSON.stringify(JSON.parse(data)))
}
for(const name of native){
  const key='electron/'+name
  const data=await fs.readFile(path.join(src,key),'utf8')
  if(name.endsWith('.cjs'))await protect(key,data)
  else if(name==='native-messages.en.json')await write(path.join(app,key),JSON.stringify(JSON.parse(data)))
  else throw Error('Revisar antes del empaquetado: '+name)
}
for (const name of await fs.readdir(path.join(src,'.output/public'),{recursive:true,withFileTypes:true})){
  if(!name.isFile())continue
  const source=path.join(name.parentPath,name.name)
  const relative=path.relative(src,source).replaceAll('\\','/')
  assert(relative.startsWith('.output/public/'))
  if(relative.endsWith('.js')) await protect(relative,await fs.readFile(source,'utf8'))
  else if(/\.(json|css|html|woff2|webp|svg)$/.test(relative))await write(path.join(app,relative),await fs.readFile(source))
  else throw Error('Recurso inesperado: '+relative)
}
const svg=await fs.readFile(path.join(src,'public/favicon.svg'))
const icons=[16,24,32,48,64,128,256].map(width=>new Resvg(svg,{fitTo:{mode:'width',value:width}}).render().asPng())
await write(path.join(stage,'NeonCompress.ico'),await pngToIco(icons))
const ff=exec('where.exe',['ffmpeg.exe']).split(/\r?\n/)[0]
const bin=path.dirname(ff)
const origin=path.dirname(bin)
const kit=path.join(stage,'motor')
const motorFiles=['ffmpeg.exe','ffprobe.exe','avcodec-62.dll','avdevice-62.dll','avfilter-11.dll','avformat-62.dll','avutil-60.dll','swresample-6.dll','swscale-9.dll']
const media={}
const iconsFile=await fs.readFile(path.join(stage,'NeonCompress.ico'))
const tools={'ffmpeg.exe':'NeonCompress.exe','ffprobe.exe':'ffprobe/NeonCompress.exe'}
for(const name of motorFiles){
  const file=path.join(bin,name)
  const data=await fs.readFile(file)
  const outputName=tools[name] || name
  const bytes=tools[name] ? workerInfo(data,path.parse(name).name,pkg.version,iconsFile) : data
  await write(path.join(kit,outputName),bytes)
  media[outputName]=hash(bytes)
}
for(const name of ['LICENSE','README.txt'])await write(path.join(kit,name),await fs.readFile(path.join(origin,name)))
for(const prog of ['ffmpeg','ffprobe']){
 const file=path.join(kit,tools[prog+'.exe'])
 const version=execFileSync(file,['-version'],{cwd:kit,windowsHide:true,encoding:'utf8'}).split(/\r?\n/)[0]
 assert(version.includes('8.1.2'))
 console.log(version)
}
assert(exec(path.join(kit,tools['ffmpeg.exe']),['-hide_banner','-encoders']).includes('libsvtav1'))
let notices='NeonCompress '+pkg.version+'\r\n\r\nComponentes de terceros\r\n\r\nFFmpeg 8.1.2 y FFprobe 8.1.2, compilación de Gyan. En esta distribución se personalizaron el nombre, icono y recursos de versión para Windows. motor/NeonCompress.exe corresponde a ffmpeg.exe y motor/ffprobe/NeonCompress.exe corresponde a ffprobe.exe. Las bibliotecas se distribuyen sin cambios. Licencia, procedencia y referencia al código fuente en motor/README.txt y motor/LICENSE. Las licencias de Electron y Chromium se encuentran junto al ejecutable.\r\n'
const modules=path.join(src,'node_modules')
const deps=['@fontsource-variable/inter','@lucide/vue','nuxt','vue','vue-router','@vue/shared','@vue/runtime-core','@vue/reactivity','@vue/runtime-dom','@vue/devtools-api','@unhead/vue','unhead','defu','destr','devalue','klona','scule','ufo','unctx','ohash','hookable','ofetch','rou3','pathe','h3','cookie-es','consola','radix3','perfect-debounce','std-env','unenv','unplugin','vite','@nuxt/devalue','@nuxt/kit','@nuxt/schema','nanotar','unstorage','pinia','@vueuse/core','@vueuse/shared']
for(const dep of [...deps,'@vue/devtools-kit']){
 const dir=path.join(modules,dep)
 if(!await exists(path.join(dir,'package.json')))continue
 const file=(await fs.readdir(dir)).find(name=>/^licen[cs]e(?:\.md|\.txt)?$/i.test(name))
 if(!file){console.log('Sin archivo de licencia separado:',dep);continue}
 const bytes=await fs.readFile(path.join(dir,file),'utf8')
 notices+='\r\n\r\n'+dep+'\r\n'+bytes
}
await write(path.join(stage,'AVISOS.txt'),notices)
await write(path.join(stage,'manifest.json'),JSON.stringify({version:pkg.version,hashes,media,binding:hash(binding),cli:hash(cli)},null,2))
await fs.writeFile(path.join(root,'current.json'),JSON.stringify({stage,app,version:pkg.version}))
console.log(stage)
