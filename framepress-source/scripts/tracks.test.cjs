const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { test } = require('node:test')
const { compressVideo, getTrackPlan, probeVideo } = require('../electron/ffmpeg.cjs')
const { discoverVideos, normalizeLanguage } = require('../electron/selection.cjs')
const { readDvd } = require('../electron/dvd.cjs')

const ffmpeg = process.env.FRAMEPRESS_FFMPEG || 'ffmpeg'
const ffprobe = process.env.FRAMEPRESS_FFPROBE || 'ffprobe'
const temporary = process.env.NEONCOMPRESS_TEST_ROOT || os.tmpdir()

function command(program, args) {
  const result = spawnSync(program, args, { windowsHide: true, encoding: 'utf8', timeout: 30000 })
  assert.equal(result.status, 0, String(result.stderr || result.error))
  return { stdout: result.stdout, stderr: result.stderr }
}

function inspect(file) {
  return JSON.parse(command(ffprobe, ['-v', 'error', '-show_streams', '-show_chapters', '-of', 'json', file]).stdout)
}

async function setup(prefix) {
  const folder = await fs.mkdtemp(path.join(temporary, prefix))
  const output = path.join(folder, 'output')
  const file = path.join(folder, 'synthetic.mkv')
  await fs.mkdir(output)
  return { folder, output, file }
}

function requested(name, {
  format = 'mkv', chapterNames, audio = { mode: 'all' }, subtitles = { mode: 'none' },
  tracks = [], mode = 'crf', size, lastAudioIndices, allow = false,
} = {}) {
  return {
    settings: {
      container: { format, chapters: Boolean(chapterNames), chapterNames },
      video: { mode, size, crf: 38, preset: 11, bitDepth: 8, fps: 'source', fpsMode: 'vfr', tune: 'auto',
        level: 'auto', profile: 'auto', params: 'lp=1' },
      audio: { tracks, fallback: 'aac' },
    },
    selection: { destination: { template: name }, video: { range: 'all' }, audio, subtitles },
    allowTrackOmissions: allow,
    lastAudioIndices,
    runtime: { priority: 'low' },
  }
}

function encode(video, output, settings, options = {}) {
  return compressVideo(video, output, settings, {
    signal: AbortSignal.timeout(90000), onProgress() {}, onSaving() {}, ...options,
  })
}

