'use strict'
// node queue-ui.cjs src | node queue-ui.cjs pack
// The harness gates two IPC calls before dispatch, rejects the second once,
// then lets NeonCompress perform the first job and the manual retry for real.
const assert = require('node:assert/strict')
const { execFile, spawnSync } = require('node:child_process')
const { promisify } = require('node:util')
const { createHash } = require('node:crypto')
const fs = require('node:fs/promises')
const path = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const { mediaPrograms, prepareAuditTarget, loadAuditApp, sourceCheckout } = require('../neoncompress-audit-runtime.cjs')
const mode = process.env.NC124_QUEUE_MODE || process.argv[2]
const root = process.env.NC124_QUEUE_ROOT
const input = ['01-uno.mp4', '02-dos.mp4', '03-tres.mp4']
const digest = async file => createHash('sha256').update(await fs.readFile(file)).digest('hex')
const command = promisify(execFile)

async function main() {
  assert(['pack', 'src'].includes(mode))
  const source = mode === 'pack' ? (process.env.NEONCOMPRESS_AUDIT_APP || require('../neon-package/built.json').archive) : sourceCheckout
  if (mode === 'pack') assert.equal(path.basename(source), 'app.asar')
  const target = await prepareAuditTarget(source)
  const { ffmpeg, ffprobe } = mediaPrograms(target.appPath)
  const dir = await fs.mkdtemp(path.join(__dirname, 'queue-'))
  for (const name of ['profile', 'output', 'temp']) await fs.mkdir(path.join(dir, name))
  const temp = path.join(dir,'temp')
  const env = { ...target.environment, NC124_QUEUE_MODE:mode, NC124_QUEUE_ROOT:dir, TEMP:temp, TMP:temp, TMPDIR:temp, PATH:process.env.PATH }
  const opts = { windowsHide:true, cwd:dir, timeout:15000, env }
  const hashInputs = () => Promise.all(input.map(file => digest(path.join(dir,file))))
  for (const [i,file] of input.entries()) {
    await command(ffmpeg,['-v','error','-nostdin','-f','lavfi','-i','testsrc2=s='+(192+i*32)+'x128:r=12:d=1',
      '-c:v','mpeg4','-threads:v','1',path.join(dir,file)],opts)
  }
  const before = await hashInputs()
  const child = spawnSync(target.executable, [__filename], {
    cwd:target.cwd, windowsHide:true, encoding:'utf8', env, timeout:60000,
  })
  if (child.status !== 0) console.error(child.stdout,child.stderr)
  assert.equal(child.status,0,String(child.error ?? 'Electron test failed'))
  const report = JSON.parse(await fs.readFile(path.join(dir,'queue-result.json'),'utf8'))
  assert.deepEqual(await hashInputs(),before)
  assert.deepEqual((await fs.readdir(path.join(dir,'output'))).sort(),['01-uno.mkv','02-dos.mkv'])
  const outputs = []
  for (const [i,name] of ['01-uno.mkv','02-dos.mkv'].entries()) {
    const file = path.join(dir,'output',name)
    const probe = await command(ffprobe, ['-v','error','-show_streams','-count_frames','-of','json',file],opts)
    const streams = JSON.parse(probe.stdout).streams
    assert.equal(streams.length,1)
    assert.equal(streams[0].codec_name,'av1')
    assert.equal(streams[0].width,192+i*32)
    assert.equal(Number(streams[0].nb_read_frames),12)
    await command(ffmpeg,['-v','error','-nostdin','-xerror','-i',file,'-map','0:v:0','-f','null','-'],opts)
    outputs.push({name,codec:'av1',frames:12,decoded:true,sha256:await digest(file)})
  }
  const result = { ...report, sourceHashesUnchanged:before, outputs }
  await fs.writeFile(path.join(__dirname,'queue-ui-'+mode+'.json'),JSON.stringify(result,null,2))
  console.log(JSON.stringify(result,null,2))
}

