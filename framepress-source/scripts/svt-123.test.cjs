'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { getTrackPlan } = require('../electron/ffmpeg.cjs')
const { createAv1Settings, restoreAv1Settings } = require('../shared/av1-settings.ts')

const source = { width: 128, height: 128, duration: 1, frameRate: '24/1', audioTracks: [], subtitleTracks: [] }
async function check(patch, blocked) {
  const settings = createAv1Settings()
  Object.assign(settings.video, patch)
  const selection = { audio: { mode: 'none' }, subtitles: { mode: 'none' } }
  const plan = await getTrackPlan(source, { settings, selection })
  assert.equal(plan.blocked, blocked, JSON.stringify({ patch, errors: plan.errors }))
  if (blocked && patch.params) assert.ok(plan.errors.some(message => message.includes(patch.params.split('=')[0])))
  if (!blocked) assert.deepEqual(restoreAv1Settings(settings).video, settings.video)
}

test('SVT plans accept every quarter CRF and every preset independently', async () => {
  for (let i = 4; i <= 252; i++) await check({ crf: i / 4 }, false)
  for (let preset = 0; preset <= 13; preset++) await check({ preset }, false)
  for (const crf of [0.75, 1.1, 63.25]) await check({ crf }, true)
  for (const preset of [-1, 2.5, 14]) await check({ preset }, true)
})

test('SVT preflight checks integer seconds, sharpness and temporal filter strength', async () => {
  for (const params of ['keyint=1.5s', 'keyint=1.0s', 'sharpness=-8', 'sharpness=8',
    'tf-strength=-1', 'tf-strength=5', 'tf-strength=9']) await check({ params }, true)
  for (const params of ['keyint=0s', 'keyint=2s', 'keyint=48', 'sharpness=-7',
    'sharpness=7', 'tf-strength=0', 'tf-strength=4']) await check({ params }, false)
})

test('SVT preflight checks the color matrices supported by the bundled 4:2:0 conversion', async () => {
  for (const bitDepth of [8, 10]) {
    for (const matrix of [1, 2, 4, 5, 6, 7, 9]) await check({ bitDepth, params: 'matrix-coefficients=' + matrix }, false)
    for (const matrix of [-1, 0, 3, 8, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 255]) {
      await check({ bitDepth, params: 'matrix-coefficients=' + matrix }, true)
    }
  }
})