test('preflight protects audio selection and exports each chosen duplicate, with optional DRC and normalization', async () => {
  const { folder, output, file } = await setup('neoncompress-120-audio-')
  const metadata = path.join(folder, 'chapters.ini')
  const attachment = path.join(folder, 'verification.txt')
  await fs.writeFile(metadata, ';FFMETADATA1\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=750\nEND=1800\ntitle=First\n' +
    '[CHAPTER]\nTIMEBASE=1/1000\nSTART=2100\nEND=3000\ntitle=Second\n')
  await fs.writeFile(attachment, 'Preserve this synthetic attachment\n')
  command(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=160x96:r=24:d=3',
    '-f', 'lavfi', '-i', 'aevalsrc=0.8*sin(2*PI*440*t):s=48000:d=3',
    '-f', 'lavfi', '-i', 'sine=frequency=663:sample_rate=48000:duration=3',
    '-f', 'lavfi', '-i', 'sine=frequency=997:sample_rate=48000:duration=3',
    '-f', 'ffmetadata', '-i', metadata, '-map', '0:v:0', '-map', '1:a:0', '-map', '2:a:0', '-map', '3:a:0',
    '-map_chapters', '4', '-c:v', 'ffv1', '-threads:v', '1', '-c:a', 'aac', '-attach', attachment,
    '-metadata:s:t:0', 'filename=verification.txt', '-metadata:s:t:0', 'mimetype=text/plain',
    '-metadata:s:a:0', 'language=eng', '-metadata:s:a:1', 'language=eng', '-metadata:s:a:2', 'language=tgl', file])
  const video = await probeVideo(file, { deferThumbnail: true })
  assert.equal(video.thumbnail, undefined)
  assert.equal(normalizeLanguage('tl-PH'), 'tgl')
  assert.deepEqual((await getTrackPlan(video, requested('first-language', {
    audio: { mode: 'language', languages: 'eng,tl', languageMatches: 'first' },
  }))).tracks.audio.map(track => track.sourceIndex), [1, 3])
  assert.deepEqual((await getTrackPlan(video, requested('all-language', {
    audio: { mode: 'language', languages: 'eng,tl', languageMatches: 'all' },
  }))).tracks.audio.map(track => track.sourceIndex), [1, 2, 3])

  for (const [label, audio, lastAudioIndices] of [
    ['unknown-language', { mode: 'language', languages: 'deu' }],
    ['partial-language', { mode: 'language', languages: 'eng,deu' }],
    ['missing-index', { mode: 'index', indices: '99' }],
    ['partial-index', { mode: 'index', indices: '2,99' }],
    ['missing-last', { mode: 'last' }, [99]],
    ['partial-last', { mode: 'last' }, [2, 99]],
  ]) {
    const request = requested(label, { audio, lastAudioIndices })
    const plan = await getTrackPlan(video, request)
    assert.equal(plan.omitsTracks, true, label)
    assert(plan.tracks.audio.some(track => track.action === 'omit'), label)
    await assert.rejects(encode(video, output, request), /omitiría pistas/)
  }
  assert.deepEqual(await fs.readdir(output), [])
  const accepted = await encode(video, output, requested('accepted', { audio: { mode: 'last' }, lastAudioIndices: [3, 99], allow: true }))
  assert.equal(accepted.verification.safeToRecycle, false)
  assert.deepEqual(accepted.audioIndices, [3])
  assert.equal((await getTrackPlan(video, requested('silent-explicit', { audio: { mode: 'none' } }))).omitsTracks, false)

  const processed = requested('processed', {
    audio: { mode: 'index', indices: '1' },
    tracks: [
      { source: 0, codec: 'copy', name: 'Original' },
      { source: 0, codec: 'aac', name: 'Compressed', drc: 4 },
      { source: 0, codec: 'aac', name: 'Normalized', normalizeLufs: -19 },
    ],
    chapterNames: ['Custom one', 'Custom two'],
  })
  const plan = await getTrackPlan(video, processed)
  assert.deepEqual(plan.tracks.audio.map(track => [track.sourceIndex, track.outputIndex, track.action]), [
    [1, 1, 'copy'], [1, 2, 'encode'], [1, 3, 'encode'],
  ])
  assert.equal(plan.tracks.attachments[0].action, 'copy')
  const complete = await encode(video, output, processed)
  const { streams, chapters } = inspect(complete.path)
  assert.equal(complete.verification.attachments, 1)
  assert.equal(streams.find(stream => stream.codec_type === 'attachment').tags.filename, 'verification.txt')
  assert.deepEqual(chapters.map(chapter => chapter.tags.title), ['Custom one', 'Custom two'])
  assert.deepEqual(streams.filter(stream => stream.codec_type === 'audio').map(stream => stream.tags.title), ['Original', 'Compressed', 'Normalized'])
  const peaks = [0, 1, 2].map(index => {
    const { stderr } = command(ffmpeg, ['-nostdin', '-i', complete.path, '-map', `0:a:${index}`, '-af', 'volumedetect', '-f', 'null', '-'])
    return Number(/mean_volume: ([-\d.]+) dB/.exec(stderr)?.[1])
  })
  assert(peaks[1] < peaks[0] - 4, String(peaks))
  assert(peaks[2] < peaks[0] - 6, String(peaks))
  const mp4 = requested('bad-chapters', { format: 'mp4', chapterNames: ['Custom one'] })
  const mp4Plan = await getTrackPlan(video, mp4)
  assert.equal(mp4Plan.blocked, true)
  assert.equal(mp4Plan.omitsTracks, true)
  assert.equal(mp4Plan.tracks.attachments[0].action, 'omit')
  await assert.rejects(encode(video, output, mp4), /capítulos discontinuos/)
})

