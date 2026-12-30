const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { test } = require('node:test')

const verification = require('../electron/verify.cjs')
const verify = verification.verifyOutput
let plan
let replacement
// Observe the exact contract used by an ordinary export. The only modified
// files are made from the synthetic fixture in this isolated test directory.
verification.verifyOutput = async (file, expected, options) => {
  plan = structuredClone(expected)
  if (replacement) await fs.copyFile(replacement, file)
  return verify(file, expected, options)
}
const { probeVideo, compressVideo } = require('../electron/ffmpeg.cjs')
const { selectAudio, planSubtitles } = require('../electron/selection.cjs')
const { pictureFilters } = require('../electron/media-options.cjs')
const ffmpeg = process.env.FRAMEPRESS_FFMPEG || 'ffmpeg'
const ffprobe = process.env.FRAMEPRESS_FFPROBE || 'ffprobe'
const probeCwd = path.basename(ffprobe) === 'NeonCompress.exe' ? path.dirname(ffmpeg) : undefined
const root = process.env.NEONCOMPRESS_TEST_ROOT || os.tmpdir()

function generate(folder, args) {
  const cmd = spawnSync(ffmpeg, ['-v', 'error', '-nostdin', '-n', ...args],
    { timeout: 60000, cwd: folder, windowsHide: true, encoding: 'utf8' })
  assert.equal(cmd.status, 0, String(cmd.stderr || cmd.error))
}

async function hash(file) {
  return createHash('sha256').update(await fs.readFile(file)).digest('hex')
}

function request({ tracks = [], bitDepth = 8, range = { range: 'all' } } = {}) {
  return {
    settings: {
      container: { format: 'mkv', chapters: true },
      video: { mode: 'crf', crf: 30, preset: 11, bitDepth, fps: 'source', fpsMode: 'vfr',
        tune: 'auto', level: 'auto', profile: 'auto', params: 'lp=1' },
      audio: { tracks, fallback: 'aac' },
    },
    selection: { destination: { template: 'output', single: 'overwrite' }, video: range,
      audio: { mode: 'all' }, subtitles: { mode: 'all' } },
    runtime: { priority: 'low' },
  }
}

test('Windows line breaks delimit track names once, with blank names left in place', async () => {
  const names = 'España\r\nJapón\r\n\r\nInglés'
  const video = { subtitleTracks: Array.from({ length: 4 }, (_, index) => ({ index, codec: 'subrip' })) }
  const expected = ['España', 'Japón', '', 'Inglés']
  assert.deepEqual(selectAudio(video, { mode: 'rules', names }).names, expected)
  const { tracks } = await planSubtitles(video, { mode: 'all', names })
  assert.deepEqual(tracks.map(track => track.name), expected)
})

test('expected pixel aspect ratio follows anamorphic scaling, rotation and padding', async () => {
  const video = { width: 720, height: 576, sampleAspectRatio: '16:15' }
  const dimensions = {}
  await pictureFilters(video, { anamorphic: true, sizeMode: 'manual', width: 640, height: 480,
    paddingMode: 'manual', padding: { left: 16, right: 16, top: 0, bottom: 0 } }, {}, { dimensions })
  assert.deepEqual(dimensions, { width: 672, height: 480, sar: 1 })
  await pictureFilters(video, { anamorphic: true, rotation: 90 }, {}, { dimensions })
  assert.equal(dimensions.sar, 15 / 16)
  await pictureFilters(video, { anamorphic: false }, {}, { dimensions })
  assert.equal(dimensions.sar, 1)
})

