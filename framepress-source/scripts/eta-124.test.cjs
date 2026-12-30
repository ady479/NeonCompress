const { test } = require('node:test')
const assert = require('node:assert/strict')
const { createEngine } = require('../electron/engine.cjs')
const { createProgress } = require('../electron/progress.cjs')
const { createAv1Settings } = require('../shared/av1-settings.ts')
const { jobEtaSeconds, queueForecast, learningKey, rememberQueueSample, restoreQueueLearning } = require('../shared/queue-estimate.ts')

const key = learningKey({ width: 1280, height: 720, fps: 25 }, createAv1Settings(), 1, 100)
const pending = { key, state: 'waiting', duration: 100, passes: 1, verify: true, saving: true }
const live = (report, task = {}) => ({ ...pending, ...task, state: 'encoding', reportedAt: 0,
  report: { phase: 'encoding', pass: 1, elapsedSeconds: 30, etaSeconds: 35, percent: 50, ...report } })
const model = rememberQueueSample({}, key, 100, 1, [75], { verifying: 10, quality: 20, saving: 2 })

test('job ETA rounds once after all stages and keeps the original unrounded rate across ticks', t => {
  let time = 0, report
  const engine = createEngine({ api: null, clock: () => time })
  const control = engine.open({}, {}, new AbortController().signal, r => { report = r })
  t.after(control.close)
  const progress = createProgress(control.onProgress, 1, control.now)
  const stream = progress.beginPass(1, { duration: 4, fps: 4, constantRate: true })
  for (const [timestamp, frame] of [[0.5, 4], [1.5, 12]]) {
    time = timestamp
    stream.readLine('frame=' + frame)
    stream.readLine('progress=continue')
  }
  const learned = rememberQueueSample({}, key, 4, 1, [2], { verifying: 0.2, saving: 0.02 })
  assert.equal(report.etaSeconds, 1)
  assert.equal(report.etaExactSeconds, 0.5)
  const eta = () => jobEtaSeconds(live(report, { duration: 4 }), learned, 0)
  assert.equal(eta(), 0.72)
  assert.equal(Math.ceil(eta()), 1)
  time += 0.25
  engine.tick()
  assert.equal(report.etaExactSeconds, 0.25)
  assert.equal(report.etaBasisSeconds, 0.5)
  assert(Math.abs(eta() - 0.47) < 1e-9)
  progress.verifying()
  control.stageProgress(3)
  time += 0.5
  control.stageProgress(9)
  assert.equal(report.etaExactSeconds, 0.25)
  assert.equal(eta(), 0.27)
})

test('job ETA includes checks and publication before the first local sample, with early confidence', () => {
  const first = live({})
  const eta = jobEtaSeconds(first, {}, 0)
  assert(eta > 35 && eta < 45)
  assert.equal(first.report.etaSeconds, 35)
  const queue = queueForecast([first], 1, {}, 0)
  assert.equal(queue.confidence, 'early')
  assert.equal(queue.includesChecks, true)
  assert.equal(queue.seconds, eta)
  assert.equal(jobEtaSeconds(first, model, 0), 47)
  // The pending job uses the original video pace, never the active ETA
  // inflated by checks. The elapsed second is subtracted only once.
  assert.equal(queueForecast([first, pending], 1, model, 1000).seconds, 46 + 70 + 10 + 2)
  assert.equal(queueForecast([first, pending], 2, model, 1000).seconds, 70 + 10 + 2)
})