test('external charset, offset, SDH and early MP4 validation preserve subtitle intent', async () => {
  const { folder, output, file } = await setup('neoncompress-120-subs-')
  command(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=160x96:r=24:d=3',
    '-c:v', 'ffv1', '-threads:v', '1', file])
  const video = await probeVideo(file, { deferThumbnail: true })
  const sidecar = path.join(folder, 'synthetic.fr.sdh.srt')
  await fs.writeFile(sidecar, Buffer.from('1\n00:00:00,500 --> 00:00:01,350\nAndré\n', 'latin1'))
  const legacy = requested('shifted', {
    subtitles: { mode: 'all', external: true, encoding: 'windows-1252', offsetMs: 275 },
  })
  const plan = await getTrackPlan(video, legacy)
  assert.equal(plan.tracks.subtitles[0].external, true)
  assert.deepEqual(plan.tracks.subtitles[0].flags, ['hearing_impaired'])
  const result = await encode(video, output, legacy)
  assert.equal(inspect(result.path).streams.find(stream => stream.codec_type === 'subtitle').disposition.hearing_impaired, 1)
  const srt = command(ffmpeg, ['-v', 'error', '-i', result.path, '-map', '0:s:0', '-c:s', 'srt', '-f', 'srt', 'pipe:1']).stdout
  assert.match(srt, /00:00:00,775 --> 00:00:01,625/)
  assert.match(srt, /André/)
  const rejected = requested('wrong-manual-encoding', { subtitles: { mode: 'all', external: true, encoding: 'utf-8' } })
  assert.equal((await getTrackPlan(video, rejected)).blocked, true)
  await assert.rejects(encode(video, output, rejected), /Selecciona la codificación/)
  await fs.writeFile(sidecar, '1\n00:00:00,300 --> 00:00:01,900\nOne\n\n2\n00:00:00,800 --> 00:00:02,200\nTwo\n', 'utf8')
  const overlap = requested('overlap', { format: 'mp4', subtitles: { mode: 'all', external: true } })
  assert.equal((await getTrackPlan(video, overlap)).blocked, true)
  await assert.rejects(encode(video, output, overlap), /subtítulos superpuestos/)
  assert.deepEqual(await fs.readdir(output), ['shifted.mkv'])
})

test('target size reserves real packet bytes for copied audio when bitrate metadata is absent', async () => {
  const { file, output } = await setup('neoncompress-120-budget-')
  command(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=160x96:r=24:d=3',
    '-f', 'lavfi', '-i', 'anoisesrc=color=white:sample_rate=48000:seed=9:d=3',
    '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'ffv1', '-threads:v', '1', '-c:a', 'flac', '-sample_fmt', 's16', file])
  const video = await probeVideo(file, { deferThumbnail: true })
  assert.equal(video.audioTracks[0].bitrate, 0)
  const packetBytes = command(ffprobe, ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'packet=size',
    '-of', 'csv=p=0', file]).stdout.trim().split(/\s+/).reduce((sum, size) => sum + Number(size), 0)
  assert(packetBytes > 0.1 * 1_000_000)
  const insufficient = requested('insufficient', { mode: 'size', size: 0.10 })
  await assert.rejects(encode(video, output, insufficient), /El tamaño objetivo es insuficiente/)
  assert.deepEqual(await fs.readdir(output), [])
  const feasible = requested('feasible', { mode: 'size', size: 0.85 })
  const result = await encode(video, output, feasible)
  assert.equal(inspect(result.path).streams.find(stream => stream.codec_type === 'audio').codec_name, 'flac')
  assert.equal(result.verification.safeToRecycle, true)
})

test('MP4 technical handlers are not titles and do not block MKV exports', async () => {
  const { folder, output } = await setup('neoncompress-121-handler-')
  const src = path.join(folder, 'handler.mp4')
  const handler = 'ISO Media file produced by Google Inc.'
  command(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=160x96:r=60:d=2',
    '-f', 'lavfi', '-i', 'sine=frequency=541:sample_rate=48000:duration=2',
    '-map', '0:v', '-map', '1:a', '-c:v', 'libx264', '-preset', 'ultrafast', '-threads', '1',
    '-c:a', 'aac', '-metadata:s:a:0', 'language=und', '-metadata:s:a:0', 'handler_name=' + handler,
    '-disposition:a:0', 'default', src])
  const original = await fs.readFile(src)
  assert.equal(inspect(src).streams[1].tags.handler_name, handler)
  const video = await probeVideo(src, { deferThumbnail: true })
  assert.equal(video.audioTracks[0].title, undefined)
  for (const codec of ['copy', 'aac', 'opus']) {
    const req = requested(codec, { tracks: [{ source: 0, codec }] })
    const plan = await getTrackPlan(video, req)
    assert.equal(plan.tracks.audio[0].name, undefined)
    assert.equal(plan.omitsTracks, false)
    const result = await encode(video, output, req)
    assert.equal(result.verification.verified, true)
    assert.equal(result.verification.audioTracks, 1)
    const audio = inspect(result.path).streams.find(s => s.codec_type === 'audio')
    assert.equal(audio.disposition.default, 1)
    assert.equal(audio.tags?.title, undefined)
    assert.equal(audio.codec_name, codec === 'copy' ? 'aac' : codec)
  }
  assert.deepEqual(await fs.readFile(src), original)
})

