const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { stripTypeScriptTypes } = require('node:module')
const { EventEmitter } = require('node:events')
const { createEngine } = require('../electron/engine.cjs')
const { createProgress } = require('../electron/progress.cjs')
const { createAv1Settings } = require('../shared/av1-settings.ts')
const { queueWorkFraction } = require('../shared/queue-progress.ts')
const { learningKey, estimateQueueSeconds, queueForecast, rememberQueueSample } = require('../shared/queue-estimate.ts')
const retry = require('../shared/queue-retry.ts')

const source = { width: 640, height: 360, fps: 24 }
const settings = createAv1Settings()
const key = learningKey(source, settings, 1, 100)
const waiting = { state: 'waiting', duration: 100, passes: 1, key }
const options = { folder: 'output', selection: { destination: { sourceFolder: true } } }
const prefs = { process: { pauseDiskGB: 1, pauseOnBattery: false, pauseProcesses: [] }, advanced: { retries: 3 } }
const ref = value => ({ value })
const vue = fs.readFileSync(require.resolve('../app.vue'), 'utf8').replace(/\r\n/g, '\n')
function extracted(start, end, env) {
  const offset = vue.indexOf(start)
  const finish = vue.indexOf(end, offset)
  assert(offset >= 0 && finish > offset)
  const code = stripTypeScriptTypes(vue.slice(offset, finish))
  return Function(...Object.keys(env), code + '\nreturn ' + start.match(/function (\w+)/)[1])(...Object.values(env))
}
const engine = clock => createEngine({ api: null, clock, free: () => 16e9, total: () => 32e9 })

test('unchanged progress does not speed pending work up and expires even under repeated encoder reports', t => {
  let now = 0, report
  const e = engine(() => now)
  const control = e.open(source, { settings }, new AbortController().signal, s => { report = s })
  t.after(control.close)
  const total = () => estimateQueueSeconds([{ ...waiting, state: 'encoding', report, reportedAt: now * 1000 }, waiting], 1, {}, now * 1000)
  const sample = () => control.onProgress(90, { phase: 'encoding', pass: 1, frame: 2160, etaSeconds: 10, speed: 1, encodingFps: 24 })
  sample()
  for (now of [0, 1, 4, 7]) {
    e.tick()
    assert.equal(Math.round(total()), 110 - now)
    sample()
    assert.equal(Math.round(total()), 110 - now)
  }
  now = 9
  sample()
  assert.equal(report.speed, null)
  assert.equal(report.etaSeconds, null)
  assert.equal(report.encodingFps, null)
  assert.equal(total(), null)
  now = 45
  e.tick()
  assert.equal(report.quietSeconds, 45)
  control.onProgress(90, { phase: 'encoding', pass: 1, frame: 2160, etaSeconds: 10, speed: 1, muxBytes: 100 })
  assert.equal(report.quietSeconds, 0)
  assert.equal(report.etaSeconds, null)
  assert.equal(report.speed, null)
})

test('the measured encoding speed stays stable on duplicate time stamps, then expires', () => {
  let now = 0, report
  const pass = createProgress((percent, s) => { report = s }, 1, () => now).beginPass(1, { fps: 25, duration: 100, constantRate: true })
  for (now of [0, 2, 4, 5, 6, 8, 11]) {
    pass.readLine('frame=' + (25 + Math.min(now, 4) * 25))
    pass.readLine('progress=continue')
    if (now >= 4) assert.equal(report.speed, 1)
  }
  now = 12
  pass.readLine('frame=125')
  pass.readLine('progress=continue')
  assert.equal(report.speed, null)
})

