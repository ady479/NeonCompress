const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { test } = require('node:test')
const { stripTypeScriptTypes } = require('node:module')
const { setImmediate } = require('node:timers/promises')

const app = fs.readFileSync(path.join(__dirname, '../app.vue'), 'utf8')

test('thumbnail attempts do not strongly retain IDs from old queue rows', async () => {
  const start = app.indexOf('const requestedImages = ')
  const end = app.indexOf('watch([videos, choosing, processing]', start)
  assert.ok(start >= 0 && end > start)
  const code = stripTypeScriptTypes(app.slice(start, end))
  let maxInFlight = 0
  let inFlight = 0
  const calls = new Map()
  const desktop = { value: { thumbnail: async id => {
    calls.set(id, (calls.get(id) ?? 0) + 1)
    maxInFlight = Math.max(maxInFlight, ++inFlight)
    await Promise.resolve()
    inFlight--
  } } }
  const videos = { value: [] }
  const choosing = { value: false }
  const processing = { value: false }
  const { fill, tracker } = new Function('desktop', 'videos', 'choosing', 'processing', `${code}
    return { fill: fillThumbnails, tracker: requestedImages }
  `)(desktop, videos, choosing, processing)

  for (let cycle = 0; cycle < 30; cycle++) {
    videos.value = Array.from({ length: 10 }, (_item, index) => ({ id: `${cycle}-${index}`, path: `/synthetic/${cycle}-${index}.mp4` }))
    fill()
    await setImmediate()
    fill()
    await setImmediate()
    videos.value = []
  }
  assert.equal(calls.size, 300)
  assert.ok([...calls.values()].every(count => count === 1))
  assert.equal(maxInFlight, 2)
  assert.equal(inFlight, 0)
  assert.equal(tracker.size ?? 0, 0)
})
