const { test, before, after } = require('node:test')
const assert = require('node:assert/strict')
const { promisify } = require('node:util')
const { execFile } = require('node:child_process')
const fs = require('node:fs/promises')
const path = require('node:path')
const { compareQuality } = require('../electron/quality.cjs')
const { mediaInputArgs } = require('../electron/dvd.cjs')
const { probeVideo, compressVideo } = require('../electron/ffmpeg.cjs')

const run = promisify(execFile)
const ffmpeg = process.env.FRAMEPRESS_FFMPEG || 'ffmpeg'
const root = path.resolve(__dirname, '../..')
const video = {}
let cwd

async function generate(name, args) {
  const file = path.join(cwd, name + '.mkv')
  await run(ffmpeg, ['-hide_banner', '-nostdin', '-loglevel', 'error', '-n', ...args, file],
    { cwd, windowsHide: true, timeout: 30000 })
  return file
}

function compare(file, overrides = {}) {
  const log = []
  return compareQuality({
    video, cwd, file, segment: { start: 0 }, settings: { video: { bitDepth: 8 } },
    plan: { filterChain: [] }, log: line => log.push(line), ...overrides,
  }).then(result => {
    if (result.ssim == null && !overrides.expectWarning) assert.fail(log.join('\n'))
    return result
  })
}

before(async () => {
  cwd = await fs.mkdtemp(path.join(root, 'quality-test-'))
  video.path = await generate('vídeo de prueba [1]', [
    '-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=20:d=2', '-c:v', 'ffv1',
  ])
})

after(async () => {
  if (cwd && path.dirname(cwd) === root && path.basename(cwd).startsWith('quality-test-')) {
    await fs.rm(cwd, { force: true, recursive: true })
  }
})

test('real scores for identical frames and lossy AV1, tracking exactly one child per job', async () => {
  let checkpoints = 0
  let workers = 0
  const updates = []
  const control = {
    async checkpoint() { checkpoints++ },
    track(child) {
      workers++
      assert.ok(child.pid)
      // Async VMAF workers queue decoded pictures on long clips.
      assert.ok(child.spawnargs.some(arg => arg.includes('libvmaf=n_threads=0:')))
    },
    stageProgress(frames) { updates.push(frames) },
  }
  const exact = await compare(video.path, { control })
  assert.equal(exact.frames, 40)
  assert.equal(exact.ssim, 1)
  assert.ok(exact.vmaf > 90 && exact.vmaf <= 100)
  assert.equal(exact.warning, undefined)
  assert.ok(updates.length > 0 && updates.every((count, i) => count > (updates[i - 1] ?? 0) && count <= 40))
  assert.equal(updates.at(-1), exact.frames)
  const file = await generate('AV1', [
    '-i', video.path, '-pix_fmt', 'yuv420p10le', '-c:v', 'libsvtav1', '-preset', '10', '-crf', '60',
  ])
  const lossy = await compare(file, { control, settings: { video: { bitDepth: 10 } } })
  assert.equal(lossy.frames, 40)
  assert.ok(lossy.ssim < exact.ssim && lossy.vmaf < exact.vmaf)
  assert.equal(checkpoints, 2)
  assert.equal(workers, 2)
})

test('output-side trim after filtering aligns exact cropped and rescaled 10-bit frames', async () => {
  const filterChain = ['hflip', 'crop=280:150:10:14:exact=1', 'scale=224:120:flags=lanczos', 'setsar=1']
  const file = await generate('recorte', [
    '-i', video.path, '-vf', filterChain.join(','), '-c:v', 'ffv1', '-pix_fmt', 'yuv420p10le',
    '-ss', '0.625', '-t', '0.8', '-fps_mode', 'vfr',
  ])
  const exact = await compare(file, {
    plan: { filterChain }, segment: { args: ['-ss', '0.625', '-t', '0.8'] }, settings: { video: { bitDepth: 10 } },
  })
  // The cut starts between two frames. The encoder can omit the last frame
  // when its rounded timestamp is exactly the end of the segment.
  const { stdout } = await run(ffmpeg, ['-loglevel', 'error', '-i', file, '-f', 'framecrc', '-'], { windowsHide: true })
  assert.equal(exact.frames, stdout.match(/^0,/gm).length)
  assert.equal(exact.ssim, 1)
  assert.ok(exact.vmaf > 90)
})

test('timestamp sync preserves irregularly spaced VFR frames with a shifted start', async () => {
  const filterChain = ['select=not(mod(n\\,2))+not(mod(n\\,5))']
  const file = await generate('VFR', [
    '-i', video.path, '-vf', filterChain.join(','), '-c:v', 'ffv1', '-fps_mode', 'vfr', '-output_ts_offset', '0.65',
  ])
  const score = await compare(file, { plan: { filterChain } })
  assert.equal(score.frames, 24)
  assert.equal(score.ssim, 1)
})

test('CFR sync reproduces the encoder’s dropped and repeated frames', async () => {
  for (const rate of ['10', '24000/1001', '50']) {
    const input = ['-r:v', rate, '-fps_mode:v', 'cfr']
    const file = await generate('cadencia-' + rate.replace('/', '_'), ['-i', video.path, ...input, '-c:v', 'ffv1'])
    const score = await compare(file, { plan: { input, constantRate: true, filterChain: [] } })
    assert.equal(score.ssim, 1)
    assert.ok(score.vmaf > 90)
  }
})