test('learning accounts for output padding, cadence, source pixel aspect and separate check costs', () => {
  const padded = { ...settings, picture: { ...settings.picture, width: 3840, height: 2160, paddingMode: 'fill' } }
  const label = learningKey(source, padded, 1, 100)
  assert.notEqual(label, key)
  assert.equal(label, learningKey(source, padded, 1, 100, { width: 3840, height: 2160 }))
  assert.notEqual(label, learningKey({ ...source, fps: 120 }, padded, 1, 100))
  assert.equal(label, learningKey({ ...source, fps: 120 }, { ...padded, video: { ...padded.video, fps: '24000/1001', fpsMode: 'cfr' } }, 1, 100))
  assert.notEqual(key, learningKey({ ...source, sampleAspectRatio: '2:1' }, settings, 1, 100))
  let model = {}
  for (let i = 0; i < 3; i++) model = rememberQueueSample(model, key, 100, 1, [80], { verifying: 10, quality: 30 })
  const task = { ...waiting, verify: true, quality: true }
  assert.deepEqual(queueForecast([task], 1, model, 0), { seconds: 120, range: undefined, confidence: 'high', includesChecks: true })
  const current = { ...task, state: 'encoding', report: { phase: 'verifying', percent: 99.99, pass: 1, stageFrames: 50, stageTotalFrames: 100, etaSeconds: 7 } }
  assert.equal(queueForecast([current], 1, model, 0).seconds, 37)
  assert.equal(queueForecast([current], 1, {}, 0), null)
  current.report = { phase: 'encoding', percent: 90, pass: 1, etaSeconds: 12, elapsedSeconds: 3 }
  assert.equal(queueForecast([current], 1, {}, 0).includesChecks, false)
  assert.equal(queueForecast([{ ...current, blocked: true }], 1, model, 0), null)
})

test('drive-specific wait and first-job memory gate release without polling in the renderer', async t => {
  let free = 600e6
  const e = createEngine({ api: null, total: () => 32e9, free: () => free })
  function add(video, smartResources = true) {
    const reports = []
    const control = e.open(video, { settings, runtime: { smartResources } }, new AbortController().signal, s => reports.push(s))
    t.after(control.close)
    return { reports, control }
  }
  const first = add({ width: 3840, height: 2160 })
  assert.equal(first.reports.at(-1).waitingFor, 'memory')
  assert(first.reports.at(-1).requiredBytes > free)
  free = 25e9
  e.tick()
  await first.control.checkpoint()
  const a = add({ ...source, dvd: { physicalDrive: 'D:' } })
  const b = add({ ...source, dvd: { physicalDrive: 'd:' } }, false)
  const folder = add({ ...source, dvd: { marker: 'C:/VIDEO_TS/VIDEO_TS.IFO' } })
  await Promise.all([a.control.checkpoint(), folder.control.checkpoint()])
  assert.equal(b.reports.at(-1).waitingFor, 'drive')
  a.control.close()
  await b.control.checkpoint()
  const model = rememberQueueSample({}, key, 100, 1, [100])
  const jobs = [{ ...waiting, drive: 'D:' }, { ...waiting, drive: 'd:' }, { ...waiting, duration: 180 }]
  assert.equal(estimateQueueSeconds(jobs, 2, model, 0), 200)
})

test('manual pause and job-level pause overlap once, leaving the other clock and worker independent', t => {
  let now = 0
  const e = engine(() => now)
  function add() {
    const calls = [], reports = []
    const control = e.open(source, {}, new AbortController().signal, s => reports.push(s))
    t.after(control.close)
    control.track(Object.assign(new EventEmitter(), { exitCode: null, signalCode: null, pid: 1, kill: signal => calls.push(signal) }))
    return { control, calls, reports }
  }
  const a = add(), b = add()
  a.control.onProgress(80, { phase: 'encoding', pass: 1, frame: 80, elapsedSeconds: 0 })
  now = 2
  a.control.pauseDisk(true)
  now = 4
  e.pauseQueue(true)
  now = 9
  e.pauseQueue(false)
  assert.equal(a.reports.at(-1).waitingFor, 'disk')
  assert.equal(b.reports.at(-1).paused, false)
  assert.deepEqual(a.calls, ['SIGSTOP'])
  assert.deepEqual(b.calls, ['SIGSTOP', 'SIGCONT'])
  now = 12
  a.control.pauseDisk(false)
  now = 13
  assert.equal(a.control.now(), 3)
  assert.equal(b.control.now(), 8)
  a.control.onProgress(99.99, { phase: 'verifying', pass: 1, frame: 100, elapsedSeconds: 3 })
  now = 14
  a.control.stageProgress(10)
  now = 16
  a.control.stageProgress(30)
  assert.equal(a.reports.at(-1).etaSeconds, 7)
  a.control.onProgress(99.99, { phase: 'quality', pass: 1, frame: 100 })
  now = 21
  a.control.onProgress(99.99, { phase: 'saving', pass: 1, frame: 100 })
  assert.deepEqual(a.control.stageSeconds, { verifying: 3, quality: 5 })
})

