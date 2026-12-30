'use strict'
const fs=require('node:fs'),path=require('node:path'),cp=require('node:child_process'),crypto=require('node:crypto'),assert=require('node:assert/strict')
const {join,hash,probe,ffmpeg,ffprobe,run,free}=require('./media.cjs')
const {dir}=require('./current.json')
const {data}=require('./inputs.json')
const ss=t=>new Date(t*1000).toISOString().slice(11,23).replace('.',',')
const dig=b=>crypto.createHash('sha256').update(b).digest('hex')
const getfile=(d,r)=>r?path.join(dir,'out',d.id+'.mkv'):join('sources',d.id+'.mkv')
function hdr(file){
 const frames=JSON.parse(run(ffprobe,['-threads','2','-show_frames','-select_streams','V:0','-show_entries','frame=pts,color_range,color_space,color_transfer,color_primaries,pix_fmt:frame_side_data','-of','json',file])).frames
 assert.equal(frames.length,480)
 for(const f of frames){
  assert.equal(f.color_primaries,'bt2020');assert.equal(f.color_space,'bt2020nc');assert.equal(f.color_transfer,'smpte2084')
  assert.equal(f.pix_fmt,'yuv420p10le')
  assert(f.side_data_list.some(s=>s.side_data_type==='Content light level metadata'&&s.max_content===1000&&s.max_average===400))
  assert(f.side_data_list.some(s=>s.side_data_type==='Mastering display metadata'&&s.max_luminance==='256000/256'))
 }
 return {frames:frames.length,reference:frames[0],digest:dig(JSON.stringify(frames))}
}
function subtitles(file,d,i){
 const srt=run(ffmpeg,['-nostdin','-xerror','-i',file,'-map','0:s:'+i,'-c:s','srt','-f','srt','pipe:1']).trim().replaceAll('\r','')
 const expected=fs.readFileSync(join('parts',d.id+(i?'eng':'spa')+'.srt'),'utf8').trim()
 assert.equal(srt,expected,'SRT content and timing in '+d.id+' #'+i)
 return {count:srt.split('\n\n').length,sha256:dig(srt)}
}
async function check(d,output) {
 assert(free()>18*2**30)
 const file=getfile(d,output),m=probe(file),v=m.streams[0]
 const {id,fps,sec,w,h}=d,name=id+(output?'-out':'-in'),level=v.pix_fmt.includes('10')?715:180
 console.log(name,v.codec_name,v.pix_fmt,free())
 assert.equal(v.width,w);assert.equal(v.height,h);assert.equal(v.time_base,'1/1000')
 if(output){assert.equal(v.codec_name,'av1');assert.equal(v.pix_fmt,'yuv420p10le')}
 assert.equal(m.streams.length,5)
 const duration=Number(m.format.duration);assert(Math.abs(duration-sec)<0.002)
 assert.equal(m.chapters.length,3);assert.equal(m.format.tags.title,'Laboratorio '+id)
 assert.equal(m.format.tags.ARTIST,'NeonCompress QA')
 const tracks=m.streams.slice(1).map(s=>[s.codec_name,s.tags.language,s.tags.title,s.disposition.default,s.disposition.forced])
 assert.deepEqual(tracks,[['flac','spa','Español',1,0],['flac','eng','English',0,0],['subrip','spa','Señales',1,0],['subrip','eng','Forced',0,1]])
 const caps=[subtitles(file,d,0),subtitles(file,d,1)]
 const marker='markers-'+name+'.txt'
 const args=['-nostdin','-v','info','-nostats','-xerror','-cpucount','2','-threads','2','-filter_threads','1','-i',file,'-map','0:v:0','-map','0:a','-c:v','rawvideo','-threads:v','1','-filter:v','crop=16:16:4:4,signalstats,metadata=print:key=lavfi.signalstats.YAVG:file='+marker,'-filter:a:0','silencedetect@a0=n=-30dB:d=0.1','-filter:a:1','silencedetect@a1=n=-30dB:d=0.1','-c:a','pcm_s16le','-fps_mode','passthrough','-f','streamhash','-hash','sha256','pipe:1']
 const tick=performance.now()
 const raw=cp.spawnSync(ffmpeg,args,{cwd:__dirname,encoding:'utf8',timeout:600000,maxBuffer:16*2**20,windowsHide:true})
 assert.equal(raw.status,0,String(raw.error??raw.stderr.slice(-500)))
 const pcm=[...raw.stdout.matchAll(/\d+,a,SHA256=([a-f0-9]+)/g)].map(t=>t[1])
 assert.equal(pcm.length,2)
 const pts=fs.readFileSync(join(marker),'utf8').replaceAll('\r','')
 let flashes=[],idx=0,was=false,maxDeviationMs=0
 const digest=crypto.createHash('sha256')
 for(const match of pts.matchAll(/frame:(\d+)\s+pts:(\d+)\s+pts_time:[^\n]+\nlavfi.signalstats.YAVG=([\d.]+)/g)){
  const [_,num,stamp,light]=match
  assert.equal(Number(num),idx)
  digest.update(stamp+',')
  maxDeviationMs=Math.max(maxDeviationMs,Math.abs(Number(stamp)-1000*idx/fps))
  if(!was&&Number(light)>level)flashes.push(+stamp)
  was=Number(light)>level
  idx++
 }
 assert.equal(idx,sec*fps)
 assert(maxDeviationMs<=1.001,'Unexpected PTS >1ms '+maxDeviationMs)
 const points=Array.from({length:Math.ceil(sec/12)},(_,i)=>(i*12+1)*1000)
 if(!d.hdr)assert.deepEqual(flashes,points)
 const pulses=[0,1].map(i=>{
  const times=[...raw.stderr.matchAll(new RegExp('silencedetect@a'+i+' [^\\n]+?silence_end: ([0-9.]+)','g'))].map(m=>Number(m[1])*1000).filter(n=>n<1000*sec-1)
  assert.equal(times.length,points.length)
  const offsets=times.map((time,j)=>Number((time-(d.hdr?points[j]:flashes[j])).toFixed(4)))
  return {count:times.length,minMs:Math.min(...offsets),maxMs:Math.max(...offsets),firstMs:offsets[0],lastMs:offsets.at(-1),offsets}
 })
 const digestFile=await hash(file)
 if(!output)assert.equal(digestFile,d.sha256)
 const record={id,output,bytes:fs.statSync(file).size,sha256:digestFile,duration,frames:idx,maxDeviationMs,ptsDigest:digest.digest('hex'),video:{w,h,fps,format:v.pix_fmt,codec:v.codec_name,range:v.color_range,space:v.color_space,primaries:v.color_primaries,trc:v.color_transfer,sar:v.sample_aspect_ratio},tracks,chapters:m.chapters.map(c=>[c.start_time,c.end_time,c.tags.title]),titles:[m.format.tags.title,m.format.tags.ARTIST],caps,pulses,flashes:d.hdr?null:flashes.length,pcm,hdr:d.hdr?hdr(file):undefined,validationSeconds:Math.round((performance.now()-tick)/10)/100}
 fs.writeFileSync(join(name+'.json'),JSON.stringify(record,null,2))
 console.log('decoded',name,idx,pulses.map(p=>[p.count,p.minMs,p.maxMs]),record.validationSeconds)
 return record
}
async function main(){
 for(const d of data){
  for(const output of [false,true]){
   const f=getfile(d,output)
   if(fs.existsSync(f)&&!fs.existsSync(join(d.id+(output?'-out':'-in')+'.json')))await check(d,output)
  }
  if(fs.existsSync(join(d.id+'-out.json'))){
   const a=require('./'+d.id+'-in.json'),b=require('./'+d.id+'-out.json')
   for(const k of ['duration','frames','ptsDigest','tracks','chapters','titles','caps','pulses','flashes','pcm','hdr'])assert.deepEqual(a[k],b[k],d.id+' '+k)
   for(const k of ['w','h','fps','range','space','primaries','trc','sar'])assert.deepEqual(a.video[k],b.video[k],d.id+' '+k)
   console.log('MATCH',d.id)
  }
 }
}
main().catch(e=>{console.error(e.stack.slice(0,800));process.exitCode=1})