test('24000/1001 Matroska includes the final frame and resolves burned captions in the job directory', async () => {
  const source = await generate('cadencia-fraccionaria', [
    '-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=24000/1001:d=6', '-c:v', 'ffv1',
  ])
  await fs.writeFile(path.join(cwd, 'burn.srt'), '1\n00:00:00,000 --> 00:00:03,000\nEjemplo\n')
  await run(ffmpeg, ['-loglevel', 'error', '-n', '-i', 'burn.srt', 'burn.ass'], { cwd, windowsHide: true })
  const filterChain = ['subtitles=filename=burn.ass']
  const args = ['-ss', '0.18', '-t', '4.247']
  const file = await generate('incrustado', [
    '-i', source, '-vf', filterChain.join(','), '-c:v', 'ffv1', '-fps_mode', 'vfr', ...args,
  ])
  const { stdout } = await run(ffmpeg, ['-loglevel', 'error', '-i', file, '-f', 'framecrc', '-'], { windowsHide: true })
  const expectedFrames = stdout.match(/^0,/gm).length
  const score = await compare(file, {
    video: { path: source }, segment: { args }, plan: { filterChain, format: 'mkv' }, expectedFrames,
  })
  assert.equal(score.frames, expectedFrames)
  assert.equal(score.ssim, 1)
  const withoutCaptions = await compare(file, { video: { path: source }, segment: { args }, expectedFrames })
  assert.ok(withoutCaptions.ssim < score.ssim)
})

test('a standard SDR model is not used for PQ/HLG or an HDR override', async () => {
  for (const colorTransfer of ['smpte2084', 'arib-std-b67', 'bt709']) {
    const score = await compare(video.path, {
      video: { ...video, colorTransfer },
      plan: { filterChain: [], input: colorTransfer === 'bt709' ? ['-color_trc:v', '16'] : [] },
    })
    assert.equal(score.ssim, 1)
    assert.equal(score.frames, 40)
    assert.equal(score.vmaf, undefined)
    assert.match(score.warning, /HDR/)
  }
})

test('unreadable media or dimensions that do not match return only a warning', async () => {
  const missing = await compare(path.join(cwd, 'absent.mkv'), { expectWarning: true })
  const different = await compare(video.path, { plan: { filterChain: ['scale=160:90'] }, expectWarning: true })
  const truncated = await compare(video.path, { expectedFrames: 41, expectWarning: true })
  for (const result of [missing, different, truncated]) {
    assert.deepEqual(Object.keys(result), ['warning'])
    assert.ok(result.warning)
  }
})

test('cancellation before and after spawn rejects and waits for close', async () => {
  for (const early of [true, false]) {
    const controller = new AbortController()
    let tracked = false
    let closed = false
    if (early) controller.abort()
    const control = {
      async checkpoint() {},
      track(child) {
        tracked = true
        child.once('close', () => { closed = true })
        controller.abort()
      },
    }
    await assert.rejects(compare(video.path, { signal: controller.signal, control }), { name: 'AbortError' })
    assert.equal(tracked, !early)
    assert.equal(closed, !early)
  }
})

test('a synthetic DVD title with two VOB ranges can be compared', async () => {
  const vob = path.join(cwd, 'VTS_01_1.VOB')
  await run(ffmpeg, ['-loglevel', 'error', '-n', '-i', video.path, '-target', 'pal-dvd', '-an', vob], { windowsHide: true })
  const size = (await fs.stat(vob)).size
  const split = Math.floor(size / 4096) * 2048
  const source = { dvd: { ranges: [
    { file: vob, start: 0, end: split }, { file: vob, start: split, end: size },
  ] } }
  const file = await generate('título', [
    ...mediaInputArgs(source), '-map', '0:V:0', '-c:v', 'ffv1', '-fps_mode', 'vfr', '-an',
  ])
  const score = await compare(file, { video: source })
  assert.equal(score.ssim, 1)
  assert.ok(score.frames > 0 && score.vmaf > 90)
})

test('engine analyzes a trimmed 10-bit AV1 video before saving and only on request', async () => {
  const source = await probeVideo(video.path)
  const settings = { container: { format: 'mkv', chapters: false }, video: {
    mode: 'crf', crf: 38, preset: 10, bitDepth: 10, tune: 'auto', profile: 'auto', level: 'auto',
    fps: 'source', fpsMode: 'vfr', fastDecode: false, params: '', twoPass: false,
  } }
  const selection = { video: { range: 'time', start: 0.3, end: 1.8 } }
  for (const enabled of [true, false]) {
    const output = await fs.mkdtemp(path.join(cwd, 'salida-'))
    let measured = false
    let saved = false
    const control = {
      async checkpoint() {},
      track(child) { if (child.spawnargs.includes('[quality]')) measured = true },
    }
    const result = await compressVideo(source, output, { settings, selection, runtime: { compareQuality: enabled } }, {
      signal: new AbortController().signal, control, onProgress() {},
      onSaving() { saved = true; assert.equal(measured, enabled) },
    })
    assert.ok(saved && result.size > 0 && result.verification.verified)
    if (enabled) {
      assert.equal(result.quality.frames, result.verification.videoFrames)
      assert.equal(result.quality.frames, 30)
      assert.ok(result.quality.ssim > 0 && result.quality.vmaf > 0)
    } else assert.equal(result.quality, undefined)
  }
})
