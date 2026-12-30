'use strict'
// End-to-end recovery. Simulate only the two failed startup probes; use
// the real encoder, packaged renderer, IPC, preferences and verification.
const assert = require('node:assert/strict')
const cp = require('node:child_process')
const fs = require('node:fs/promises')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { promisify } = require('node:util')
const { setTimeout: delay } = require('node:timers/promises')
const { prepareAuditTarget, mediaPrograms, loadAuditApp, sourceCheckout } = require('../neoncompress-audit-runtime.cjs')
const mode = process.env.NC126_MODE || process.argv[2]
const root = process.env.NC126_TEST
const hash = async file => createHash('sha256').update(await fs.readFile(file)).digest('hex')
const file = 'Prueba de inicio áé 01.mp4'

async function start() {
  assert(['src','pack'].includes(mode))
  const target = await prepareAuditTarget(mode==='pack' ? require('../neon-package/built.json').archive : sourceCheckout)
  const {ffmpeg,ffprobe} = mediaPrograms(target.appPath)
  const dir = await fs.mkdtemp(path.join(__dirname,'av1-'))
  for (const folder of ['profile','output','temp']) await fs.mkdir(path.join(dir,folder))
  const temp=path.join(dir,'temp')
  const env = {...target.environment,PATH:process.env.PATH,TEMP:temp,TMP:temp,NC126_TEST:dir,NC126_MODE:mode}
  const run = (binary,args) => promisify(cp.execFile)(binary,args,{env,windowsHide:true,timeout:25000,cwd:dir})
  const input = path.join(dir,file)
  await run(ffmpeg,['-nostdin','-v','error','-f','lavfi','-i','testsrc2=s=320x180:r=24:d=2',
    '-f','lavfi','-i','sine=frequency=440:sample_rate=48000:duration=2','-c:v','mpeg4','-threads:v','1',
    '-c:a','aac','-ac','2','-ar','48000',input])
  const original=await hash(input)
  const child=cp.spawnSync(target.executable,[__filename],{cwd:target.cwd,env,timeout:85000,windowsHide:true,stdio:'inherit'})
  assert.equal(child.status,0,String(child.error??'Electron failed'))
  const report=JSON.parse(await fs.readFile(path.join(dir,'report.json'),'utf8'))
  assert.equal(original,await hash(input))
  const files=await fs.readdir(path.join(dir,'output'))
  assert.equal(files.length,1)
  assert.match(files[0],/\.mkv$/i)
  const out=path.join(dir,'output',files[0])
  const {stdout}=await run(ffprobe,['-v','error','-count_frames','-show_streams','-of','json',out])
  const streams=JSON.parse(stdout).streams
  assert.deepEqual(streams.map(s=>s.codec_name),['av1','aac'])
  assert.equal(Number(streams[0].nb_read_frames),48)
  assert.equal(streams[1].channels,2)
  assert.equal(Number(streams[1].sample_rate),48000)
  await run(ffmpeg,['-v','error','-xerror','-nostdin','-i',out,'-map','0:v','-map','0:a','-f','null','-'])
  Object.assign(report,{originalUnchanged:true,decode:'48 AV1 frames + stereo AAC 48000 Hz',outputSHA256:await hash(out)})
  await fs.writeFile(path.join(__dirname,'recovery-'+mode+'.json'),JSON.stringify(report,null,2))
  console.log(report)
}