test('a late disk check cannot hold a completed final pass, but a manual pause still can', { timeout: 2000 }, async t => {
  const e = engine(() => 0)
  let report
  const signal = new AbortController().signal
  const control = e.open(source, { settings }, signal, s => { report = s })
  t.after(control.close)
  const progress = createProgress(control.onProgress, 2)
  const pass = n => progress.beginPass(n, { duration: 1, fps: 24, constantRate: true })
  const first = pass(1)
  first.readLine('frame=24')
  first.readLine('progress=end')
  control.pauseDisk(true)
  assert.equal(report.paused, true)
  control.pauseDisk(false)
  const final = pass(2)
  final.readLine('frame=24')
  final.readLine('progress=continue')
  control.pauseDisk(true)
  e.pauseQueue(true)
  final.readLine('progress=end')
  assert.equal(report.paused, true)
  e.pauseQueue(false)
  assert.equal(report.paused, false)
  assert.equal(control.pauseDisk(true), false)
  await control.checkpoint()
  for (const phase of ['verifying', 'quality', 'saving', 'done']) {
    progress[phase]()
    assert.equal(control.pauseDisk(true), false)
    await control.checkpoint()
    assert.equal(report.percent === 100, phase === 'done')
  }
})

test('cancel releases checkpoint under simultaneous manual, disk and insufficient memory waits', async t => {
  const e = createEngine({ api: null, free: () => 1, total: () => 32e9 })
  const ac = new AbortController()
  const control = e.open(source, { settings }, ac.signal, () => {})
  t.after(control.close)
  const wait = control.checkpoint()
  control.pauseDisk(true)
  e.pauseQueue(true)
  ac.abort()
  await assert.rejects(wait, { name: 'AbortError' })
  e.pauseQueue(false)
  await assert.rejects(control.checkpoint(), { name: 'AbortError' })
})

test('cancel after publication preserves the completed result and skips post actions', async () => {
  let stored = false
  const cancelling = ref(true)
  const finish = extracted('async function finishOutput(', 'async function runCompression(', {
    cancelling, recordOutput: () => { stored = true },
    desktop: ref({ recycleSource: () => assert.fail('Unexpected deletion'), openVideo: () => assert.fail('Unexpected external action') }),
  })
  const video = { id: 'synthetic' }
  const output = { verification: { safeToRecycle: true } }
  await finish(video, output, { automation: { after: 'open', sourceAction: 'trash' } }, {}, { settings }, 1)
  assert(stored)
  assert.equal(video.output, output)
})

test('destination monitor ignores pending full drive B, pauses only active B then resumes it', async () => {
  const activeJobs = new Map([['a', 'A']])
  let check, low = true
  const calls = []
  const desktop = ref({
    workflowStatus: async (_, rules, id) => ({ freeGB: low && id === 'B' ? 0 : 10, pausedReason: low && id === 'B' ? 'disk B' : null }),
    pauseJob: async (id, pause) => calls.push([id, pause]),
  })
  const monitor = extracted('function monitorAutomaticPause(', 'async function waitForQueueSlot(', {
    desktop, activeJobs, monitorsResources: () => true, cancelling: ref(false),
    setInterval: handler => { check = handler }, jobOptions: (_, opts) => opts,
    applyAutomaticPause: () => assert.fail('Unexpected global pause'),
  })
  const stop = monitor(prefs, options, ['A', 'B'].map(id => ({ video: { id } })))
  const tick = async () => { check(); await new Promise(resolve => setImmediate(resolve)) }
  await tick()
  assert.deepEqual(calls, [])
  activeJobs.set('b', 'B')
  await tick()
  await tick()
  low = false
  await tick()
  assert.deepEqual(calls, [['b', true], ['b', false]])
  stop()
})

