'use strict'
const fs=require('node:fs'),path=require('node:path'),cp=require('node:child_process'),crypto=require('node:crypto'),assert=require('node:assert/strict')
const built=require('../neon-package/built.json')
const {ffmpeg,ffprobe}=require('../neoncompress-audit-runtime.cjs').mediaPrograms(built.archive)
const root=__dirname, join=(...p)=>path.join(root,...p)
const write=(file,data)=>fs.writeFileSync(join(file),data,{flag:'wx'})
const hash=async file=>{const h=crypto.createHash('sha256');for await(const chunk of fs.createReadStream(file))h.update(chunk);return h.digest('hex')}
const free=()=>{const s=fs.statfsSync(root);return s.bavail*s.bsize}
for (const name of ['sources','blocks','players','parts'])fs.mkdirSync(join(name),{recursive:true})
const run=(bin,args)=>{assert(free()>18*2**30);let r=cp.spawnSync(bin,['-v','error','-cpucount','3',...args],{cwd:root,windowsHide:true,encoding:'utf8',timeout:240000,maxBuffer:12*2**20});assert.equal(r.status,0,String(r.error??r.stderr));return r.stdout}
const ff=(...args)=>run(ffmpeg,['-nostdin','-xerror','-n','-filter_threads','2',...args])
const probe=f=>JSON.parse(run(ffprobe,['-show_streams','-show_format','-show_chapters','-of','json',f]))
const ts=t=>new Date(t*1000).toISOString().slice(11,23).replace('.',',')
const data=[
 {id:'01-HDR10',sec:16,w:1280,h:720,fps:30,hdr:true},
 {id:'02-Episodio',sec:1440,w:1280,h:720,fps:24},
 {id:'03-Pelicula',sec:5400,w:848,h:480,fps:24},
 {id:'04-Final',sec:36,w:640,h:360,fps:24}
]
function create(item) {
 const {id,sec,w,h,fps,hdr}=item
 const block='blocks/'+id+'.mkv',file='sources/'+id+'.mkv'
 if(fs.existsSync(join(file)))return
 const chapters=[0,Math.floor(sec/3),Math.floor(sec*2/3),sec]
 const times=Array.from({length:Math.ceil(sec/12)},(_,i)=>1+i*12)
 for(const lang of ['spa','eng'])write('parts/'+id+lang+'.srt',times.map((t,i)=>[i+1,ts(t)+' --> '+ts(t+1),lang==='spa'?'Señal '+(i+1):'Signal '+(i+1),''].join('\n')).join('\n'))
 write('parts/'+id+'.txt',';FFMETADATA1\ntitle=Laboratorio '+id+'\nartist=NeonCompress QA\n'+chapters.slice(0,3).map((t,i)=>'[CHAPTER]\nTIMEBASE=1/1000\nSTART='+t*1000+'\nEND='+chapters[i+1]*1000+'\ntitle='+['Prólogo','Parte central','Créditos'][i]).join('\n'))
 let audio=['-f','lavfi','-i','aevalsrc=if(between(mod(t\\,12)\\,1\\,1.10)\\,0.5*sin(2*PI*440*t)\\,0):s=48000:d=12','-f','lavfi','-i','aevalsrc=if(between(mod(t\\,12)\\,1\\,1.10)\\,0.5*sin(2*PI*880*t)\\,0):s=48000:d=12']
 if(hdr){
  const light=path.resolve(root,'../qa124-hdr/fixtures/media/light.mkv')
  assert.equal(crypto.createHash('sha256').update(fs.readFileSync(light)).digest('hex'),'3b9611fdd364def150f0c10efe70739078c8cc6a1e921030eeb3b6fa669c2b74')
  ff('-stream_loop','9','-i',light,...audio.map(a=>a.replace('d=12','d=16')),'-map','0:v','-map','1:a','-map','2:a','-c:v','copy','-c:a','flac','-threads','2',block)
 } else {
  const pattern='color=c=0x20344c:s='+w+'x'+h+':r=24:d=12,drawgrid=width=80:height=80:thickness=1:color=0x435e66[base];testsrc2=s=224x128:r=24:d=12[patch];[base][patch]overlay=x=64+3*n/4:y=96+40*sin(t),drawbox=x=0:y=0:w=60:h=60:c=white:t=fill:enable=between(t\\,1\\,1.10)'
  ff('-f','lavfi','-i',pattern,...audio,'-map','0:v','-map','1:a','-map','2:a','-c:v','ffv1','-level','3','-threads:v','2','-color_range','tv','-colorspace','bt709','-color_trc','bt709','-color_primaries','bt709','-pix_fmt','yuv420p','-c:a','flac','-threads:a','1',block)
 }
 const count=hdr?1:sec/12
 const size=fs.statSync(join(block)).size*count
 assert(size<4*2**30&&free()>18*2**30+size)
 console.log('block',id,fs.statSync(join(block)).size,'estimated',size)
 ff('-stream_loop',String(count-1),'-i',block,'-i','parts/'+id+'spa.srt','-i','parts/'+id+'eng.srt','-i','parts/'+id+'.txt','-map','0:v:0','-map','0:a','-map','1:s','-map','2:s','-map_metadata','3','-map_chapters','3','-c','copy',
 '-metadata:s:a:0','language=spa','-metadata:s:a:0','title=Español','-metadata:s:a:1','language=eng','-metadata:s:a:1','title=English',
 '-disposition:a:0','default','-disposition:a:1','0','-metadata:s:s:0','language=spa','-metadata:s:s:0','title=Señales','-metadata:s:s:1','language=eng','-metadata:s:s:1','title=Forced',
 '-disposition:s:0','default','-disposition:s:1','forced',file)
}
async function generate(){
 const startFree=free()
 for(const d of data){
  create(d)
  const f=join('sources',d.id+'.mkv'),m=probe(f)
  assert(Math.abs(Number(m.format.duration)-d.sec)<0.06,JSON.stringify(m.format))
  assert.equal(m.streams.length,5);assert.equal(m.chapters.length,3)
  d.bytes=fs.statSync(f).size;d.sha256=await hash(f)
  console.log(d,free())
 }
 fs.writeFileSync(join('inputs.json'),JSON.stringify({data,startFree,endFree:free()},null,2))
}
if(require.main===module)generate().catch(e=>{console.error(e);process.exitCode=1})
module.exports={hash,join,ffmpeg,ffprobe,free,probe,ff,run,built,data}

