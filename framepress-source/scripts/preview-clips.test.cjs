const assert = require('node:assert/strict')
const { execFile } = require('node:child_process')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { test } = require('node:test')
const { promisify } = require('node:util')
const { randomUUID } = require('node:crypto')
const { createAv1Settings } = require('../shared/av1-settings.ts')
const { clipWindow, createEncodedPreview, createOutputComparison } = require('../electron/preview-clips.cjs')
const { createPreviewReceipts } = require('../electron/preview-receipts.cjs')
const { probeVideo } = require('../electron/ffmpeg.cjs')

const run = promisify(execFile)
const ffmpeg = process.env.FRAMEPRESS_FFMPEG || 'ffmpeg'
const ffprobe = process.env.FRAMEPRESS_FFPROBE || 'ffprobe'
const testRoot = process.env.NEONCOMPRESS_TEST_TEMP || os.tmpdir()
const playback = (file, url) => fs.writeFile(file, Buffer.from(url.slice('data:video/webm;base64,'.length), 'base64'))

test('clip positions are relative to the selected time or chapter span and are bounded', () => {
  const video = { duration: 50, chapters: [{ start: 0, end: 30 }, { start: 30, end: 50 }], audioTracks: [{}] }
  const selected = clipWindow(video, { range: 'chapters', firstChapter: 2, lastChapter: 2 }, { position: 15, length: 10, audioTrack: 1 })
  assert.deepEqual(selected, { position: 15, start: 45, duration: 5, available: 20, audioTrack: 1 })
  assert.throws(() => clipWindow(video, { range: 'time', start: 5, end: 10 }, { position: 5, length: 2 }))
  assert.throws(() => clipWindow(video, { range: 'all' }, { position: 0, length: 12 }))
  assert.throws(() => clipWindow(video, { range: 'all' }, { position: 0, length: 2, audioTrack: 2 }))
  assert.equal(clipWindow(video, { range: 'all' }, { position: 1, length: 10 }, 4).duration, 3)
})

test('captures an AV1 sample, matched audio, synchronized proxies and cancellation using real synthetic media', { timeout: 95000 }, async () => {
  const root = await fs.mkdtemp(path.join(testRoot, 'neoncompress-clip-test-'))
  try {
    const sourcePath = path.join(root, 'multi-audio.mkv')
    await run(ffmpeg, [
      '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=160x96:r=20',
      '-f', 'lavfi', '-i', 'sine=frequency=437:sample_rate=48000',
      '-f', 'lavfi', '-i', 'sine=frequency=743:sample_rate=48000',
      '-t', '4', '-map', '0:v', '-map', '1:a', '-map', '2:a', '-vf', 'setsar=4/3',
      '-c:v', 'ffv1', '-threads:v', '1', '-c:a', 'flac', sourcePath,
    ], { windowsHide: true, timeout: 20000 })
    const video = await probeVideo(sourcePath)
    assert.equal(video.audioTracks.length, 2)
    const settings = createAv1Settings()
    settings.video.preset = 12
    settings.video.bitDepth = 8
    const request = {
      settings,
      selection: { video: { range: 'time', start: 0.5, end: 3.5 }, audio: { mode: 'all' }, subtitles: { mode: 'none' } },
      runtime: { cpuPercent: 35, decoder: 'cpu' },
    }

    const progress = []
    const tempRoot = path.join(root, 'temporary')
    const result = await createEncodedPreview(video, request, { position: 0.5, length: 2, audioTrack: 2 }, {
      tempRoot, signal: new AbortController().signal,
      onProgress: (percent, details) => progress.push({ percent, phase: details.phase }),
    })
    assert.equal(result.start, 1)
    assert.equal(result.duration, 2)
    assert.equal(result.originalAudio, true)
    assert.equal(result.encodedAudio, true)
    assert.ok(progress.some(item => item.phase === 'encoding'))
    assert.equal(progress.at(-1).percent, 100)

    const original = path.join(root, 'original.webm')
    const output = path.join(root, 'encoded.webm')
    await Promise.all([playback(original, result.original), playback(output, result.encoded)])
    async function probe(file) {
      const { stdout } = await run(ffprobe, ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file], { windowsHide: true })
      const { streams, format } = JSON.parse(stdout)
      const { display_aspect_ratio: ratio = `${streams[0].width}:${streams[0].height}` } = streams[0]
      const [width, height] = ratio.split(':').map(Number)
      return { codecs: streams.map(stream => stream.codec_name), duration: Number(format.duration), start: Number(format.start_time), aspect: width / height }
    }
    const [originalProbe, outputProbe] = await Promise.all([probe(original), probe(output)])
    assert.deepEqual(originalProbe.codecs, ['vp9', 'opus'])
    assert.deepEqual(outputProbe.codecs, ['av1', 'opus'])
    assert.ok(Math.abs(originalProbe.aspect - 20 / 9) < 0.03, 'Anamorphic originals keep their display aspect ratio')
    assert.ok(Math.abs(originalProbe.duration - outputProbe.duration) < 0.15)
    assert.ok(Math.abs(originalProbe.start - outputProbe.start) < 0.15)

    const compared = await createOutputComparison(video, {
      path: output, selection: { range: 'time', start: 1, end: 3 }, duration: 2, audioIndices: [2],
    }, { position: 0.4, length: 1, audioTrack: 2 }, { tempRoot, signal: new AbortController().signal })
    assert.equal(compared.start, 1.4)
    assert.equal(compared.duration, 1)
    assert.equal(compared.originalAudio, true)
    assert.equal(compared.encodedAudio, true)
    await playback(path.join(root, 'comparison.webm'), compared.encoded)
    assert.deepEqual((await probe(path.join(root, 'comparison.webm'))).codecs, ['vp9', 'opus'])
    const controller = new AbortController()
    const pending = createEncodedPreview(video, request, { position: 0, length: 2 }, {
      tempRoot, signal: controller.signal, onProgress: () => controller.abort(),
    })
    await assert.rejects(pending, { name: 'AbortError' })
    assert.deepEqual(await fs.readdir(tempRoot), [])
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('result receipts are keyed by authorized work ID and omit persistent source data when disabled', async () => {
  const root = await fs.mkdtemp(path.join(testRoot, 'neoncompress-receipts-test-'))
  try {
    const receipts = createPreviewReceipts(root)
    const id = randomUUID()
    const other = randomUUID()
    const receipt = { source: { path: 'example-input' }, output: { path: 'example-output' }, log: { path: 'example-log' } }
    await Promise.all([receipts.save(id, receipt, false), receipts.save(other, receipt, true)])
    assert.deepEqual(await receipts.get(id), receipt)
    const reopened = createPreviewReceipts(root)
    assert.deepEqual(await reopened.get(other), receipt)
    assert.deepEqual(await reopened.get(id), { output: receipt.output, log: receipt.log })
    assert.equal(await reopened.get('../example'), undefined)
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})