function electronTest() {
  const {app,dialog,ipcMain} = require('electron')
  const source=process.env.NEONCOMPRESS_AUDIT_APP
  assert.equal(path.dirname(root),__dirname)
  const version=require(path.join(source,'package.json')).version
  assert.equal(version,'1.2.6')
  for(const key of ['userData','sessionData','videos','temp']) {
    app.setPath(key,path.join(root,key==='videos'?'output':key==='temp'?'temp':'profile'))
  }
  app.commandLine.appendSwitch('disable-gpu')
  dialog.showOpenDialog=async()=>({canceled:false,filePaths:[path.join(root,file)]})
  dialog.showMessageBox=async(_w,o)=>{throw new Error(JSON.stringify(o))}
  dialog.showErrorBox=(title,p)=>{throw new Error(title+' '+p)}
  const report={version,mode,capabilities:0,probes:0,jobs:0}
  const original=cp.execFile
  const real=promisify(original)
  cp.execFile=(...args)=>original(...args)
  cp.execFile[promisify.custom]=async (binary,args,opts)=>{
    if (args.includes('color=s=64x64:r=4') && args.includes('libsvtav1')) {
      report.probes++
      if (report.probes<=2) throw Object.assign(new Error('private command'),{code:-12,stderr:'allocate memory failed'})
      if (report.probes===3) await delay(350)
    }
    return real(binary,args,opts)
  }
  const register=ipcMain.handle.bind(ipcMain)
  ipcMain.handle=(topic,cb)=>register(topic,async (e,...args)=>{
    if(topic==='framepress:encoder-capabilities') report.capabilities++
    if(topic==='framepress:compress') {
      report.jobs++
      assert.equal(args[0].selection.automation.sourceAction,'keep')
      assert.equal(args[0].automatic,false)
      assert.equal(args[0].folder,path.join(root,'output'))
    }
    return cb(e,...args)
  })
  let win
  const js=expr=>win.webContents.executeJavaScript(expr,true)
  const click=selector=>js('document.querySelector('+JSON.stringify(selector)+').click()')
  async function wait(expr) {
    const until=Date.now()+25000
    while(!await js('Boolean('+expr+')')) {
      if(Date.now()>until) throw new Error(expr+' '+JSON.stringify(report)+' '+await js('document.body.innerText.slice(-1200)'))
      await delay(70)
    }
  }
  async function language(value) {
    await click('.nc-tool[aria-label="Preferencias"],.nc-tool[aria-label="Preferences"]')
    await wait('document.querySelector("dialog.workflow-dialog[open] #workflow-tab-general")')
    await click('#workflow-tab-general')
    await wait('document.querySelector(".workflow-dialog select option[value=system]")')
    await js("(()=>{const s=document.querySelector('.workflow-dialog select option[value=es]').parentElement; s.value='"+value+"'; s.dispatchEvent(new Event('change',{bubbles:true}))})()")
    await click('.wf-apply')
    await wait("!document.querySelector('.workflow-dialog[open]')&&document.documentElement.lang==='"+value+"'")
  }
  async function exercise() {
    await wait('document.querySelector(".statusbar .nc-check-av1:not(:disabled)")')
    await language('es')
    await click('.nc-origin-choice:first-child')
    await wait('document.querySelectorAll(".queue-row").length===1')
    await click('.nc-step:nth-child(2)')
    await click('.nc-step:nth-child(3)')
    await wait('document.querySelector(".nc-review-counts") && document.querySelector(".nc-export .nc-check-av1")?.offsetWidth>0')
    const alert='document.querySelector(".nc-encoder-check").innerText'
    report.es=await js(alert)
    assert.match(report.es,/Faltan recursos/)
    assert.match(report.es,/Volver a comprobar/)
    assert.doesNotMatch(report.es,/private|allocate memory/)
    assert.equal(await js('document.querySelector(".compress-button").disabled'),true)
    await click('.compress-button')
    await language('en')
    report.en=await js(alert)
    assert.match(report.en,/not enough resources/)
    assert.match(report.en,/Check again/)
    await language('es')
    assert.equal(report.probes,2)
    assert.equal(report.jobs,0)
    const memory='localStorage.getItem("framepress-queue-sources-v1")'
    const before=await js(memory)
    await js('(()=>{const b=document.querySelector(".nc-export .nc-check-av1"); b.click(); b.click()})()')
    await wait('document.querySelector(".nc-export .nc-check-av1:disabled") && document.querySelector(".compress-button:disabled")')
    await wait('!document.querySelector(".nc-encoder-check") && document.querySelector(".compress-button:not(:disabled)")')
    assert.equal(report.capabilities,2)
    assert.equal(report.probes,9)
    assert.equal(report.jobs,0)
    assert.equal(await js(memory),before)
    assert.equal(await js('document.querySelectorAll(".queue-row").length'),1)
    assert.deepEqual(await fs.readdir(path.join(root,'output')),[])
    await click('.compress-button')
    await wait('document.querySelector(".video-result.done")')
    assert.equal(report.jobs,1)
    assert.equal(report.probes,9)
    await fs.writeFile(path.join(root,'report.json'),JSON.stringify(report))
  }
  setTimeout(()=>app.exit(2),76000).unref()
  app.once('browser-window-created',(_e,w)=>{
    win=w
    win.setOpacity(0)
    win.show=win.showInactive=()=>{}
    win.webContents.setBackgroundThrottling(false)
    win.webContents.once('did-finish-load',()=>exercise().then(()=>app.quit(),e=>{ console.error(report,e.stack);app.exit(1) }))
  })
  loadAuditApp(app,source)
}
if (process.versions.electron && root) electronTest()
else start().catch(error=>{console.error(error);process.exitCode=1})

