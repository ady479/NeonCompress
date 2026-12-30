const assert = require('node:assert/strict')
const { test } = require('node:test')
const { createAv1Settings } = require('../shared/av1-settings.ts')
const { estimateQueueSeconds, estimateQueueWindow, learningKey, rememberQueueSample, restoreQueueLearning } = require('../shared/queue-estimate.ts')

const settings = createAv1Settings()
const source = { width: 1920, height: 1080 }
const key = learningKey(source, settings, 2, 100)
const waiting = (duration, passes = 1) => ({ duration, passes, state: 'waiting', key })
const active = (duration, percent, etaSeconds, fields = {}) => ({
  ...waiting(duration, fields.passes), state: 'encoding', reportedAt: 1000,
  report: { percent, etaSeconds, phase: 'encoding', pass: 1, elapsedSeconds: 30, ...fields },
})

test('buckets resolution, preset, depth, filters, and concurrency independently', () => {
  const baseline = learningKey(source, settings, 2, 100)
  assert.notEqual(learningKey({ width: 1280, height: 720 }, settings, 2, 100), baseline)
  assert.notEqual(learningKey(source, { ...settings, video: { ...settings.video, preset: 3 } }, 2, 100), baseline)
  assert.notEqual(learningKey(source, { ...settings, video: { ...settings.video, bitDepth: 8 } }, 2, 100), baseline)
  assert.notEqual(learningKey(source, { ...settings, filters: { ...settings.filters, denoise: 'nlmeans' } }, 2, 100), baseline)
  assert.notEqual(learningKey(source, settings, 1, 100), baseline)
  assert.notEqual(learningKey(source, settings, 2, 30), baseline)
  assert.equal(learningKey({ width: 0, height: 0 }, settings, 2, 100), null)
})

test('keeps only bounded aggregate settings groups and strips unrelated persisted data', () => {
  const bucket = key + ':single'
  const learned = restoreQueueLearning({
    [bucket]: { secondsPerMediaSecond: 1, count: 2, privateName: 'not persisted' },
    '/private/fixture.mkv': { secondsPerMediaSecond: 2, count: 1 },
  })
  assert.deepEqual(Object.keys(learned), [bucket])
  assert.equal('privateName' in learned[bucket], false)
  let populated = {}
  for (let cpu = 10; cpu <= 100; cpu += 10) {
    for (let preset = 0; preset < 13; preset++) {
      const signature = learningKey(source, { ...settings, video: { ...settings.video, preset } }, 2, cpu)
      populated = rememberQueueSample(populated, signature, 100, 1, [150])
    }
  }
  assert.equal(Object.keys(populated).length, 96)
})

test('schedules active and pending estimates onto available parallel lanes', () => {
  const learned = rememberQueueSample({}, key, 100, 1, [100])
  const items = [active(100, 50, 50), active(120, 25, 90), waiting(30), waiting(60)]
  assert.equal(estimateQueueSeconds(items, 2, learned, 1000), 140)
  assert.equal(estimateQueueSeconds(items, 1, learned, 1000), 180)
})

test('includes selected media length and the separately learned second pass', () => {
  const learned = rememberQueueSample({}, key, 90, 2, [45, 180])
  assert.equal(estimateQueueSeconds([active(30, 25, 15, { passes: 2 })], 1, learned, 1000), 75)
  assert.equal(estimateQueueSeconds([waiting(30, 2)], 1, learned, 1000), 75)
  assert.equal(estimateQueueSeconds([active(30, 25, 15, { passes: 2 })], 1, {}, 1000), null)
})

test('shows a range when observed jobs or historical compression times vary substantially', () => {
  const observed = estimateQueueWindow([active(120, 25, 90), active(240, 50, 240)], 2, {}, 1000)
  assert.deepEqual(observed, { seconds: 240, range: { low: 160, high: 320 } })
  const first = rememberQueueSample({}, key, 100, 1, [100])
  const learned = rememberQueueSample(first, key, 100, 1, [300])
  assert.deepEqual(estimateQueueWindow([waiting(100)], 2, learned, 1000), { seconds: 200, range: { low: 50, high: 350 } })
})

test('does not extrapolate stale ETA, unknown time, verification, or quality phases', () => {
  assert.equal(estimateQueueSeconds([active(100, 50, 100)], 1, {}, 10_000), null)
  assert.equal(estimateQueueSeconds([waiting(null)], 1, {}, 1000), null)
  assert.equal(estimateQueueSeconds([active(100, 99.99, null, { phase: 'quality' })], 1, {}, 1000), null)
  assert.equal(estimateQueueSeconds([active(100, 99.99, null, { phase: 'verifying' })], 1, {}, 1000), null)
  assert.equal(estimateQueueSeconds([{ ...waiting(100), state: 'unsuccessful' }], 1, {}, 1000), 0)
})