test('only tagged temporary errors are retried with new IDs, history and spent work', async () => {
  let attempts = 0, outcome
  const progress = { ...waiting, sequence: 1, video: { id: 'synthetic' } }
  const errors = []
  const desktop = ref({ compress: async () => {
    attempts++
    progress.video.progress = { percent: 95 }
    if (attempts === 1) throw new Error(outcome)
    return { path: 'output' }
  } })
  const encode = extracted('async function encodeVideo(', 'async function finishOutput(', {
    ...retry, desktop, activeJobs: new Map(), cancelling: ref(false), errorText: e => e.message,
    waitForQueueSlot: async () => 'ready', waitForRetry: async () => true, t: message => message,
    recordFailedOutput: video => errors.push(video.lastJobId),
  })
  for (outcome of ['NC_DISK:ENOSPC', 'NC_INTEGRITY:OUTPUT_VERIFICATION_FAILED', 'source changed', 'file NC_TRANSIENT: invalid']) {
    attempts = 0
    await assert.rejects(encode(progress, options, prefs), error => !error.message.startsWith('NC_'))
    assert.equal(attempts, 1)
  }
  outcome = 'NC_TRANSIENT:EBUSY'
  attempts = 0
  assert.deepEqual(await encode(progress, options, prefs), { path: 'output' })
  assert.equal(progress.attemptedWork, 0.95)
  assert.equal(attempts, 2)
  assert.equal(errors.length, 1)
  assert.notEqual(errors[0], progress.video.lastJobId)
  const published = { ...waiting, state: 'published' }
  const active = { ...waiting, state: 'encoding', percent: 95 }
  const unsuccessful = { ...active, state: 'unsuccessful' }
  assert.equal(queueWorkFraction([published, active, waiting]), 0.65)
  assert.equal(queueWorkFraction([published, unsuccessful, waiting]), 195 / 295)
})

test('exponential delay respects paused time and cancel interrupts a long backoff', async () => {
  let clock = 0
  const wait = async ms => { clock += ms }
  assert.deepEqual([1, 2, 3, 10].map(retry.retryDelay), [1, 2, 4, 30])
  assert.equal(await retry.waitForRetry(2, () => false, () => clock < 1400, () => {}, () => clock, wait), true)
  assert.equal(clock, 3400)
  clock = 0
  assert.equal(await retry.waitForRetry(30, () => clock >= 200, () => false, () => {}, () => clock, wait), false)
  assert.equal(clock, 200)
})

test('one slot bypasses a destination that filled up between retries and counts each job only once', async () => {
  const progressEntries = ['A', 'B'].map((id, i) => ({ ...waiting, sequence: i + 1, video: { id } }))
  const start = vue.indexOf('  let successful = 0')
  const end = vue.indexOf('  try {\n    if (prefs.advanced.rememberSources', start)
  assert(start > 0 && end > start)
  const calls = []
  let slotChecks = 0
  const env = {
    ...retry, progressEntries, options, prefs, activeJobs: new Map(), cancelling: ref(false),
    desktop: ref({ compress: async ({ videoId }) => {
      calls.push(videoId)
      if (calls.length === 1) throw new Error('NC_TRANSIENT:EBUSY')
      return { path: 'output' }
    } }),
    batchFinished: ref(0), jobOptions: (_, opts) => opts, errorText: e => e.message,
    t: message => message, waitForRetry: async () => true,
    recordFailedOutput() {}, finishOutput() {}, learnFromOutput() {},
    waitForQueueSlot: async (_, __, source) => {
      if (++slotChecks > 6) throw new Error('Queue deadlock')
      return source === 'A' && calls.length === 1 ? 'disk' : 'ready'
    },
  }
  env.encodeVideo = extracted('async function encodeVideo(', 'async function finishOutput(', env)
  const body = stripTypeScriptTypes(vue.slice(start, end))
  const process = Function(...Object.keys(env), body + '\nreturn processBatch')(...Object.values(env))
  await process()
  assert.deepEqual(calls, ['A', 'B', 'A'])
  assert.equal(progressEntries[0].attempt, 2)
  assert.equal(env.batchFinished.value, 2)
  assert(progressEntries.every(entry => entry.state === 'published'))
})
