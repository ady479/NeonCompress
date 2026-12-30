const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { test } = require('node:test')

const verification = require('../electron/verify.cjs')
const verifyStaged = verification.verifyOutput
let sabotage
// Exercise the real staging failure path while leaving the production API
// closed to injection of a verifier or a source path.
verification.verifyOutput = async (file, expected, options) => {
  if (sabotage) await sabotage(file)
  return verifyStaged(file, expected, options)
}
const { compressVideo, probeVideo, getTrackPlan } = require('../electron/ffmpeg.cjs')
const { readDvd } = require('../electron/dvd.cjs')

const ffmpeg = process.env.FRAMEPRESS_FFMPEG || 'ffmpeg'
const ffprobe = process.env.FRAMEPRESS_FFPROBE || 'ffprobe'
const root = process.env.NEONCOMPRESS_TEST_ROOT || os.tmpdir()

function ffmpegRun(args, cwd) {
  const command = spawnSync(ffmpeg, ['-v', 'error', '-nostdin', ...args], { cwd, windowsHide: true, encoding: 'utf8' })
  assert.equal(command.status, 0, String(command.stderr || command.error))
}

async function digest(file) {
  return createHash('sha256').update(await fs.readFile(file)).digest('hex')
}

const subtitle = (start, end, text) => `1\n00:00:${start} --> 00:00:${end}\n${text}\n`

async function fixture(folder) {
  const source = path.join(folder, 'reference.mkv')
  await Promise.all([
    fs.writeFile(path.join(folder, 'embedded.srt'), subtitle('00,700', '01,800', 'Original EN')),
    fs.writeFile(path.join(folder, 'reference.es.forced.srt'), subtitle('01,100', '02,800', 'Externo ES')),
    fs.writeFile(path.join(folder, 'chapters.ini'),
      ';FFMETADATA1\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=2000\ntitle=Inicio\n' +
      '[CHAPTER]\nTIMEBASE=1/1000\nSTART=2000\nEND=4000\ntitle=Final\n'),
  ])
  ffmpegRun([
    '-f', 'lavfi', '-i', 'testsrc2=s=160x96:r=12:d=4',
    '-itsoffset', '0.14', '-f', 'lavfi', '-i', 'sine=frequency=441:sample_rate=48000:duration=3.7',
    '-itsoffset', '0.28', '-f', 'lavfi', '-i', 'sine=frequency=663:sample_rate=48000:duration=3.5',
    '-i', 'embedded.srt', '-f', 'ffmetadata', '-i', 'chapters.ini',
    '-map', '0:v:0', '-map', '1:a:0', '-map', '2:a:0', '-map', '3:s:0', '-map_chapters', '4',
    '-c:v', 'ffv1', '-threads:v', '1', '-c:a:0', 'aac', '-c:a:1', 'flac', '-c:s', 'srt',
    '-metadata:s:a:0', 'language=eng', '-metadata:s:a:0', 'title=Primary',
    '-metadata:s:a:1', 'language=fra', '-metadata:s:a:1', 'title=Commentary',
    '-metadata:s:s:0', 'language=eng', '-metadata:s:s:0', 'title=Embedded EN',
    '-disposition:a:0', 'default', '-disposition:a:1', 'comment', '-disposition:s:0', 'default', source,
  ], folder)
  return source
}

function request(name, { format = 'mkv', range = { range: 'all' }, burn = 'none', dvd = false } = {}) {
  return {
    settings: {
      container: { format, chapters: true, fastStart: true },
      video: { mode: 'crf', crf: 38, preset: 11, bitDepth: 8, fps: 'source', fpsMode: 'vfr',
        tune: 'auto', level: 'auto', profile: 'auto', params: 'lp=1' },
      audio: { tracks: [], fallback: 'aac' },
    },
    selection: {
      destination: { template: name, single: 'overwrite', batch: 'overwrite' },
      video: range, audio: dvd ? { mode: 'all' } : { mode: 'index', indices: '2,1' },
      subtitles: dvd ? { mode: 'all' } : { mode: 'all', external: true, burn },
    },
    runtime: { priority: 'low' },
  }
}

async function compress(video, folder, settings, overrides = {}) {
  return compressVideo(video, folder, settings, {
    signal: AbortSignal.timeout(60000), onProgress() {}, onSaving() {}, ...overrides,
  })
}

