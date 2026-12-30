'use strict'
const fs=require('node:fs'),path=require('node:path'),cp=require('node:child_process'),assert=require('node:assert/strict'),os=require('node:os')
const {setTimeout:delay}=require('node:timers/promises')
const {prepareAuditTarget,loadAuditApp}=require('../neoncompress-audit-runtime.cjs')
const {join,free,hash,built}=require('./media.cjs')
const root=process.env.NC_DAILY_HOME
const items=require('./inputs.json').data
const files=items.map(d=>join('sources',d.id+'.mkv'))
const expiry=Number(process.env.NC_DAILY_LIMIT)||Date.now()+95*60e3
const write=(f,v)=>fs.writeFileSync(f,JSON.stringify(v,null,2))
async function main(){
 assert(free()>18*2**30)
 const target=await prepareAuditTarget(built.archive)
 const dir=fs.mkdtempSync(join('run-'))
 for(const d of ['profile','temp','out'])fs.mkdirSync(path.join(dir,d))
 const temp=path.join(dir,'temp')
 const env={...target.environment,TMP:temp,TEMP:temp,TMPDIR:temp,NC_DAILY_HOME:dir,NC_DAILY_LIMIT:String(expiry)}
 write(join('current.json'),{dir})
 const child=cp.spawnSync(target.executable,[__filename],{cwd:target.cwd,env,windowsHide:true,stdio:'inherit',timeout:Math.max(30000,expiry-Date.now()+90000)})
 console.log('Electron exit',child.status)
 for(const [i,d] of items.entries())assert.equal(await hash(files[i]),d.sha256)
 console.log('All source SHA-256 confirmed')
 assert.equal(child.status,0,String(child.error??'Test failed'))
 const report=JSON.parse(fs.readFileSync(path.join(dir,'report.json')))
 assert.equal(report.jobs.length,items.length)
 assert(report.jobs.every(j=>j.result?.verification?.verified))
 assert.deepEqual(fs.readdirSync(path.join(dir,'out')).sort(),items.map(x=>x.id+'.mkv'))
 report.unchanged=true
 write(join('daily.json'),report)
}
function test(){
 const {app,dialog,ipcMain}=require('electron')
 assert.equal(path.dirname(root),__dirname)
 const source=process.env.NEONCOMPRESS_AUDIT_APP
 const version=require(path.join(source,'package.json')).version
 assert.equal(version,'1.2.5')
 const out=path.join(root,'out'),temp=path.join(root,'temp')
 for(const [k,v] of Object.entries({videos:out,userData:path.join(root,'profile'),sessionData:path.join(root,'profile'),temp}))app.setPath(k,v)
 app.commandLine.appendSwitch('disable-gpu')
 dialog.showOpenDialog=async(w,o)=>{assert.equal(o.title,'Seleccionar videos');return {canceled:false,filePaths:files}}
 dialog.showMessageBox=async(w,o)=>{throw new Error('dialog '+JSON.stringify(o))}
 dialog.showErrorBox=(title,p)=>{throw new Error(title+' '+p)}
 const start=performance.now(),now=()=>Math.round(performance.now()-start)
 const report={version,logical:os.cpus().length,startFree:free(),jobs:[],samples:[],procs:[],bad:[],hangs:[],release:path.basename(root)}
 const jobs=report.jobs,active=new Map(),table=new Map()
 let ui,current,lastPhase,api,watch,guard=false,monitorBusy=false,flag=false,monitorError='',runTimer
 const uiRun=s=>ui.webContents.executeJavaScript(s,true)
 const click=s=>uiRun('document.querySelector('+JSON.stringify(s)+').click()')
 const call=cp.spawn
 cp.spawn=function(exe,args,opts){
  const child=call.apply(this,arguments)
  if(!child.pid||!current||!String(exe).includes('motor'))return child
  const p={n:current.n,encoder:args.includes('libsvtav1'),start:now(),peak:0,cpu:0}
  if(p.encoder){p.codec=args[args.indexOf('libsvtav1')];p.crf=args[args.indexOf('-crf')+1];p.preset=args[args.indexOf('-preset')+1]}
  report.procs.push(p);active.set(child.pid,p)
  child.once('exit',code=>{update(child.pid,p);p.end=now();p.code=code;active.delete(child.pid)})
  return child
 }
 function update(pid,p){
  if(!api)return 0
  const mem=Math.max(0,api(3,pid,0));p.peak=Math.max(mem,p.peak)
  p.cpu=Math.max(p.cpu,api(4,pid,0))
  return mem
 }
 function size(dir,all=false){
  let bytes=0
  try{for(const entry of fs.readdirSync(dir,{withFileTypes:true})){
   const f=path.join(dir,entry.name)
   if(entry.isSymbolicLink())continue
   if(entry.isDirectory())bytes+=size(f,true)
   else if(all)bytes+=fs.statSync(f).size
  }}catch(e){if(e.code!=='ENOENT')throw e}
  return bytes
 }
 const handle=ipcMain.handle.bind(ipcMain)
 ipcMain.handle=(topic,impl)=>handle(topic,async(evt,...args)=>{
  const r=args[0]
  if(topic==='framepress:compress'){
   const at=jobs.length
   assert.equal(current,undefined)
   const d=items[at]
   assert.equal(r.folder,out);assert.equal(r.selection.automation.sourceAction,'keep')
   assert.equal(r.settings.audio.tracks[0].source,'all')
   assert.equal(r.settings.audio.tracks[0].codec,'copy')
   assert.equal(r.settings.video.bitDepth,10)
   assert.equal(r.settings.video.preset,11)
   assert.equal(r.settings.video.params,'lp=2')
   const job=current={n:at+1,id:d.id,start:now(),stages:{},reports:0,events:[],warnings:[]}
   jobs.push(job)
   console.log('JOB',job.id,job.start)
   lastPhase='preparing'
   try {
    const result=await impl(evt,...args)
    job.end=now()
    const {size,verification,warnings,passSeconds,stageSeconds,audioIndices,subtitleIndices}=result
    job.result={size,verification,warnings,passSeconds,stageSeconds,audioIndices,subtitleIndices}
    console.log('RESULT',d.id,job.end,size,JSON.stringify(verification),warnings)
    assert.equal(result.path,path.join(out,d.id+'.mkv'))
    return result
   }catch(e){job.error=e.message;console.error('JOB ERROR',job.id,e.message);throw e}
   finally{current=undefined;write(path.join(root,'interim.json'),report)}
  }
  const value=await impl(evt,...args)
  if(topic==='framepress:select-files')for(const v of value.videos) table.set(v.id,v.name)
  if(topic==='framepress:plan-destinations'){
   report.planned=now()
   assert.deepEqual(value.rows.map(x=>path.basename(x.path)),items.map(d=>d.id+'.mkv'))
  }
  return value
 })
 async function sample(){
  if(guard||!ui||ui.isDestroyed())return
  const remaining=free()
  let disk=size(out)+size(temp,true),cpu=0,ram=0
  for(const [pid,p] of active){ram+=update(pid,p);cpu+=p.cpu}
  const mem=app.getAppMetrics().reduce((s,v)=>s+v.memory.workingSetSize*1024,0)
  const stamp=now(),x={ms:stamp,n:current?.n??0,phase:lastPhase,ram,cpu,mem,remaining,disk}
  report.samples.push(x)
  if(report.samples.length%15===0){
   console.log('SAMPLE',stamp,x.n,x.phase,current?.pct,Math.round(ram/1048576),Math.round(disk/1048576))
   write(path.join(root,'interim.json'),report)
  }
  if(Date.now()>expiry||remaining<18*2**30||disk>8*2**30||ram>6*2**30){
   guard=true;monitorError='Safety limit reached';console.error(monitorError)
   await click('.compress-button'); return
  }
  if(monitorBusy)return
  monitorBusy=true
  try{
   const t=performance.now()
   const state=await uiRun("(()=>{const q=document.querySelector('.nc-progress-panel');return {a:q?.querySelector('.nc-eta strong')?.innerText,b:q?.querySelector('div[role=progressbar]')?.getAttribute('aria-valuenow'),c:q?.querySelector('.nc-eta')?.innerText?.split('00:')[0]?.slice(0,40),h:performance.memory?.usedJSHeapSize}})()")
   x.latency=+(performance.now()-t).toFixed(2);Object.assign(x,state)
  }finally{monitorBusy=false}
 }
 async function wait(fn,why,ms=20000){
  const end=Date.now()+ms
  do{if(await fn())return;await delay(125)}while(Date.now()<end&&!monitorError)
  throw new Error(why+' '+monitorError+'\n'+(await uiRun('document.body.innerText')).slice(-2100))
 }
 const dom=(expr,why,ms)=>wait(()=>uiRun('Boolean('+expr+')'),why,ms)
 async function verify(){
  api=require(path.join(source,'electron/engine.cjs')).loadWorkerApi()
  assert(api)
  const send=ui.webContents.send.bind(ui.webContents)
  ui.webContents.send=(channel,...args)=>{
   if(channel==='framepress:progress'&&current){
    const r=args[0],job=current
    job.reports++
    if(r.phase==='verifying'&&r.stageTotalFrames&&r.stageFrames>=r.stageTotalFrames&&!job.tail){
     job.tail={at:now(),completed:r.stageFrames,expected:r.stageTotalFrames,readings:[]}
     for(const ms of [125,525,1100,2000])setTimeout(async()=>{
      if(current!==job||lastPhase!=='verifying'||!ui||ui.isDestroyed())return
      try{
       const value=await uiRun("(()=>{const q=document.querySelector('.nc-progress-panel');return {eta:q?.querySelector('.nc-eta strong')?.innerText??null,label:q?.innerText?.slice(0,200)}})()")
       if(current===job&&lastPhase==='verifying')job.tail.readings.push({at:now(),...value})
      }catch(e){job.tail.error=e.message}
     },ms)
    }
    if(!job.stages[r.phase])job.stages[r.phase]=now()
    if(r.percent<job.pct-.01)report.bad.push([job.n,'back',job.pct,r.percent])
    if(r.percent>=100&&r.phase!=='done')report.bad.push([job.n,'premature',r.phase])
    if(lastPhase!==r.phase||r.phase==='done'||!job.events.length||now()-job.events.at(-1).ms>=2000)
      job.events.push({ms:now(),phase:r.phase,percent:r.percent,frame:r.frame,fps:r.encodingFps,eta:r.etaSeconds})
    lastPhase=r.phase;job.pct=r.percent
   }
   return send(channel,...args)
  }
  await dom('document.querySelector(".nc-origin-choice")','load')
  const config={'framepress-preferences-v1':{general:{language:'es',soundOnComplete:false},process:{concurrency:1,smartResources:true,priority:'low',cpuPercent:38,pauseDiskGB:18,learnTimings:true,compareQuality:false},advanced:{rememberSources:true,resumeQueue:false,retries:0}},
   'framepress-selection-v1':{profile:{destination:{sourceFolder:false,template:'{source}',batch:'rename',uniformCase:false},audio:{mode:'all'},subtitles:{mode:'all'},metadata:true,automation:{sourceAction:'keep',after:'none'}}},
   'framepress-av1-settings':{video:{preset:11,crf:30,bitDepth:10,params:'lp=2'},container:{format:'mkv',chapters:true},audio:{tracks:[{source:'all',codec:'copy',copyType:'auto'}]}}}
  report.config=config
  await uiRun('for(const [k,v] of Object.entries('+JSON.stringify(config)+')) localStorage.setItem(k,JSON.stringify(v))')
  const loaded=new Promise(res=>ui.webContents.once('did-finish-load',res));ui.webContents.reload();await loaded
  await dom('document.querySelector(".nc-origin-choice:first-child:not(:disabled)") && document.documentElement.lang==="es"','restore')
  await uiRun("(()=>{const a=window.qa={cnt:0,peak:0,over250:0,long:0};let last=performance.now();setInterval(()=>{let t=performance.now(),d=t-last;last=t;a.cnt++;a.peak=Math.max(a.peak,d);if(d>250)a.over250++},100);new PerformanceObserver(l=>{a.long+=l.getEntries().length}).observe({type:'longtask'})})()")
  await click('.nc-origin-choice:first-child')
  await dom('document.querySelectorAll(".queue-row").length===4','scan',50000)
  await click('.nc-step:nth-child(2)');await click('.nc-step:nth-child(3)')
  await dom('document.querySelectorAll(".nc-review-counts").length===4 && !document.querySelector(".compress-button").disabled','review',30000)
  report.click=now()
  watch=setInterval(()=>sample().catch(e=>{monitorError=e.message}),1000)
  await click('.compress-button')
  await wait(()=>jobs.length>0,'start',18000)
  await wait(()=>jobs.length===4&&!current,'queue',expiry-Date.now()+25000)
  await dom('document.querySelectorAll(".video-result.done").length===4 && !document.querySelector(".nc-encoding")','results',8000)
  clearInterval(watch);await delay(600)
  report.wallMs=now()-report.click
  report.ui=await uiRun('window.qa')
  report.exitTemp=size(out)+size(temp,true);report.exitChildren=active.size;report.endFree=free()
  report.outFiles=fs.readdirSync(out)
  write(path.join(root,'report.json'),report)
  console.log('END',report.wallMs,report.ui,report.exitTemp,report.exitChildren)
  assert.equal(report.exitChildren,0);assert.deepEqual(report.bad,[]);assert.deepEqual(report.hangs,[])
 }
 app.once('browser-window-created',(event,w)=>{
  ui=w;ui.setOpacity(0);w.show=()=>{};w.showInactive=()=>{};w.webContents.setBackgroundThrottling(false)
  w.on('unresponsive',()=>report.hangs.push(now()))
  w.webContents.once('did-finish-load',()=>verify().then(()=>{flag=true;clearTimeout(runTimer);app.quit()},e=>{
   clearInterval(watch);write(path.join(root,'error.json'),report);console.error(String(e.stack).slice(-2600));app.exit(1)
  }))
 })
 runTimer=setTimeout(()=>{if(!flag)app.exit(2)},Math.max(10000,expiry-Date.now()+45000))
 loadAuditApp(app,source)
}
if(process.versions.electron&&root)test()
else main().catch(e=>{console.error(e);process.exitCode=1})