test('reject middle-stream damage, missing audio, wrong content behind valid tags, changed aspect and lost subtitle style', async t => {
  const folder = await fs.mkdtemp(path.join(root, 'neoncompress-123-av-'))
  const source = path.join(folder, 'source.mkv')
  const target = path.join(folder, 'out')
  await fs.mkdir(target)
  const srt = '1\n00:00:00,300 --> 00:00:02,700\n<i>Subtitle style</i>\n'
  await fs.writeFile(path.join(folder, 'original.srt'), srt)
  await fs.writeFile(path.join(folder, 'unstyled.srt'), srt.replace(/<\/?i>/g, ''))
  generate(folder, [
    '-f', 'lavfi', '-i', 'testsrc2=s=160x96:r=24:d=4',
    '-f', 'lavfi', '-i', 'sine=frequency=447:sample_rate=48000:duration=4',
    '-f', 'lavfi', '-i', 'sine=frequency=1052:sample_rate=48000:duration=4', '-i', 'original.srt',
    '-map', '0:v', '-map', '1:a', '-map', '2:a', '-map', '1:a', '-map', '3:s',
    '-c:v', 'ffv1', '-threads:v', '1', '-c:a', 'flac', '-c:s', 'copy',
    '-metadata:s:a:0', 'language=spa', '-metadata:s:a:1', 'language=jpn',
    '-metadata:s:a:2', 'language=eng', '-metadata:s:s:0', 'language=spa',
    '-disposition:a:0', 'default', '-disposition:s:0', 'forced', source,
  ])
  const original = await hash(source)
  const video = await probeVideo(source, { deferThumbnail: true })
  const job = request({ tracks: [{ source: 2, codec: 'aac' }] })
  let saving = false
  const encode = () => compressVideo(video, target, job, {
    signal: AbortSignal.timeout(90000), onProgress() {}, onSaving() { saving = true },
  })
  const output = await encode()
  assert.equal(output.verification.safeToRecycle, true)
  assert.equal(output.verification.videoFrames, 96)
  assert.deepEqual(plan.audio.map(track => [track.codec, track.copied]), [['flac', true], ['flac', true], ['aac', false]])
  const previous = await hash(output.path)
  const noLanguage = structuredClone(plan)
  noLanguage.audio[1].language = undefined
  await assert.rejects(verify(output.path, noLanguage, { ffmpeg, ffprobe, probeCwd }),
    error => error.code === 'OUTPUT_VERIFICATION_FAILED' && /language/.test(error.verificationDetail))
  const copy = ['-map', '0', '-c', 'copy']
  const swap = ['-map', '0:v', '-map', '0:a:1', '-map', '0:a:0', '-map', '0:a:2', '-map', '0:s', '-c', 'copy',
    '-disposition:a:0', 'default', '-disposition:a:1', '0', '-metadata:s:a:0', 'language=spa', '-metadata:s:a:1', 'language=jpn']
  const skip = "noise=drop='between(pts*tb,1.5,2.1)'"
  const damaged = "noise=amount='if(between(pts*tb,1.5,1.7),15,0)'"
  const cases = [
    ['swapped FLAC payloads', swap, /audio copiada/],
    ['copied audio gap', [...copy, '-bsf:a:1', skip], /sincronización/],
    ['transcoded audio gap', [...copy, '-bsf:a:2', skip], /sincronización/],
    ['aspect ratio', [...copy, '-aspect', '4:3'], /relación de aspecto/],
    ['SubRip italics lost', ['-i', 'unstyled.srt', '-map', '0:v', '-map', '0:a', '-map', '1:s', '-c', 'copy',
      '-metadata:s:s:0', 'language=spa', '-disposition:s:0', 'forced'], /subtítulos/],
    ['FLAC corruption', [...copy, '-bsf:a:1', damaged], /decodificar/],
    ['AV1 corruption', [...copy, '-bsf:v:0', damaged], /decodificar|verificar/],
  ]
  for (const [label, args, expected] of cases) {
    await t.test(label, async () => {
      const file = path.join(folder, label + '.mkv')
      generate(folder, ['-i', output.path, ...args, file])
      await assert.rejects(verify(file, plan, { ffmpeg, ffprobe, probeCwd, signal: AbortSignal.timeout(60000) }), error => {
        assert.equal(error.code, 'OUTPUT_VERIFICATION_FAILED')
        assert.match(error.message, expected, error.verificationDetail)
        return true
      })
    })
  }
  saving = false
  replacement = path.join(folder, 'swapped FLAC payloads.mkv')
  try {
    await assert.rejects(encode(), /audio copiada/)
  } finally { replacement = undefined }
  assert.equal(saving, false)
  assert.equal(await hash(source), original)
  assert.equal(await hash(output.path), previous)
  assert.deepEqual(await fs.readdir(target), ['output.mkv'])
  const mp4 = request({ tracks: [{ source: 'all', codec: 'aac' }] })
  mp4.settings.container.format = 'mp4'
  const remux = await compressVideo(video, target, mp4, {
    signal: AbortSignal.timeout(90000), onProgress() {}, onSaving() {},
  })
  assert.equal(remux.verification.safeToRecycle, false)
  assert.match(remux.warnings.join(' '), /primer subtítulo como predeterminado/)
})

async function encodeFixture(folder, name, options) {
  const video = await probeVideo(path.join(folder, name), { deferThumbnail: true })
  return compressVideo(video, folder, request(options), {
    signal: AbortSignal.timeout(90000), onProgress() {}, onSaving() {},
  })
}