function runElectron() {
  const { app, dialog, ipcMain } = require('electron')
  const source = process.env.NEONCOMPRESS_AUDIT_APP
  const { version } = require(path.join(source,'package.json'))
  assert.equal(version,'1.2.6')
  assert.equal(path.dirname(root),__dirname)
  const output = path.join(root,'output')
  app.setPath('userData',path.join(root,'profile'))
  app.setPath('sessionData',path.join(root,'profile'))
  app.setPath('videos',output)
  app.setPath('temp',path.join(root,'temp'))
  app.commandLine.appendSwitch('disable-gpu')
  dialog.showOpenDialog = async (_window,options) => {
    assert.equal(options.title,'Seleccionar videos')
    return { canceled:false,filePaths:input.map(name=>path.join(root,name)) }
  }
  dialog.showMessageBox = async (_window, options) => { throw new Error('Unexpected question '+JSON.stringify(options)) }
  dialog.showErrorBox = (title, problem) => { throw new Error(title+' '+problem) }
  const files = new Map(), plans = [], requests = [], events = [], errors = []
  let window, unlock, planId
  const gate = new Promise(resolve=>{ unlock=resolve })
  const handle = ipcMain.handle.bind(ipcMain)
  ipcMain.handle = (topic, implementation) => handle(topic, async (event, ...args) => {
    const r = args[0]
    if (topic === 'framepress:compress') {
      const row = { seq:r.sequence,source:files.get(r.videoId)?.name,crf:r.settings.video.crf,
        preset:r.settings.video.preset,expectedVersion:Boolean(r.expectedSourceVersion),retry:plans.length===2 }
      requests.push(row)
      events.push('compress-'+row.seq)
      try {
        assert(planId && r.destinationPlanId===planId)
        assert.equal(row.source,input[row.seq-1])
        assert.equal(r.folder,output)
        assert.equal(r.selection.automation.sourceAction,'keep')
        assert.equal(r.automatic,false)
        assert.notEqual(row.seq,3)
        if (row.retry) {
          assert.equal(row.seq,2)
          assert.ok(r.expectedSourceVersion)
          assert.equal(r.expectedSourceVersion,files.get(r.videoId).sourceVersion)
          assert.equal(r.selection.destination.single,'rename')
          assert.equal(r.selection.automation.after,'none')
        } else await gate
      } catch (e) { errors.push(String(e)); throw e }
      if (!row.retry && row.seq===2) {
        events.push('injected-error-2')
        throw new Error('QA fallo controlado 02')
      }
    }
    if (topic === 'framepress:cancel') events.push('cancel')
    const result = await implementation(event,...args)
    if (topic==='framepress:select-files') for (const video of result.videos) {
      files.set(video.id,{name:path.basename(video.path),sourceVersion:video.sourceVersion})
    }
    if (topic==='framepress:plan-destinations') {
      assert(result.id && result.id!==planId)
      planId = result.id
      plans.push(result.rows.map(row=>row.sequence))
      events.push('plan-'+plans.length)
    }
    if (topic==='framepress:compress') events.push('done-'+r.sequence)
    return result
  })
  const run = script => window.webContents.executeJavaScript(script,true)
  const click = selector => run('document.querySelector('+JSON.stringify(selector)+').click()')
  async function until(fn,label,timeout=14000) {
    const end = Date.now()+timeout
    while (Date.now()<end) {
      if (errors.length) break
      if (await fn()) return
      await delay(50)
    }
    throw new Error(label+' '+JSON.stringify({events,requests,errors})+'\n'+await run('document.body.innerText'))
  }
  const dom = (expression,label) => until(()=>run('Boolean('+expression+')'),label)
  async function remembered() {
    const rows = await run("JSON.parse(localStorage.getItem('framepress-queue-sources-v1'))")
    return rows.map(r=>[path.basename(r.path),r.heldSequence,!!r.failed,!!r.reviewBeforeAutomatic,r.queued])
  }
  async function verify() {
    await dom('window.framepress?.planDestinations && document.querySelector(".nc-origin-choice")','UI ready')
    await run("localStorage.setItem('framepress-preferences-v1',JSON.stringify({general:{language:'es',soundOnComplete:false},process:{concurrency:2,smartResources:false},advanced:{rememberSources:true,resumeQueue:false,retries:0}}))")
    await run("localStorage.setItem('framepress-selection-v1',JSON.stringify({profile:{destination:{sourceFolder:false,template:'{source}',batch:'rename',uniformCase:false},automation:{sourceAction:'keep',after:'none'}}}))")
    await run("localStorage.setItem('framepress-av1-settings',JSON.stringify({video:{preset:11,crf:30,bitDepth:8},container:{format:'mkv'}}))")
    const loaded = new Promise(resolve => window.webContents.once('did-finish-load',resolve))
    window.webContents.reload()
    await loaded
    await dom('document.querySelector(".nc-origin-choice:first-child:not(:disabled)") && document.documentElement.lang==="es"','preferences restored')
    await click('.nc-origin-choice:first-child')
    await dom('document.querySelectorAll(".queue-row").length===3','import')
    await click('.nc-step:nth-child(2)')
    await click('.queue-row:nth-child(2) .nc-edit-job')
    await run("(()=>{const e=document.querySelector('dialog:modal input[step=\".25\"]');e.value='24.5';e.dispatchEvent(new Event('input',{bubbles:true}))})()")
    await click('dialog:modal [type=submit]')
    await click('.nc-step:nth-child(3)')
    await dom('document.querySelectorAll(".nc-review-counts").length===3 && !document.querySelector(".compress-button").disabled','review')
    await click('.compress-button')
    await until(()=>requests.length===2,'first two gated')
    await dom('document.querySelectorAll(".nc-encoding").length===2 && document.querySelector(".nc-finish-active:not(:disabled)")?.offsetWidth>0','finish control')
    assert.equal(await run('document.querySelector(".nc-finish-active").innerText.trim()'),'Finalizar activos')
    events.push('click-finish')
    await click('.nc-finish-active')
    await dom('document.querySelector(".nc-finish-active:disabled")?.innerText.includes("Finalizando")','finish disabled')
    assert.deepEqual(await fs.readdir(output),[])
    unlock()
    await dom('!document.querySelector(".nc-encoding") && document.querySelector(".nc-retry-failed:not(:disabled)")?.offsetWidth>0 && document.querySelector(".video-result.done") && document.querySelector(".video-result.failed")','drained')
    assert.equal(await run('document.querySelector(".nc-retry-failed").innerText.trim()'),'Reintentar fallidos (1)')
    assert(await run('document.querySelector(".nc-job-failure").innerText.includes("QA fallo controlado 02")'))
    assert.deepEqual(await fs.readdir(output),['01-uno.mkv'])
    const firstDigest = await digest(path.join(output,'01-uno.mkv'))
    assert.deepEqual(requests.map(r=>r.seq).sort(),[1,2])
    const drained = await remembered()
    assert.deepEqual(drained,[[input[1],2,true,true,true],[input[2],3,false,true,true]])
    events.push('click-retry')
    await click('.nc-retry-failed')
    await dom('document.querySelectorAll(".video-result.done").length===2 && !document.querySelector(".nc-encoding, .nc-retry-failed, .nc-finish-active") && !document.querySelector(".compress-button").disabled','retry done')
    await delay(300)
    assert.deepEqual(await digest(path.join(output,'01-uno.mkv')),firstDigest)
    assert.deepEqual(plans,[[1,2,3],[2]])
    assert.equal(requests.length,3)
    const attempts = requests.filter(r=>r.seq===2)
    assert.deepEqual(attempts.map(r=>[r.crf,r.preset,r.retry]),[[24.5,11,false],[24.5,11,true]])
    assert.equal(events.includes('cancel'),false)
    assert.equal(await run('document.querySelector(".queue-row:nth-child(3) .video-result")===null'),true)
    const remaining = await remembered()
    assert.deepEqual(remaining,[[input[2],3,false,true,true]])
    assert.deepEqual(errors,[])
    await fs.writeFile(path.join(root,'queue-result.json'),JSON.stringify({version,mode,plans,requests,events,drained,remaining,firstResultUnchanged:true}))
  }
  const watchdog = setTimeout(()=>{ console.error('Timeout',events); app.exit(1) },52000)
  app.once('browser-window-created',(_event,current)=>{
    window=current
    window.setOpacity(0)
    window.show=()=>{}
    window.showInactive=()=>{}
    window.webContents.setBackgroundThrottling(false)
    window.webContents.once('did-finish-load',()=>verify().then(
      ()=>{ clearTimeout(watchdog);app.quit() },
      error=>{ clearTimeout(watchdog);console.error(error);app.exit(1) }
    ))
  })
  loadAuditApp(app,source)
}
if (process.versions.electron && root) runElectron()
else main().catch(error=>{console.error(error);process.exitCode=1})
