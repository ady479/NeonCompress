'use strict'
// Test only the synthetic fixtures from the comparison, without publishing any output.
const path = require('node:path')
const fs = require('node:fs')
const crypto = require('node:crypto')
const assert = require('node:assert/strict')
const phase = process.env.NC_QA_PHASE3 || path.resolve(__dirname, '../../phase3')
const packed = process.argv[2] === 'pack'
const records = []
const source = path.join(phase, 'media/light.mkv')
const outputs = [0,1].map(i=>path.join(phase, 'runs/light-10-6-24-'+i+'-nc/out.mkv'))
const digest = file=>crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
const files = [source, ...outputs]
async function check(p, old) {
 const tools = packed ? require('../neoncompress-audit-runtime.cjs').mediaPrograms(old ? baseline.archive : candidate.archive) : {ffmpeg:'ffmpeg',ffprobe:'ffprobe'}
 process.env.FRAMEPRESS_FFMPEG = tools.ffmpeg
 process.env.FRAMEPRESS_FFPROBE = tools.ffprobe
 const {probeVideo} = require(path.join(p,'ffmpeg.cjs'))
 const {verifyOutput} = require(path.join(p,'verify.cjs'))
 const video = await probeVideo(source,{deferThumbnail:true})
 const expected = {format:'mkv',pixelFormat:'yuv420p10le',duration:1.6,segment:{start:0,duration:1.6,args:[]},fps:30,frames:48,
   dimensions:{width:1280,height:720,sar:1},sourceArgs:['-i',source],sourceVideo:video.videoTiming,hdrSource:video.hdrSource,
   audio:[],subtitles:[],chapters:[],sourceMetadata:video.sourceMetadata}
 console.log('source',video.hdrSource)
 for(const output of outputs) {
  const result=await verifyOutput(output,expected,{...tools,signal:AbortSignal.timeout(60000)})
  records.push({version:old?'1.2.3':'1.2.5',file:digest(output),frames:result.videoFrames,safeToRecycle:result.safeToRecycle,warnings:result.warnings})
  assert.equal(result.videoFrames,48)
  if(!old)assert.deepEqual(result.warnings,[])
  console.log(old?'1.2.3':'1.2.5',result.videoFrames,result.safeToRecycle,result.warnings)
  if(old)assert.match(result.warnings.join(' '),/HDR/)
  assert.equal(result.safeToRecycle,!old)
 }
}
const baseline = packed && require(process.env.NC_QA_BASELINE || path.resolve(__dirname,'../../neon-package/built.json'))
const candidate = packed && require('../neon-package/built.json')
async function main(){
 const before = files.map(digest)
 assert.deepEqual(before.map(x=>x.toUpperCase()),['3B9611FDD364DEF150F0C10EFE70739078C8CC6A1E921030EEB3B6FA669C2B74','418C1ED0AD72DD53384DB3F9DAB5FF99F45EB41B1E4B18069E2B6CBCB7985F9F','CFDBD56D13865644DC7771A1F864A556162A4EAB6DA91912F27112A365B5DA88'])
 if(packed) {
   await check(path.join(baseline.stage,'app/electron'),true)
   await check(path.join(candidate.stage,'app/electron'),false)
 } else {
 await check(path.resolve(__dirname,'../../qa123-core/entrega/framepress-source/electron'),true)
 if(process.argv[2]!=='base')await check(path.resolve(__dirname,'../framepress-source/electron'),false)
 }
 assert.deepEqual(files.map(digest),before)
 if(packed)fs.writeFileSync(path.join(__dirname,'hdr-pack.json'),JSON.stringify({input:before[0],records,unchanged:true},null,2))
 console.log('unchanged',before)
}
main().catch(e=>{console.error(e);process.exitCode=1})
