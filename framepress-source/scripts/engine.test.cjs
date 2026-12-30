const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter, once } = require('node:events')
const { spawn } = require('node:child_process')
const fs = require('node:fs/promises')
const path = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const { createEngine, estimateMemory } = require('../electron/engine.cjs')
const { createRecovery } = require('../electron/recovery.cjs')
const { createProgress } = require('../electron/progress.cjs')

test('estimate size only from final mux, including cases with intermittent reports', () => {
  const events = []
  const progress = createProgress((percent, info) => events.push({ percent, ...info }), 2)
  function sample(pass, frame, bytes) {
    for (const field of ['frame=' + frame,'total_size=' + bytes,'progress=continue']) pass.readLine(field)
    return events.at(-1).estimatedBytes
  }
  const opts = { fps: 25, duration: 100, constantRate: true }
  assert.equal(sample(progress.beginPass(1, opts), 2500, 10000000), null)
  const pass = progress.beginPass(2, opts)
  assert.equal(sample(pass, 1, 1000000), null)
  assert.equal(sample(pass, 125, 'N/A'), null)
  assert.equal(sample(pass, 250, 500000), 5000000)
  assert.equal(sample(pass, 350, 500000), 5000000)
  assert.equal(sample(pass, 500, 1400000), 5500000)
  assert.equal(sample(pass, 2500, 6100000), 6100000)
  progress.verifying()
  progress.quality()
  progress.saving()
  assert(events.every(e => e.percent < 100))
  progress.done()
  assert.equal(events.at(-1).percent, 100)
})

test('packet sizing estimates buffered MKV clusters without advancing the video clock from other tracks', () => {
  let report
  const progress = createProgress((percent, info) => { report = { percent, ...info } })
  const pass = progress.beginPass(1, { duration:100, fps:20, audioCount:2, copiedRates:[5000,1000], videoClock:true })
  for (let n=0;n<40;n++) pass.videoPacket(`0 ${n} ${n} 1/20 10000`)
  pass.videoPacket('1 0 10 1/1 50000')
  pass.videoPacket('3 0 95 1/1 45')
  for (const line of ['frame=40','total_size=1024','out_time_us=95000000','progress=continue']) pass.readLine(line)
  assert.equal(report.estimatedBytes,20600045)
  assert.equal(report.percent,1.95)
  for (const line of ['frame=2000','total_size=20999333','progress=end']) pass.readLine(line)
  assert.equal(report.estimatedBytes,20999333)
})

test('heartbeats age readings without reusing stale FPS or ETA during a stall', t => {
  let time = 0, report
  const engine = createEngine({ api: null, clock: () => time })
  const control = engine.open({}, {}, new AbortController().signal, s => { report = s })
  t.after(control.close)
  control.onProgress(15, { phase:'encoding',pass:1,elapsedSeconds:0,etaSeconds:42,encodingFps:1.75 })
  time = 2
  engine.tick()
  assert.equal(report.etaSeconds, 40)
  time = 24
  engine.tick()
  assert.equal(report.etaSeconds, null)
  assert.equal(report.encodingFps, null)
  control.onProgress(99.99, { phase:'verifying',pass:1,elapsedSeconds:24 })
  time = 40
  control.stageProgress(50)
  assert.equal(report.elapsedSeconds, 40)
})

test('upscaling and padding reserve memory for the actual encoded frame size', () => {
  const video = { width: 640, height: 360 }
  const settings = { video:{ preset:1,bitDepth:10 } }
  const output = { width:3840,height:2160 }
  const expected = estimateMemory(output, settings)
  assert(expected > 11000000000)
  assert.equal(estimateMemory(video, { ...settings,picture:{ ...output,sizeMode:'manual',scaling:'any' } }), expected)
  assert.equal(estimateMemory(video, { ...settings,picture:{ ...output,paddingMode:'fill' } }), expected)
})

test('RAM gate accounts for start-up reserves, cancellation and release', async t => {
  let available = 3e9
  const engine = createEngine({ api: null, free: () => available, total: () => 16e9 })
  function add() {
    const ac = new AbortController()
    const out = []
    const control = engine.open({ width:1920, height:1080 }, {}, ac.signal, s => out.push(s))
    t.after(control.close)
    return { ac, control, out }
  }
  const one = add(), two = add(), three = add()
  await one.control.checkpoint()
  assert.equal(two.out.at(-1).phase, 'waiting')
  assert(two.out.at(-1).requiredBytes > 0)
  const cancelled = three.control.checkpoint()
  three.ac.abort()
  await assert.rejects(cancelled, { name: 'AbortError' })
  three.control.close()
  let released = false
  const second = two.control.checkpoint().then(() => { released = true })
  engine.tick()
  await delay(1)
  assert.equal(released, false)
  available = 12e9
  engine.tick()
  await second
  assert(released)
})