test('preserve the original if HDR mastering data only appears after the first group of pictures', async () => {
  const folder = await fs.mkdtemp(path.join(root, 'neoncompress-123-hdr-'))
  const display = ':master-display=G(13250,34500)B(7500,3000)R(34000,16000)WP(15635,16450)L(10000000,1):max-cll=1000,400'
  for (const index of [0, 1]) {
    generate(folder, ['-f', 'lavfi', '-i', 'testsrc2=s=160x96:r=24:d=1',
      '-pix_fmt', 'yuv420p10le', '-color_range', 'tv', '-colorspace', 'bt2020nc',
      '-color_trc', 'smpte2084', '-color_primaries', 'bt2020',
      '-c:v', 'libx265', '-preset', 'ultrafast', '-threads:v', '1',
      '-x265-params', 'pools=none:frame-threads=1:log-level=error:colorprim=9:transfer=16:colormatrix=9' +
        (index ? display : ''), index + '.mkv'])
  }
  await fs.writeFile(path.join(folder, 'join.txt'), "file '0.mkv'\nfile '1.mkv'\n")
  generate(folder, ['-f', 'concat', '-i', 'join.txt', '-c', 'copy', 'source.mkv'])
  const result = await encodeFixture(folder, 'source.mkv', { bitDepth: 10 })
  assert.equal(result.verification.videoFrames, 48)
  assert.equal(result.verification.safeToRecycle, false)
  assert.match(result.verification.warnings.join(' '), /HDR/)
})

test('copied AAC in MPEG-TS uses packet evidence when the container underreports the final PES duration', async () => {
  const folder = await fs.mkdtemp(path.join(root, 'neoncompress-123-adts-'))
  generate(folder, ['-f', 'lavfi', '-i', 'testsrc2=s=160x96:r=24:d=3',
    '-f', 'lavfi', '-i', 'sine=frequency=447:sample_rate=48000:duration=3',
    '-threads:v', '1', '-c:v', 'libx264', '-c:a', 'aac', 'source.ts'])
  const result = await encodeFixture(folder, 'source.ts')
  assert.equal(result.verification.audioTracks, 1)
  assert.equal(result.verification.videoFrames, 72)
  assert.equal(plan.audio[0].copied, true)
})

test('Opus payload verification respects post-roll removed when trimming with FLAC', async () => {
  const folder = await fs.mkdtemp(path.join(root, 'neoncompress-123-opus-'))
  generate(folder, ['-f', 'lavfi', '-i', 'testsrc2=s=160x96:r=24:d=3',
    '-f', 'lavfi', '-i', 'sine=frequency=447:sample_rate=48000:duration=3',
    '-map', '0:v', '-map', '1:a', '-map', '1:a',
    '-threads:v', '1', '-c:v', 'ffv1', '-c:a:0', 'libopus', '-c:a:1', 'flac', 'source.mkv'])
  const result = await encodeFixture(folder, 'source.mkv', { range: { range: 'time', start: 0.6, end: 1.9 } })
  assert.equal(result.verification.audioTracks, 2)
  assert.equal(result.verification.losslessAudioTracks, 1)
  assert.equal(plan.audio[0].copied, true)
})

test('a vertical flip preserves orientation and clipped captions start on the output clock in MP4 and WebM', async () => {
  const folder = await fs.mkdtemp(path.join(root, 'neoncompress-123-caption-clock-'))
  await fs.writeFile(path.join(folder, 'lines.srt'),
    '1\n00:00:01,000 --> 00:00:01,350\nACTIVE\n\n2\n00:00:01,500 --> 00:00:01,800\nLATER\n')
  generate(folder, ['-f', 'lavfi', '-i', 'color=black:s=192x128:r=25:d=3', '-i', 'lines.srt',
    '-map', '0:v', '-map', '1:s', '-vf', 'drawbox=x=0:y=0:w=iw:h=64:c=white:t=fill',
    '-threads:v', '1', '-c:v', 'ffv1', '-c:s', 'copy', '-disposition:s:0', 'default', 'source.mkv'])
  const video = await probeVideo(path.join(folder, 'source.mkv'), { deferThumbnail: true })
  for (const format of ['mp4', 'webm']) {
    const job = request({ range: { range: 'time', start: 1.233, end: 1.833 } })
    job.settings.container.format = format
    job.settings.picture = format === 'mp4' ? { rotation: 180 } : { flipV: true }
    const result = await compressVideo(video, folder, job, {
      signal: AbortSignal.timeout(90000), onProgress() {}, onSaving() {},
    })
    assert.equal(result.verification.subtitleContents, 1)
    const read = args => {
      const cmd = spawnSync(ffmpeg, ['-v', 'error', '-nostdin', '-i', result.path, ...args, 'pipe:1'],
        { windowsHide: true, cwd: folder, timeout: 30000 })
      assert.equal(cmd.status, 0, String(cmd.stderr || cmd.error))
      return cmd.stdout
    }
    const captions = read(['-map', '0:s:0', '-f', 'srt']).toString('utf8')
    assert.match(captions, /00:00:00,000 --> 00:00:00,117\r?\nACTIVE/)
    assert.match(captions, /00:00:00,267 --> 00:00:00,567\r?\nLATER/)
    const frame = read(['-map', '0:v:0', '-vf', 'scale=2:2,format=gray', '-frames:v', '1', '-threads:v', '1', '-f', 'rawvideo'])
    assert.equal(frame.length, 4)
    assert(frame[0] < 60 && frame[2] > 190, 'The white band should move from the top to the bottom')
  }
})
