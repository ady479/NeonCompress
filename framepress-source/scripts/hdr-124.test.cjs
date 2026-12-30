const assert = require('node:assert/strict')
const { before, test } = require('node:test')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { probeVideo } = require('../electron/ffmpeg.cjs')
const { verifyOutput } = require('../electron/verify.cjs')

const ffmpeg = process.env.FRAMEPRESS_FFMPEG || 'ffmpeg'
const ffprobe = process.env.FRAMEPRESS_FFPROBE || 'ffprobe'
const probeCwd = path.basename(ffprobe) === 'NeonCompress.exe' ? path.dirname(ffmpeg) : undefined
const display = 'mastering-display=G(0.1700,0.7970)B(0.1310,0.0460)R(0.7080,0.2920)WP(0.3127,0.3290)L(1000,0.0050)'
let dir
const file = name => path.join(dir, name + '.mkv')
function generate(name, args) {
  execFileSync(ffmpeg, ['-v', 'error', '-nostdin', '-n', '-cpucount', '2', '-filter_threads', '1',
    '-threads', '1', ...args, file(name)], { windowsHide: true, timeout: 30000, stdio: 'pipe' })
}
before(async () => {
  dir = await fs.mkdtemp(path.join(process.env.NEONCOMPRESS_TEST_ROOT || os.tmpdir(), 'nc-124-hdr-'))
  const encode = ['-c:v', 'libsvtav1', '-preset', '8', '-crf', '28', '-svtav1-params']
  for (const peak of [1000, 2000, 0]) {
    const tags = peak ? ':content-light=' + peak + ',400:' + display : ''
    generate(peak, ['-f', 'lavfi', '-i', 'testsrc2=s=160x96:r=24:d=0.5',
      '-vf', 'format=yuv420p10le,setparams=range=limited:color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc',
      ...encode, 'lp=1' + tags])
  }
  // First encoding stores the static records on the frames. Re-encoding
  // also places them in the MKV header and reduces some rational numbers.
  generate('encoded', ['-i', file(1000), '-pix_fmt', 'yuv420p10le', ...encode, 'lp=1'])
  const list = path.join(dir, 'change.txt')
  await fs.writeFile(list, "file '1000.mkv'\nfile '2000.mkv'\n")
  generate('change', ['-f', 'concat', '-i', list, '-c', 'copy'])
})

async function compare(input, output, edit = () => {}) {
  const video = await probeVideo(file(input), { deferThumbnail: true })
  const frames = input === 'change' ? 24 : 12
  const duration = frames / 24
  const expected = {
    format: 'mkv', pixelFormat: 'yuv420p10le', duration, fps: 24, frames,
    segment: { start: 0, duration, args: [] }, dimensions: { width: 160, height: 96, sar: 1 },
    sourceArgs: ['-i', video.path], sourceVideo: video.videoTiming, hdrSource: structuredClone(video.hdrSource),
    audio: [], subtitles: [], chapters: [],
  }
  edit(expected.hdrSource)
  return verifyOutput(file(output), expected, { ffmpeg, ffprobe, probeCwd, signal: AbortSignal.timeout(30000) })
}
function protectedSource(result) {
  assert.equal(result.verified, true)
  assert.equal(result.safeToRecycle, false)
  assert.match(result.warnings.join(' '), /HDR/)
}

test('HDR10 duplicated between decoded frames and stream with equivalent fractions is preserved', async () => {
  const input = await probeVideo(file(1000), { deferThumbnail: true })
  const output = await probeVideo(file('encoded'), { deferThumbnail: true })
  assert.equal(input.hdrSource.metadata.length, 0)
  assert.equal(output.hdrSource.metadata.find(x => x.side_data_type.includes('Content light')).max_content, 1000)
  assert.ok(output.hdrSource.metadata.some(x => x.side_data_type.includes('Mastering display')))
  const result = await compare(1000, 'encoded')
  assert.equal(result.videoFrames, 12)
  assert.deepEqual(result.warnings, [])
  assert.equal(result.safeToRecycle, true)
})

test('HDR10 missing static data or changed MaxCLL keeps the original even with matching PQ and primaries', async () => {
  protectedSource(await compare(1000, 0))
  protectedSource(await compare(1000, 2000))
  const output = await probeVideo(file('encoded'), { deferThumbnail: true })
  protectedSource(await compare(0, 'encoded', hdr => { hdr.metadata = output.hdrSource.metadata }))
})

test('HDR10 midstream light-level changes block recycling even with matching input and output', async () => {
  protectedSource(await compare('change', 'change'))
})

test('HDR10 stream and frame conflicts, malformed fractions and dynamic metadata keep the original', async () => {
  const conflict = { side_data_type: 'Content light level metadata', max_content: 2000, max_average: 400 }
  protectedSource(await compare(1000, 'encoded', hdr => hdr.metadata.push(conflict)))
  protectedSource(await compare('encoded', 'encoded', hdr => {
    hdr.metadata.find(tag => tag.max_luminance).max_luminance = '1000/0'
  }))
  protectedSource(await compare(1000, 'encoded', hdr => hdr.metadata.push({ side_data_type: 'HDR Dynamic Metadata SMPTE2094-40' })))
})

test('HDR10 matching mastering records cannot excuse reduced source precision', async () => {
  protectedSource(await compare(1000, 'encoded', hdr => { hdr.precision = 12 }))
})