test('partial pause rolls back previous children, then times only active seconds by pass', async t => {
  let stamp = 0, reject = true
  const calls = []
  const engine = createEngine({ clock: () => stamp, api: (op, id) => {
    if ([1, 2].includes(op)) calls.push([op,id])
    return reject && op === 1 && id === 8 ? 0 : 1
  } })
  const ac = new AbortController()
  const samples = []
  const ct = engine.open({}, {}, ac.signal, s => samples.push(s))
  t.after(ct.close)
  for (const pid of [7,8]) ct.track(Object.assign(new EventEmitter(), {pid,exitCode:null,signalCode:null}))
  ct.onProgress(0, { phase:'encoding',pass:1 })
  assert.throws(() => engine.pauseQueue(true))
  assert.deepEqual(calls, [[1,7],[1,8],[2,7]])
  reject = false
  stamp = 1
  engine.pauseQueue(true)
  stamp = 21
  assert.equal(ct.now(),1)
  engine.pauseQueue(false)
  stamp = 23
  ct.onProgress(50, { phase:'encoding',pass:2 })
  stamp = 30
  ct.onProgress(99.99, { phase:'verifying',pass:2,frame:50 })
  ct.stageProgress(12)
  assert.equal(samples.at(-1).stageTotalFrames, 50)
  assert.deepEqual(ct.passSeconds, [3,7])
  engine.pauseQueue(true)
  const pending = ct.checkpoint()
  ac.abort()
  await assert.rejects(pending, { name:'AbortError' })
  assert.deepEqual(calls.slice(-2), [[2,7],[2,8]])
})

test('persist safe queue snapshot, crash and completed parallel jobs, replaced and unapproved sources', async t => {
  const base = path.resolve(__dirname, '../..')
  const dir = await fs.mkdtemp(path.join(base, 'neon-110-journal-'))
  const files = new Map(), approved = new Set()
  const fileVersion = async name => (await fs.stat(name)).size.toString()
  const authority = {
    async rememberSources() {},
    async findSources(paths) { return paths.filter(p => approved.has(p)).map(path => ({ path })) },
  }
  const reboot = () => createRecovery(dir, { knownFiles:files, authority, fileVersion })
  const journal = reboot()
  t.after(async () => { await journal.clear() })
  const items = []
  for (let i=1;i<=5;i++) {
    const file = path.join(dir,'source-' + i)
    await fs.writeFile(file, String(i))
    if (i !== 5) approved.add(file)
    files.set(i,{path:file,sourceVersion:await fileVersion(file)})
    items.push({videoId:i,sequence:i})
  }
  const options = { settings:{video:{twoPass:true}},selection:{destination:{single:'overwrite'},automation:{sourceAction:'trash'}},
    allowTrackOmissions:true,folder:dir,batchSize:5,lastAudioIndices:[2],lastSubtitleIndices:[],runtime:{} }
  await journal.save(items, options)
  await Promise.all([journal.finish(files.get(2),2),journal.finish(files.get(1),1)])
  await fs.appendFile(files.get(3).path,'new')
  const restore = await reboot().load()
  assert.equal(restore.changed,2)
  assert.deepEqual(restore.items.map(item => item.sequence),[4])
  assert.equal(restore.options.selection.destination.single,'rename')
  assert.equal(restore.options.selection.automation.sourceAction,'keep')
  assert.equal(restore.options.allowTrackOmissions,false)
  assert.equal(restore.options.settings.video.twoPass,true)
  assert.deepEqual(restore.options.lastAudioIndices,[2])
  await fs.writeFile(path.join(dir,'recovery-v1.json'),'{')
  await assert.rejects(reboot().load(),/dañada/)
  await journal.clear()
  assert.equal(await reboot().load(),null)
})

test('Windows native pause, CPU monitoring, concurrent workers and cancel while paused', {
  timeout: 20000, skip: process.platform !== 'win32' || !process.env.FRAMEPRESS_FFMPEG,
}, async t => {
  const engine = createEngine()
  const api = require('../native/engine.node')
  assert.equal(api(0, process.pid, 0), 0)
  const running = []
  for (let i=0; i<2; ++i) {
    const ac = new AbortController()
    const samples = []
    const control = engine.open({width:320,height:180}, {runtime:{cpuPercent:50}}, ac.signal, s => samples.push(s))
    const worker = spawn(process.env.FRAMEPRESS_FFMPEG, ['-v','error','-f','lavfi','-i','testsrc2=s=320x180:r=30',
      '-stats_period','0.2','-progress','pipe:1','-f','null','-'], {windowsHide:true,stdio:['ignore','pipe','ignore']})
    worker.stdout.resume()
    control.track(worker)
    const closed = once(worker,'close')
    t.after(async () => { if (worker.exitCode === null && worker.signalCode === null) worker.kill(); await closed; control.close() })
    running.push({worker,control,ac,samples})
    assert(!control.unavailable())
  }
  await delay(1000)
  engine.pauseQueue(true)
  await delay(250)
  const counts = running.map(r => api(4,r.worker.pid,0))
  const stamp = running[0].control.now()
  await delay(1200)
  for (const [i,r] of running.entries()) {
    assert.equal(r.control.now(),stamp)
    assert(r.control.peakMemoryBytes() > 0)
    assert.equal(api(4,r.worker.pid,0), counts[i])
    assert.equal(r.samples.at(-1).paused, true)
  }
  running[1].ac.abort()
  await delay(400)
  assert(api(4,running[1].worker.pid,0) > counts[1])
  assert.equal(api(4,running[0].worker.pid,0),counts[0])
  engine.pauseQueue(false)
  await delay(650)
  assert(api(4,running[0].worker.pid,0)>counts[0])
})
