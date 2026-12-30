'use strict'
// node run.cjs src 1     or     node run.cjs pack 2
// NC_QA_BASELINE may point to a local 1.2.3 development built.json.
// Only Phase 3 test media (known SHA-256) or locally generated synthetic clips.
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict')
const cp = require('node:child_process'), crypto = require('node:crypto')
const { mediaPrograms } = require('../neoncompress-audit-runtime.cjs')
const mode = process.argv[2] || 'pack', rounds = Number(process.argv[3] || 2)
assert(['src', 'pack'].includes(mode) && [1, 2].includes(rounds))
const dir = fs.mkdtempSync(path.join(__dirname, mode + '-'))
const hash = data => crypto.createHash('sha256').update(data).digest('hex')
const sha = p => hash(fs.readFileSync(p))
const read = p => JSON.parse(fs.readFileSync(p, 'utf8'))
const old = read(process.env.NC_QA_BASELINE || path.resolve(__dirname, '../../neon-package/built.json'))
const candidate = mode === 'pack' ? read(path.resolve(__dirname, '../neon-package/built.json')) : undefined
const {createAv1Settings} = require('../framepress-source/shared/av1-settings.ts')
function build(role, pack) {
  const app = pack ? path.join(pack.stage, 'app') : path.resolve(__dirname, '../framepress-source')
  const version = read(path.join(app, 'package.json')).version
  const {ffmpeg, ffprobe} = mediaPrograms((pack || old).archive)
  process.env.FRAMEPRESS_FFMPEG = ffmpeg
  process.env.FRAMEPRESS_FFPROBE = ffprobe
  const library = path.join(path.dirname(ffmpeg), 'avcodec-62.dll')
  const module = path.join(app, 'electron/ffmpeg.cjs')
  const api = require(module)
  const { createEngine, loadWorkerApi } = require(path.join(app, 'electron/engine.cjs'))
  const counters = loadWorkerApi()
  assert.equal(typeof counters,'function','Windows x64 worker counters required')
  return {api, counters, engine:createEngine({api:counters}), identity:{role,version,packaged:Boolean(pack),avcodecDigest:sha(library),moduleSHA256:sha(module)}}
}
const original = build('base', old), updated = build('candidate', candidate)
assert.equal(original.identity.version,'1.2.3')
if(mode === 'pack')assert.equal(updated.identity.version,'1.2.6')
assert.equal(original.identity.avcodecDigest, updated.identity.avcodecDigest)
const signature = list => hash(list.join('|'))
function exec(bin, argv, cwd = dir) {
  const res = cp.spawnSync(bin,['-v','error','-cpucount','2',...argv],{cwd,encoding:'utf8',timeout:85000,maxBuffer:2**23,windowsHide:true})
  if(res.error)throw res.error
  if(res.status !== 0 || res.stderr.trim())throw Error(bin+' failed '+res.stderr.slice(-500))
  return res.stdout
}
const sourcePath = id => path.join(dir,id+'.mkv')
const known = {
  vfr:'3421ec076e30edd2b9392735e012c026c9ec137031df37dcc5d69080983f34e7',
  vfr709:'aae978b8fccd6a394ccf83b43359fffc19353d22df1b632096bbf5cbd6ee758c',
  cfr709:'ffa72eaebbb6b17c5894ac7d6b80227831c3a0459cca92ebfb0848537a4ee777',
}
function prepare() {
  const file = (id,args) => exec('ffmpeg',['-nostdin','-n','-threads','1','-filter_threads','1',...args,
    '-fps_mode','passthrough','-c:v','ffv1','-threads','1',sourcePath(id)])
  const generate = {
    vfr:()=>file('vfr',['-f','lavfi','-i','testsrc2=s=640x480:r=30:d=4','-vf',"select='if(lt(t,2),not(mod(n,3)),1)',setparams=range=limited:colorspace=bt709"]),
    vfr709:()=>file('vfr709',['-i',sourcePath('vfr'),'-vf','setparams=range=limited:color_primaries=bt709:color_trc=bt709:colorspace=bt709']),
    cfr709:()=>file('cfr709',['-i',sourcePath('vfr709'),'-vf','setpts=N/(30*TB)']),
  }
  for(const id of Object.keys(known)) {
    const from = path.resolve(__dirname,'../../phase3/media',id+'.mkv')
    if(fs.existsSync(from)) {
      assert.equal(sha(from),known[id])
      fs.copyFileSync(from,sourcePath(id),fs.constants.COPYFILE_EXCL)
    } else generate[id]()
  }
  file('cfr20',['-i',sourcePath('vfr709'),'-vf','settb=1/20,setpts=N,fps=20'])
}
function inspect(file) {
  const info = JSON.parse(exec('ffprobe',['-threads','1','-select_streams','V:0','-show_entries',
    'stream=codec_name,pix_fmt,width,height,sample_aspect_ratio,r_frame_rate,avg_frame_rate,color_range,color_space,color_transfer,color_primaries:frame=pts_time:format=duration','-of','json','-i',file]))
  const stream=info.streams[0]
  assert.equal(stream.width,640);assert.equal(stream.height,480)
  assert.equal(stream.pix_fmt,'yuv420p');assert.equal(stream.sample_aspect_ratio,'1:1')
  const pts=info.frames.map(f=>Math.round(Number(f.pts_time)*1000))
  assert.equal(pts.length,80)
  return {stream,pts,duration:Number(info.format.duration)}
}
const inputs={}
function inspectSources() {
  for(const id of ['vfr','vfr709','cfr709','cfr20']) {
    const file=sourcePath(id), v=inspect(file)
    const raw=exec('ffmpeg',['-nostdin','-xerror','-threads','1','-i',file,'-c:v','rawvideo','-threads','1','-fps_mode','passthrough','-f','hash','-hash','sha256','-']).trim()
    assert.equal(raw,'SHA256=40bff150b802dd3f33687d383a5f0cc0d6989bb2248bb067d52d60a7b85d3431')
    inputs[id]={...v,fileSHA256:sha(file),pixelsSHA256:raw.slice(7)}
  }
  assert.deepEqual(inputs.vfr.pts,inputs.vfr709.pts)
  for(const [id,v] of Object.entries(inputs))v.pts.forEach((p,i)=>{
    const t=id==='cfr20'?i/20:id==='cfr709'?i/30:i<20?i/10:2+(i-20)/30
    assert(Math.abs(p-1000*t)<1.001)
  })
}
const records=[]
const round = n=>Number(n.toFixed(5))
const logical=require('node:os').cpus().length
const intervalMs=20
// Query only the FFmpeg encoder child already registered by the engine.
// The process handle survives exit until the close event. Read final CPU
// there, leaving allocation, affinity, priority and the encoder untouched.
function monitor(counters,child) {
  let peak=0,cpuMs=0,samples=0,exitSample=false
  function sample() {
    const bytes=counters(3,child.pid,0)
    if(bytes>0){ peak=Math.max(peak,bytes);samples++ }
    const seconds=counters(4,child.pid,0)
    if(seconds>=0)cpuMs=Math.max(cpuMs,seconds*1000)
    return seconds>=0
  }
  sample()
  const timer=setInterval(sample,intervalMs)
  timer.unref()
  child.once('exit',()=>{clearInterval(timer);exitSample=sample()})
  child.once('close',()=>clearInterval(timer))
  return elapsed=>{
    assert(samples>1&&cpuMs>0&&elapsed>0,'Missing encoder process measurements')
    return {sampleCount:samples,exitSample,peakMiB:round(peak/1048576),cpuMs:round(cpuMs),cpuPercent:round(100*cpuMs/(elapsed*logical))}
  }
}
function resources(rows) {
  const sum=k=>rows.reduce((s,t)=>s+t[k],0)
  return {peakMiB:Math.max(...rows.map(t=>t.peakMiB)),cpuMs:round(sum('cpuMs')),cpuPercent:round(100*sum('cpuMs')/(logical*sum('encodeMs')))}
}
async function encode(job,id,crf,run) {
  const role=job.identity.role, label=[id,crf,run,role].join('-')
  const folder=path.join(dir,label)
  fs.mkdirSync(folder)
  const settings=createAv1Settings()
  Object.assign(settings.video,{preset:6,bitDepth:8,crf,tune:'vq',params:'lp=1'})
  settings.audio.tracks=[]
  const req={settings,selection:{destination:{template:'out'},video:{range:'all'},audio:{mode:'all'},subtitles:{mode:'all',default:true},metadata:true},runtime:{priority:'normal',cpuPercent:100,logLevel:'verbose',logFolder:folder}}
  const begin=performance.now(), video=await job.api.probeVideo(sourcePath(id),{deferThumbnail:true})
  const plan=await job.api.getTrackPlan(video,req)
  assert(!plan.blocked&&!plan.omitsTracks)
  const signal=AbortSignal.timeout(100000), control=job.engine.open(video,req,signal,()=>{})
  const track=control.track
  let start,end,measurement,count=0
  control.track=child=>{
    const encoder=child.spawnargs.includes('libsvtav1')
    if(encoder) {
      count++
      start=performance.now()
      child.once('exit',()=>{end=performance.now()})
    }
    track(child)
    if(encoder&&child.pid)measurement=monitor(job.counters,child)
  }
  try{
    const result=await job.api.compressVideo(video,folder,req,{signal,control,onSaving(){},onProgress(n,d){control.onProgress(n,d)}})
    const elapsed=performance.now()-begin
    assert.equal(result.path,path.join(folder,'out.mkv'))
    assert.equal(count,1)
    assert.equal(result.verification.videoFrames,80)
    assert(result.verification.verified && result.verification.safeToRecycle)
    const log=fs.readFileSync(path.join(folder,fs.readdirSync(folder).find(x=>x.startsWith('out')&&x.endsWith('.log'))),'utf8')
    assert.match(log,/Level of Parallelism: 1\b/);assert.match(log,/6 \/ VQ \/ random access/);assert(log.includes('CRF / '+crf+'.00'))
    assert.equal(sha(sourcePath(id)),inputs[id].fileSHA256)
    const row={label,id,crf,run,role,encodeMs:round(end-start),taskMs:round(elapsed),fps:round(80000/(end-start)),bytes:result.size,...measurement(end-start),
      svt:log.match(/SVT-AV1 Encoder Lib v([^\s]+)/)[1],svtRate:log.match(/fps denominator\s*:\s*640 \/ 480 \/ (.+)/)[1],verified:true}
    records.push(row)
    console.log(label,row.bytes,row.fps)
  } finally { control.close() }
}
function score(row) {
  const folder=path.join(dir,row.label), ref=sourcePath(row.id), out=path.join(folder,'out.mkv')
  const {stream,pts,duration}=inspect(out)
  assert.equal(stream.codec_name,'av1')
  const source=inputs[row.id]
  assert.deepEqual(pts,source.pts)
  for(const key of ['color_range','color_space','color_transfer','color_primaries'])assert.equal(stream[key],source.stream[key])
  const packets=JSON.parse(exec('ffprobe',['-threads','1','-select_streams','V:0','-show_entries','packet=size,data_hash','-show_data_hash','SHA256','-of','json','-i',out])).packets
  assert(packets.every(x=>x.data_hash))
  Object.assign(row,{stream,pts,duration,maxDeltaMs:0,packets:packets.length,videoBytes:packets.reduce((a,p)=>a+Number(p.size),0),videoSignature:signature(packets.map(p=>p.data_hash)),fileSHA256:sha(out)})
  // Compare by frame ordinal only after verifying all native timestamps.
  const prep=i=>'['+i+':v]format=yuv420p,settb=1/1000,setpts=N*40'
  const filter=prep(0)+',split=2[r][rv];'+prep(1)+'[d];[d][r]ssim=stats_file=s.txt:shortest=1:repeatlast=0[v];[v][rv]libvmaf=model=version=vmaf_v0.6.1:n_threads=1:n_subsample=1:log_fmt=json:log_path=v.json:shortest=1:repeatlast=0[q]'
  exec('ffmpeg',['-nostdin','-xerror','-filter_complex_threads','1','-threads','1','-i',ref,'-threads','1','-i',out,'-filter_complex',filter,
    '-map','[q]','-fps_mode','passthrough','-enc_time_base','filter','-threads','1','-f','null','-'],folder)
  const v=read(path.join(folder,'v.json'))
  const s=fs.readFileSync(path.join(folder,'s.txt'),'utf8').trim().split(/\r?\n/).map(x=>+x.match(/All:([\d.]+)/)[1])
  assert.equal(v.frames.length,80);assert.equal(s.length,80)
  row.vmaf=v.pooled_metrics.vmaf.mean;row.ssim=Number((s.reduce((a,b)=>a+b)/s.length).toFixed(6))
  assert(Number.isFinite(row.vmaf)&&Number.isFinite(row.ssim))
}
const references={
  vfr:{nc:585828,vc:490989,ncPayload:584693,vcPayload:489699,ncHash:'e1cfbd3e2e2a230ca744ae8d6208666132a07bb48eb9bf0766a49d867771eb3e'},
  vfr709:{nc:585837,vc:490989,ncPayload:584693,vcPayload:489699,ncHash:'53539c97097336340619b28cf8eec76b0fe12be3443500ec3c92d6a087a86038'},
  cfr709:{nc:585837,vc:490818,ncPayload:584693,vcPayload:489699,ncHash:'53539c97097336340619b28cf8eec76b0fe12be3443500ec3c92d6a087a86038'},
}
async function main(){
  prepare()
  inspectSources()
  const jobs=[['vfr',24], ...[18,24,32].flatMap(c=>['vfr709','cfr709','cfr20'].map(id=>[id,c]))]
  for(let run=1;run<=rounds;run++)for(let i=0;i<jobs.length;i++){
    const [id,crf]=jobs[i]
    for(const job of (run+i)%2?[original,updated]:[updated,original])await encode(job,id,crf,run)
  }
  for(const item of records)score(item)
  const groups=[]
  for(const [id,crf] of jobs) {
    const q=records.filter(r=>r.id===id&&r.crf===crf),g={id,crf}
    g.samePackets=q.every(t=>t.videoSignature===q[0].videoSignature)
    g.sameQuality=q.every(t=>t.ssim===q[0].ssim&&t.vmaf===q[0].vmaf)
    for(const role of ['base','candidate']){
      const subset=q.filter(t=>t.role===role),avg=k=>subset.reduce((a,t)=>a+t[k],0)/subset.length
      g[role]={encodeMs:round(avg('encodeMs')),taskMs:round(avg('taskMs')),fps:round(80000/avg('encodeMs')),bytes:avg('bytes'),videoBytes:avg('videoBytes'),vmaf:avg('vmaf'),ssim:avg('ssim'),...resources(subset)}
    }
    if(references[id]&&crf===24)g.phase3Exact=q.every(t=>t.videoSignature===references[id].ncHash&&t.bytes===references[id].nc)
    groups.push(g)
    console.log(id,crf,g.samePackets,g.sameQuality,g.candidate.videoBytes,g.candidate.vmaf,g.candidate.ssim,g.phase3Exact??'-')
  }
  const summary={mode,rounds,settings:{preset:6,lp:1,bits:8,tune:'VQ',format:'MKV',video:'AV1',model:'vmaf_v0.6.1',ssim:'All'},base:original.identity,candidate:updated.identity,inputs,references,groups,records}
  summary.resources={logical,intervalMs,scope:'FFmpeg encoder child only. Peak sampled working set. Kernel + user CPU time divided by measured encoding wall time and logical processor count. Excludes verification and UI.'}
  summary.totals={}
  for(const role of ['base','candidate']){
    const rows=records.filter(t=>t.role===role), sum=k=>rows.reduce((s,t)=>s+t[k],0)
    summary.totals[role]={runs:rows.length,frames:rows.length*80,encodeMs:round(sum('encodeMs')),taskMs:round(sum('taskMs')),fps:round(rows.length*80000/sum('encodeMs')),bytes:sum('bytes'),videoBytes:sum('videoBytes'),...resources(rows)}
  }
  summary.phase3={report:'NeonCompress-1.2.3-vs-VidCoder-12.23-Datos.json',historical:true,vidcoder:'12.23, HandBrake 1.11.2, SVT-AV1 4.1.0',nc:'1.2.3, FFmpeg 8.1.2, SVT-AV1 4.1.0-259-gec17f8382',control:'vfr709 vs cfr709 at CRF 24, 80 frames, 640x480, preset 6, lp=1, VQ, 8 bit. Matching packet sequences within each encoder. No attribution to a specific library change.'}
  const archive=path.resolve(__dirname,'../../../outputs',summary.phase3.report)
  if(fs.existsSync(archive)){
    const phase3=read(archive)
    for(const id of Object.keys(references))for(const app of ['nc','vc']){
      const historicalRuns=phase3.all.filter(t=>t.src===id&&t.mode===app&&t.crf===24)
      const historical=historicalRuns[0]
      assert(historical?.videoSignature&&historicalRuns.every(t=>t.videoSignature===historical.videoSignature))
      if(app==='nc')assert.equal(historical.videoSignature,references[id].ncHash)
      assert.equal(historical.bytes,references[id][app])
      assert.equal(historical.videoBytes,references[id][app+'Payload'])
      references[id][app+'Hash']=historical.videoSignature
      references[id][app+'Vmaf']=historical.vmaf
      references[id][app+'Ssim']=historical.ssim
    }
    for(const app of ['nc','vc'])for(const key of ['Hash','Payload','Vmaf','Ssim'])
      assert.equal(references.vfr709[app+key],references.cfr709[app+key])
    summary.phase3.av1OverheadPercent=round(100*(references.vfr709.ncPayload/references.vfr709.vcPayload-1))
    summary.phase3.confirmedAgainstSHA256=sha(archive)
  }
  const out=path.join(__dirname,'cadence-'+mode+'.json')
  fs.writeFileSync(out,JSON.stringify(summary,null,2))
  console.log(path.basename(out),'complete',records.length)
  assert(groups.every(x=>x.samePackets&&x.sameQuality&&x.phase3Exact!==false))
  for(const crf of [18,24,32]){
    const samePixels=records.filter(x=>x.id!=='vfr'&&x.crf===crf)
    assert.equal(samePixels.length,rounds*6)
    assert.equal(new Set(samePixels.map(x=>x.videoSignature)).size,1)
    assert.equal(new Set(samePixels.map(x=>x.vmaf)).size,1)
    assert.equal(new Set(samePixels.map(x=>x.ssim)).size,1)
  }
}
main().catch(e=>{console.error(e);process.exitCode=1})