test('real MP4 audio and subtitle names survive remuxing, renaming and metadata opt-out', async () => {
  const { folder, output } = await setup('neoncompress-121-named-')
  const src = path.join(folder, 'named.mp4')
  const srt = path.join(folder, 'test.srt')
  await fs.writeFile(srt, '1\n00:00:00,300 --> 00:00:01,600\nPrueba\n\n')
  command(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=160x96:r=24:d=2',
    '-f', 'lavfi', '-i', 'sine=frequency=660:sample_rate=48000:duration=2', '-i', srt,
    '-map', '0:v', '-map', '1:a', '-map', '2:s', '-c:v', 'libx264', '-preset', 'ultrafast', '-threads', '1',
    '-c:a', 'aac', '-c:s', 'mov_text', '-metadata:s:a:0', 'handler_name=Audio español',
    '-metadata:s:s:0', 'handler_name=Subtítulos CC', src])
  const video = await probeVideo(src, { deferThumbnail: true })
  assert.equal(video.audioTracks[0].title, 'Audio español')
  assert.equal(video.subtitleTracks[0].title, 'Subtítulos CC')
  for (const format of ['mkv', 'mp4', 'webm']) {
    const req = requested('named-' + format, { format, subtitles: { mode: 'all' } })
    req.runtime.keepPartial = true
    const result = await encode(video, output, req)
    const actual = inspect(result.path).streams.filter(s => ['audio', 'subtitle'].includes(s.codec_type))
    assert.deepEqual(actual.map(s => s.tags?.[format === 'mp4' ? 'handler_name' : 'title']), ['Audio español', 'Subtítulos CC'])
    assert.equal(result.verification.verified, true)
  }
  for (const rename of [false, true]) {
    const name = rename ? 'Nombre manual' : undefined
    const req = requested(rename ? 'override' : 'no-tags', { tracks: [{ source: 0, codec: 'aac', name }],
      subtitles: { mode: 'all', names: name } })
    req.selection.metadata = false
    const plan = await getTrackPlan(video, req)
    assert.equal(plan.tracks.audio[0].name, name)
    assert.equal(plan.tracks.subtitles[0].name, name)
    const result = await encode(video, output, req)
    assert.deepEqual(inspect(result.path).streams.slice(1).map(s => s.tags?.title), [name, name])
  }
})

test('authorized synthetic DVD discovery returns one canonical origin and supports cancellation', {
  skip: !process.env.NEONCOMPRESS_TEST_DVD,
}, async () => {
  const folder = process.env.NEONCOMPRESS_TEST_DVD
  const { titles, marker } = await readDvd(folder)
  const [discovered] = await discoverVideos([folder])
  assert.equal(discovered.dvd, path.dirname(marker))
  assert.equal(discovered.path, discovered.dvd)
  const deduplicated = await discoverVideos([folder, titles[0].ranges[0].file])
  assert.equal(deduplicated.length, 1)
  assert.equal(deduplicated[0].dvd, discovered.dvd)
  const signal = AbortSignal.abort()
  await assert.rejects(discoverVideos([folder], {}, { signal }), { name: 'AbortError' })
  await assert.rejects(readDvd(folder, { signal }), { name: 'AbortError' })
  await assert.rejects(probeVideo(marker, { dvd: titles[0], signal }), { name: 'AbortError' })
})