test('both video passes, optional quality, verification and save contribute exactly once', () => {
  const task = { passes: 2, quality: true }
  const first = live({ percent: 25, etaSeconds: 15 }, task)
  const learned = rememberQueueSample(model, key, 100, 2, [30, 120])
  assert.equal(jobEtaSeconds(first, {}, 0), null) // No final-pass rate yet.
  assert.equal(jobEtaSeconds(first, learned, 0), 15 + 120 + 10 + 20 + 2)
  assert.equal(jobEtaSeconds(live({ pass: 2, percent: 75, etaSeconds: 40 }, task), learned, 0), 40 + 10 + 20 + 2)
  assert.equal(jobEtaSeconds(live({ pass: 2, percent: 99.99, encodingComplete: true, etaSeconds: null }, task), learned, 0), 32)
  assert.equal(jobEtaSeconds(live({ phase: 'verifying', pass: 2, etaSeconds: 5 }, task), learned, 0), 27)
  assert.equal(jobEtaSeconds(live({ phase: 'quality', pass: 2, etaSeconds: 3 }, task), learned, 0), 5)
  assert.equal(jobEtaSeconds(live({ phase: 'saving', pass: 2, etaSeconds: null, stageElapsed: 0.5 }, task), learned, 500), 1)
  assert.equal(jobEtaSeconds(live({ phase: 'done' }, task), learned, 0), null)
})

test('save timing is per output, bounded, restored independently and not proportional to film duration', () => {
  const restored = restoreQueueLearning({ ...model,
    [key + ':saving']: { ...model[key + ':saving'], file: 'never persist' } })
  assert.deepEqual(restored[key + ':saving'], { secondsPerSave: 2, deviation: 0, count: 1 })
  const bad = restoreQueueLearning({ [key + ':saving']: { count: 1, secondsPerSave: Infinity },
    [key + ':single']: { count: 1, secondsPerSave: 99 } })
  assert.deepEqual(bad, {})
  const item = { ...pending, duration: 200 }
  assert.equal(queueForecast([item], 1, restored, 0).seconds, 150 + 20 + 2)
  assert.equal(queueForecast([item, item], 1, restored, 0).seconds, 344)
  assert.equal(queueForecast([item, item], 2, restored, 0).seconds, 172)
})

test('video decode can finish before remaining checks, and expired, unknown or paused ETAs stay hidden', () => {
  const verifying = live({ phase: 'verifying', stageFrames: 100, stageTotalFrames: 100, stageElapsed: 7, etaSeconds: null })
  assert.equal(jobEtaSeconds(verifying, model, 0), 5)
  assert.equal(jobEtaSeconds(verifying, model, 3000), null)
  for (const flags of [{ paused: true }, { waitingFor: 'disk' }, { waitingFor: 'memory' },
    { waitingFor: 'conflict' }, { knownDuration: false }, { etaAge: 8 }]) {
    assert.equal(jobEtaSeconds(live(flags), model, 0), null)
    assert.equal(queueForecast([live(flags)], 1, model, 0), null)
  }
  assert.equal(jobEtaSeconds(live({}), model, 8100), null)
  assert.equal(jobEtaSeconds(live({}, { duration: null }), model, 0), null)
  assert.equal(queueForecast([live({ phase: 'saving', stageElapsed: 3, etaSeconds: null })], 1, model, 0), null)
})

test('publication timings exclude manual pauses, interrupted saves and late conflict dialogs', t => {
  let time = 0
  const engine = createEngine({ api: null, clock: () => time })
  function open(savePrompt, completed) {
    const reports = []
    const control = engine.open({}, {}, new AbortController().signal, r => reports.push(r))
    t.after(control.close)
    control.onProgress(99.99, { phase: 'verifying', pass: 1, frame: 100 })
    time += 4
    control.onProgress(99.99, { phase: 'saving', pass: 1, frame: 100 })
    time += 1
    engine.pauseQueue(true)
    time += 40
    engine.pauseQueue(false)
    if (savePrompt) {
      control.excludeSaveTiming()
      assert.equal(reports.at(-1).waitingFor, 'conflict')
      time += 70
    }
    time += 1
    if (completed) control.onProgress(100, { phase: 'done', pass: 1 })
    return control.stageSeconds
  }
  assert.deepEqual(open(false, true), { verifying: 4, saving: 2 })
  assert.deepEqual(open(true, true), { verifying: 4 })
  assert.deepEqual(open(false, false), { verifying: 4 })
})