test('verification stages real exports, checks track order, timed text, chapters and trimmed FLAC samples', async () => {
  const folder = await fs.mkdtemp(path.join(root, 'neoncompress-verify-'))
  const output = path.join(folder, 'output')
  await fs.mkdir(output)
  const source = await fixture(folder)
  const before = await digest(source)
  const video = await probeVideo(source)

  const stages = []
  const full = await compress(video, output, request('full'), {
    control: { checkpoint() {}, track() {}, stageProgress(frames) { stages.push(frames) } },
  })
  assert.equal(full.verification.mode, 'full')
  assert.equal(full.verification.verified, true)
  assert.equal(full.verification.safeToRecycle, true)
  assert.equal(full.verification.videoFrames, 48)
  assert.equal(stages.at(-1), 48)
  assert(stages.every((count, index) => !index || count > stages[index - 1]))
  assert.deepEqual([full.verification.width, full.verification.height], [160, 96])
  assert.deepEqual(full.audioIndices, [2, 1])
  assert.deepEqual([full.verification.audioTracks, full.verification.subtitleContents, full.verification.chapters], [2, 2, 2])

  const range = { range: 'time', start: 0.213, end: 2.867 }
  const trimmed = await compress(video, output, request('trimmed', { range }))
  assert.equal(trimmed.verification.safeToRecycle, true)
  assert.equal(trimmed.verification.losslessAudioTracks, 1)
  assert.equal(trimmed.verification.subtitleContents, 2)
  assert.equal(trimmed.verification.chapters, 2)

  const mp4 = await compress(video, output, request('compatible.mp4', { format: 'mp4' }))
  assert.equal(mp4.verification.audioTracks, 2)
  assert.equal(mp4.verification.subtitleContents, 2)
  const webmRequest = request('compatible.webm', { format: 'webm' })
  webmRequest.settings.container.chapters = false
  // WebM cannot retain the "comment" disposition on the second source.
  const review = await getTrackPlan(video, webmRequest)
  assert.deepEqual(review.tracks.audio[0].droppedFlags, ['comment'])
  assert.equal(review.omitsTracks, true)
  await assert.rejects(compress(video, output, webmRequest), /Confirma/)
  webmRequest.allowTrackOmissions = true
  webmRequest.reviewedPlan = review.planId
  const webm = await compress(video, output, webmRequest)
  assert.equal(webm.verification.safeToRecycle, false)
  assert.equal(webm.verification.audioTracks, 2)
  assert.equal(webm.verification.subtitleContents, 2)

  const burned = await compress(video, output, request('burned', { range, burn: 'first' }))
  assert.equal(burned.verification.subtitleTracks, 1)
  assert.equal(burned.verification.safeToRecycle, false)
  assert(burned.warnings.some(warning => warning.includes('subtítulo incrustado')))

  const existing = full.path
  const originalDestination = await digest(existing)
  let saving = false
  sabotage = file => fs.truncate(file, 64)
  try {
    await assert.rejects(compress(video, output, request('full'), {
      onSaving() { saving = true },
    }), error => error.code === 'OUTPUT_VERIFICATION_FAILED')
  } finally {
    sabotage = undefined
  }
  assert.equal(saving, false)
  assert.equal(await digest(existing), originalDestination)
  assert.equal(await digest(source), before)
  assert((await fs.readdir(output)).every(name => !name.startsWith('.NeonCompress-')))
})

function replaceWithRemux(args) {
  return async file => {
    const staged = path.join(path.dirname(file), 'altered.mkv')
    ffmpegRun([...args(file), staged], path.dirname(file))
    await fs.rm(file)
    await fs.rename(staged, file)
  }
}

