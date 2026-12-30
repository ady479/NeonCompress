const assert = require('node:assert/strict')
const { test } = require('node:test')
const { queueProgressFraction, queueWorkFraction, selectedDuration } = require('../shared/queue-progress.ts')

const selection = (range, fields) => ({ range, start: 0, end: 0, firstChapter: 1, lastChapter: 0, ...fields })
const job = (duration, state, percent, passes = 1) => ({ duration, state, percent, passes })

test('finished jobs with no observed work do not obscure active queue progress', () => {
  const active = job(100, 'encoding', 25)
  assert.equal(queueWorkFraction([job(null, 'unsuccessful', 0), active]), 0.25)
  assert.equal(queueWorkFraction([job(null, 'unsuccessful'), active]), 0.25)
  assert.equal(queueWorkFraction([job(null, 'unsuccessful', 10), active]), null)
  assert.equal(queueWorkFraction([{ ...job(null, 'unsuccessful', 0), attemptedWork: 0.1 }, active]), null)
  assert.equal(queueWorkFraction([job(null, 'encoding', 0), active]), null)
  assert.equal(queueWorkFraction([job(null, 'waiting'), active]), null)
  assert.notEqual(queueWorkFraction([job(null, 'unsuccessful', 0), job(100, 'published')]), 1)
})

test('clips time ranges to the source timeline and knows complete and explicit bounded ranges', () => {
  assert.equal(selectedDuration({ duration: 7200 }, selection('all')), 7200)
  assert.equal(selectedDuration({ duration: 7200 }, selection('time', { start: 6200, end: 6230 })), 30)
  assert.equal(selectedDuration({ duration: 60 }, selection('time', { start: 45, end: 90 })), 15)
  assert.equal(selectedDuration({ duration: 60 }, selection('time', { start: 45 })), 15)
  assert.equal(selectedDuration({ duration: 0 }, selection('time', { start: 45, end: 90 })), 45)
  assert.equal(selectedDuration({ duration: 0 }, selection('time', { start: 45 })), null)
  assert.equal(selectedDuration({ duration: 60 }, selection('time', { start: 60, end: 90 })), null)
})

test('uses the selected chapters of a DVD title, including end-to-last defaults', () => {
  const dvd = { duration: 1200, chapters: [{ start: 0, end: 400 }, { start: 400, end: 700 }, { start: 700, end: 1201 }], dvdTitle: 3 }
  assert.equal(selectedDuration(dvd, selection('chapters', { firstChapter: 2, lastChapter: 2 })), 300)
  assert.equal(selectedDuration(dvd, selection('chapters', { firstChapter: 2 })), 800)
  assert.equal(selectedDuration(dvd, selection('chapters', { firstChapter: 2, lastChapter: 7 })), null)
  assert.equal(selectedDuration({ duration: 150 }, selection('chapters')), null)
})

test('weights a short, published output below a much longer waiting video', () => {
  assert.equal(queueProgressFraction([job(30, 'published'), job(7200, 'waiting')]), 30 / 7230)
})

test('uses effective clipped length, simultaneous progress and each encoder’s total percent across passes', () => {
  const clipped = selectedDuration({ duration: 7200 }, selection('time', { start: 100, end: 130 }))
  const result = queueProgressFraction([job(clipped, 'encoding', 25, 2), job(120, 'encoding', 50), job(90, 'waiting')])
  assert.equal(result, (30 * 2 * 0.25 + 120 * 0.5) / (30 * 2 + 120 + 90))
})

test('keeps elapsed work of a failed, skipped or cancelled job out of completed output progress', () => {
  assert.equal(queueProgressFraction([job(30, 'published'), job(90, 'unsuccessful', 99.99)]), 0.25)
  assert.equal(queueProgressFraction([job(30, 'unsuccessful', 100), job(90, 'waiting')]), 0)
  assert.equal(queueProgressFraction([job(30, 'unsuccessful', 90), job(90, 'unsuccessful', 82)]), 0)
})

test('does not reach 100 for an engine completion event before publication', () => {
  assert.equal(queueProgressFraction([job(30, 'encoding', 100)]), 0.9999)
  assert.equal(queueProgressFraction([job(30, 'published'), job(0.0001, 'waiting')]), 0.9999)
  assert.equal(queueProgressFraction([job(30, 'published'), job(90, 'published')]), 1)
})

test('an unfinished unknown duration makes the batch indeterminate', () => {
  assert.equal(queueProgressFraction([job(30, 'encoding', 70), job(null, 'waiting')]), null)
  assert.equal(queueProgressFraction([job(null, 'encoding', 99.99)]), null)
  assert.equal(queueProgressFraction([job(null, 'published')]), 1)
  assert.equal(queueProgressFraction([]), null)
})
