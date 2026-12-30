const { test } = require('node:test')
const assert = require('node:assert/strict')
const { createProgress } = require('../electron/progress.cjs')

function setup(passes = 1) {
  let clock = 0
  const events = []
  const progress = createProgress((percent, info) => events.push({ percent, ...info }), passes, () => clock)
  progress.prepare()
  return {
    events, progress,
    begin(duration, index = 1, constantRate = false, videoClock = false) {
      const reader = progress.beginPass(index, { duration, fps: 24, constantRate, videoClock })
      return {
        prepared: reader.prepared,
        packet: reader.videoPacket,
        lost: reader.clockUnavailable,
        at(stamp, frame, micros, end = false) {
          clock = stamp
          reader.readLine('frame=' + frame)
          reader.readLine('out_time_us=' + micros)
          reader.readLine('progress=' + (end ? 'end' : 'continue'))
          return events.at(-1)
        },
      }
    },
  }
}

test('lookahead is visible, but does not advance the bar or bias ETA', () => {
  const { begin, events } = setup()
  const run = begin(1440)
  run.prepared('9')
  assert.equal(events.at(-1).preparedFrames, 10)
  assert.equal(run.at(85, 0, 'N/A').percent, 0)
  assert.equal(run.at(95, 0, 10000000).etaSeconds, null)
  const first = run.at(100, 4, 125000)
  assert.equal(first.percent.toFixed(2), '0.01')
  assert.equal(first.etaSeconds, null)
  const second = run.at(101, 10, 375000)
  assert.equal(second.etaSeconds, null)
  assert.equal(second.elapsedSeconds, 101)
  assert.equal(run.at(102, 10, -40000).percent, second.percent)
  assert.equal(run.at(103, 22, 875000).etaSeconds, null)
  assert.equal(run.at(104, 28, 1125000).etaSeconds, Math.ceil((1440 - 1.125) / 0.25))
})

test('steady-state ETA adapts to scene speed and drops stale estimates', () => {
  const { begin } = setup()
  const run = begin(600)
  const report = (time, mediaTime) => run.at(time, mediaTime * 24, mediaTime * 1000000)
  for (let t = 1; t <= 30; t++) report(t, t)
  assert.equal(report(31, 31).etaSeconds, 569)
  for (let t = 32; t <= 70; t++) report(t, 31 + 2 * (t - 31))
  const faster = report(71, 111)
  assert.ok(faster.speed > 1.8 && faster.speed <= 2)
  assert.ok(faster.etaSeconds < 275)
  assert.equal(report(102, 111).etaSeconds, null)
})

test('encoding FPS uses output frames per real second and resets every pass', () => {
  const { begin, events } = setup(2)
  const run = begin(1440)
  run.prepared('120')
  assert.equal(events.at(-1).encodingFps, null)
  assert.equal(run.at(1, 0, 'N/A').encodingFps, 0)
  for (let t = 2; t <= 9; t++) {
    run.at(t, (t - 1) * 7, (t - 1) * 270000)
  }
  assert.equal(events.at(-1).encodingFps, 7)
  assert.equal(run.at(10, 58, 2400000).encodingFps, 6.375)
  assert.equal(run.at(18, 58, 'N/A').encodingFps, 0)
  const next = begin(1440, 2)
  assert.equal(events.at(-1).encodingFps, null)
  assert.equal(next.at(20, 1, 41666).encodingFps, 0.5)
})

test('independent clocks, unknown duration, missing timestamps, no completion until published', () => {
  const a = setup()
  const b = setup()
  const unknown = a.begin(0)
  const fixed = b.begin(2, 1, true)
  assert.equal(unknown.at(4, 23, 1000000).knownDuration, false)
  assert.equal(fixed.at(1, 24, 'N/A').percent, 50)
  assert.equal(unknown.at(6, 48, 2000000).etaSeconds, null)
  assert.equal(fixed.at(2, 48, 2000000, true).percent, 99.99)
  b.progress.saving()
  assert.ok(b.events.every(e => e.percent < 100))
  b.progress.done()
  assert.equal(b.events.at(-1).percent, 100)
  assert.equal(a.events.at(-1).percent, 0)
})

test('a late audio clock or sparse subtitle does not move or freeze video PTS', () => {
  const run = setup().begin(7, 1, false, true)
  assert.equal(run.at(0.5, 0, 6000000).percent, 0)
  run.packet('0 0 1/1000')
  assert.equal(run.at(1, 1, 6000000).percent, 0)
  run.packet('12 1000 1/1000')
  const first = run.at(2, 13, 650000)
  assert.equal(first.percent.toFixed(2), '14.29')
  run.packet('27 2250 1/1000')
  const next = run.at(3, 28, 650000)
  assert.equal(next.percent.toFixed(2), '32.14')
  assert.equal(next.etaSeconds, 4)
  assert.equal(next.averageFps, 28 / 3)
  run.packet('28 2200 1/1000')
  assert.equal(run.at(4, 29, 650000).percent, next.percent)
  run.lost()
  assert.equal(run.at(5, 43, 3500000).percent, 50)
})

test('a new sample after a silent gap must not retain an obsolete ETA', () => {
  const run = setup().begin(120)
  for (let n = 1; n <= 6; n++) run.at(n, n * 24, n * 1000000)
  assert.equal(run.at(7, 168, 7000000).etaSeconds, 113)
  assert.equal(run.at(15, 168, 7000000).etaSeconds, null)
  assert.equal(run.at(55, 180, 7500000).etaSeconds, null)
  assert.equal(run.at(56, 192, 8000000).etaSeconds, null)
  assert.equal(run.at(59, 228, 9500000).etaSeconds, 221)
})

test('second pass uses the measured analysis total, not a nominal frame rate or mux time', () => {
  const s = setup(2)
  const a = s.begin(120)
  a.at(10, 1800, 119000000, true)
  const b = s.begin(120, 2, false, true)
  assert.equal(s.events.at(-1).averageFps, null)
  b.packet('899 51 1/1')
  assert.equal(b.at(18, 900, 35000000).percent, 75)
  assert.equal(b.at(25, 1800, 115000000, true).percent, 99.99)
})

test('missing packet timestamps degrade to a finite estimate', () => {
  const run = setup().begin(10, 1, false, true)
  run.packet('0 N/A 1/1000')
  run.packet('1 -1 1/1000')
  run.packet('2 100 1/0')
  assert.equal(run.at(1, 24, 'N/A').percent, 10)
  run.packet('24 1700 1/1000')
  assert.equal(run.at(2, 25, 'N/A').percent, 17)
})

test('two passes preserve fractions and restart the speed estimate', () => {
  const { begin, progress, events } = setup(2)
  const first = begin(10)
  assert.equal(first.at(1, 3, 125000).percent, 0.625)
  assert.ok(first.at(2, 27, 1125000).etaSeconds > 0)
  assert.equal(first.at(8, 240, 10000000, true).percent, 49.99)
  const second = begin(10, 2)
  assert.equal(events.at(-1).percent, 50)
  assert.equal(second.at(12, 3, 125000).etaSeconds, null)
  assert.equal(second.at(14, 15, 625000).speed, 0.25)
  progress.saving()
  progress.done()
  assert.ok(events.every((e, i) => !i || e.percent >= events[i-1].percent))
})