test('verification rejects wrong streams, timing, chapter metadata, subtitle cues and FLAC samples', async () => {
  const folder = await fs.mkdtemp(path.join(root, 'neoncompress-verify-negative-'))
  const output = path.join(folder, 'output')
  await fs.mkdir(output)
  const source = await fixture(folder)
  const original = await digest(source)
  const changedText = path.join(folder, 'unexpected.srt')
  await fs.writeFile(changedText, subtitle('00,700', '01,800', 'WRONG TEXT'))
  const video = await probeVideo(source)
  const range = { range: 'time', start: 0.213, end: 2.867 }
  const failures = [
    ['wrong resolution', undefined, file => [
      '-i', file, '-map', '0', '-c', 'copy', '-c:v', 'libsvtav1', '-svtav1-params', 'lp=1', '-preset', '11', '-vf', 'scale=128:80',
    ], /formato distinto/],
    ['missing middle frame', undefined, file => [
      '-i', file, '-map', '0', '-c', 'copy', '-c:v', 'libsvtav1', '-svtav1-params', 'lp=1', '-preset', '11',
      '-vf', 'select=not(eq(n\\,9))', '-fps_mode:v', 'vfr',
    ], /decodificar por completo/],
    ['wrong language', undefined, file => ['-i', file, '-map', '0', '-c', 'copy', '-metadata:s:a:0', 'language=eng'], /pistas distintas/],
    ['wrong order', undefined, file => [
      '-i', file, '-map', '0:v:0', '-map', '0:a:1', '-map', '0:a:0', '-map', '0:s', '-c', 'copy',
    ], /pistas distintas/],
    ['wrong flags', undefined, file => [
      '-i', file, '-map', '0', '-c', 'copy', '-disposition:a:0', 'default', '-disposition:a:1', '0',
    ], /pistas distintas/],
    ['wrong duration', range, file => ['-i', file, '-map', '0', '-c', 'copy', '-t', '1.8'], /duración distinta/],
    ['missing chapters', undefined, file => ['-i', file, '-map', '0', '-c', 'copy', '-map_chapters', '-1'], /capítulos previstos/],
    ['wrong offset', undefined, file => [
      '-i', file, '-itsoffset', '0.5', '-i', file, '-map', '0:v:0', '-map', '1:a:0', '-map', '0:a:1', '-map', '0:s', '-c', 'copy',
    ], /sincronización prevista/],
    ['wrong cue', undefined, file => [
      '-i', file, '-i', changedText, '-map', '0:v:0', '-map', '0:a', '-map', '1:s:0', '-map', '0:s:1',
      '-c', 'copy', '-metadata:s:s:0', 'language=eng', '-metadata:s:s:0', 'title=Embedded EN', '-disposition:s:0', 'default',
    ], /subtítulos no coincide/],
    ['wrong FLAC samples', range, file => [
      '-i', file, '-map', '0', '-c', 'copy', '-c:a:0', 'flac', '-filter:a:0', 'volume=0.99', '-sample_fmt:a:0', 's16',
    ], /FLAC recortado no coincide/],
  ]
  for (const [label, selectedRange, edit, message] of failures) {
    sabotage = replaceWithRemux(edit)
    try {
      await assert.rejects(compress(video, output, request(label, { range: selectedRange })), error => {
        assert.equal(error.code, 'OUTPUT_VERIFICATION_FAILED', label)
        assert.match(error.message, message, label + ': ' + error.verificationDetail)
        return true
      })
    } finally {
      sabotage = undefined
    }
  }
  assert.equal(await digest(source), original)
  assert.deepEqual(await fs.readdir(output), [])
})

test('a genuinely altered title still fails verification and only opt-in keeps the unverified copy', async () => {
  const folder = await fs.mkdtemp(path.join(root, 'neoncompress-121-verification-'))
  const output = path.join(folder, 'output')
  await fs.mkdir(output)
  const source = await fixture(folder)
  const original = await digest(source)
  const video = await probeVideo(source)
  const target = path.join(output, 'mismatch.mkv')
  await fs.writeFile(target, 'Previous output')
  const existing = await digest(target)
  for (const keepPartial of [false, true]) {
    const req = request('mismatch')
    req.runtime.keepPartial = keepPartial
    sabotage = replaceWithRemux(file => ['-i', file, '-map', '0', '-c', 'copy',
      '-metadata:s:a:0', 'title=Altered', '-metadata:s:a:0', 'HANDLER_NAME=Commentary'])
    try {
      await assert.rejects(compress(video, output, req), error => {
        assert.equal(error.code, 'OUTPUT_VERIFICATION_FAILED')
        assert.match(error.message, /título de la pista de audio 1/)
        assert.match(error.verificationDetail, /unexpected track title/)
        assert.equal(error.partialPath, keepPartial ? path.join(output, 'mismatch.part.mkv') : undefined)
        return true
      })
    } finally { sabotage = undefined }
    assert.equal(await digest(source), original)
    assert.equal(await digest(target), existing)
    assert.deepEqual((await fs.readdir(output)).sort(), keepPartial ? ['mismatch.mkv', 'mismatch.part.mkv'] : ['mismatch.mkv'])
  }
})

test('staged verification reads the authorized synthetic DVD title', {
  skip: !process.env.NEONCOMPRESS_TEST_DVD,
}, async () => {
  const folder = await fs.mkdtemp(path.join(root, 'neoncompress-verify-dvd-'))
  const { titles, marker } = await readDvd(process.env.NEONCOMPRESS_TEST_DVD)
  const dvd = titles[0]
  assert(dvd)
  const video = await probeVideo(marker, { dvd })
  const result = await compress({ ...video, dvd }, folder, request('dvd', { dvd: true }))
  assert.equal(result.verification.verified, true)
  assert.equal(result.verification.chapters, video.chapters.length)
  const output = spawnSync(ffprobe, ['-v', 'error', '-show_streams', result.path], { encoding: 'utf8', windowsHide: true })
  assert.equal(output.status, 0, output.stderr)
  assert.match(output.stdout, /codec_name=av1/)
})
