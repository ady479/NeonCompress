const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { test } = require('node:test')
const { compressVideo, getTrackPlan, probeVideo } = require('../electron/ffmpeg.cjs')
const { clipAss, planSubtitles, selectAudio } = require('../electron/selection.cjs')
const { indexList } = require('../shared/track-indices.cjs')

const ffmpeg = process.env.FRAMEPRESS_FFMPEG || 'ffmpeg'
const ffprobe = process.env.FRAMEPRESS_FFPROBE || 'ffprobe'
const root = process.env.NEONCOMPRESS_TEST_ROOT || os.tmpdir()
const video = ['-f', 'lavfi', '-i', 'testsrc2=s=160x96:r=24:d=2']
const tone = ['-f', 'lavfi', '-i', 'sine=frequency=530:sample_rate=48000:duration=2']
const sourceCodec = ['-c:v', 'ffv1', '-threads:v', '1']

function invoke(bin, args, cwd, encoding = 'utf8') {
  const cmd = spawnSync(bin, ['-v', 'error', ...args], { cwd, windowsHide: true, timeout: 30000, encoding, maxBuffer: 8 * 1024 * 1024 })
  assert.equal(cmd.status, 0, String(cmd.stderr || cmd.error))
  return cmd.stdout
}
async function fixture(label, prepare) {
  const folder = await fs.mkdtemp(path.join(root, 'neoncompress-122-' + label + '-'))
  const source = path.join(folder, 'origen á.mkv')
  const output = path.join(folder, 'out')
  await fs.mkdir(output)
  const args = await prepare(folder)
  invoke(ffmpeg, ['-nostdin', ...args, source], folder)
  return { video: await probeVideo(source, { deferThumbnail: true }), output, folder }
}
function settings(name, { format = 'mkv', tracks = [], audio = { mode: 'all' }, subtitles = { mode: 'all' }, range = { range: 'all' }, bitDepth = 8 } = {}) {
  return {
    settings: { container: { format, chapters: false, fastStart: true },
      video: { mode: 'crf', crf: 38, preset: 11, bitDepth, fps: 'source', fpsMode: 'vfr', tune: 'auto', level: 'auto', profile: 'auto', params: 'lp=1' },
      audio: { tracks, fallback: 'opus' } },
    selection: { destination: { template: name }, video: range, audio, subtitles, metadata: true },
    runtime: { priority: 'low' },
  }
}
function encode(input, request, approved) {
  return compressVideo(input.video, input.output, {
    ...request, ...(approved ? { allowTrackOmissions: true, reviewedPlan: approved.planId } : {}),
  }, { signal: AbortSignal.timeout(90000), onProgress() {}, onSaving() {} })
}
function streams(file) {
  return JSON.parse(invoke(ffprobe, ['-show_streams', '-of', 'json', '-i', file])).streams
}

test('NC05/08/10/15: choose no subtitles, validate every selection token and apply visible language priority once', async () => {
  const source = {
    audioTracks: [{ language: 'jpn' }, { language: 'spa' }],
    subtitleTracks: [{ language: 'spa', forced: true }, { language: 'eng' }],
  }
  assert.deepEqual(indexList('1–2'), [1, 2])
  assert.deepEqual(selectAudio(source, { mode: 'index', indices: '1–2' }).indices, [1, 2])
  for (const indices of ['', '1-2-3', '0', '2–1']) {
    assert.throws(() => selectAudio(source, { mode: 'index', indices }))
    await assert.rejects(planSubtitles(source, { mode: 'index', indices }))
  }
  for (const languages of ['', 'español', 'spa, japonés', 'en-']) {
    assert.throws(() => selectAudio(source, { mode: 'language', languages }))
    await assert.rejects(planSubtitles(source, { mode: 'language', languages }))
  }
  const opts = { foreign: true, prioritize: 'es-ES', languages: 'eng', mode: 'index' }
  assert.deepEqual((await planSubtitles(source, { ...opts, indices: '2' }, [1])).tracks.map(t => t.ordinal), [2, 1])
  assert.deepEqual((await planSubtitles(source, { ...opts, indices: '1' }, [1])).tracks.map(t => t.ordinal), [1])
  assert.deepEqual((await planSubtitles(source, { ...opts, mode: 'none', external: true, burn: 'first' }, [1])).tracks, [])
  await assert.rejects(planSubtitles({ ...source, path: path.join(root, 'absent-sidecar-folder', 'none.mkv') },
    { mode: 'all', external: true }), /carpeta de subtítulos/)
  const input = await fixture('none', async folder => {
    await fs.writeFile(path.join(folder, 'origen á.es.srt'), '1\n00:00:00,300 --> 00:00:01,700\ninvisible\n')
    return [...video, ...tone, ...sourceCodec, '-c:a', 'flac']
  })
  const req = settings('silent', { audio: { mode: 'none' }, subtitles: {
    mode: 'none', foreign: true, burn: 'first', external: true, encoding: 'wrong', languages: 'spa',
  } })
  const plan = await getTrackPlan(input.video, req)
  assert.equal(plan.burnedSubtitle, false)
  assert.equal(plan.subtitleCount, 0)
  assert.deepEqual(streams((await encode(input, req)).path).map(s => s.codec_type), ['video'])
})

test('NC06: clipping a visible line across a millisecond boundary does not lose its first packet', async () => {
  const caption = '[Events]\nDialogue: 0,0:00:00.30,0:00:01.50,Default,,0,0,0,,test'
  for (const start of [.620, .621, .623, .649, .652, .654, .655]) {
    const clipped = clipAss(caption, { start, end: 1.8 })
    const actual = Number(/Dialogue: 0,0:00:([\d.]+)/.exec(clipped)[1])
    assert(actual >= start && actual < start + 0.010)
  }
  assert.match(clipAss(caption, { start: 1.499, end: 1.8 }), /0:00:01\.50,0:00:01\.51/)
  const input = await fixture('cut', async folder => {
    await fs.writeFile(path.join(folder, 'line.srt'), '1\n00:00:00,300 --> 00:00:01,500\ntexto\n')
    await fs.writeFile(path.join(folder, 'micro.srt'),
      '1\n00:00:00,300 --> 00:00:00,623\ninicio\n\n2\n00:00:01,021 --> 00:00:01,024\nfin\n')
    return [...video, ...tone, '-i', 'line.srt', '-i', 'micro.srt', '-map', '0', '-map', '1', '-map', '2', '-map', '2', '-map', '3',
      ...sourceCodec, '-c:a', 'flac', '-c:s:0', 'srt', '-c:s:1', 'ass', '-c:s:2', 'srt']
  })
  for (const start of [.621, .623, .652, 1.499]) {
    const result = await encode(input, settings('crop' + start, { range: { range: 'time', start, end: 1.95 } }))
    assert.equal(result.verification.subtitleContents, 3)
    assert.equal(result.verification.losslessAudioTracks, 1)
    if (start === .621) {
      const text = invoke(ffmpeg, ['-nostdin', '-i', result.path, '-map', '0:s:2', '-c:s', 'copy', '-f', 'srt', 'pipe:1'])
      assert.match(text, /00:00:00,000 --> 00:00:00,002/)
      assert.match(text, /00:00:00,400 --> 00:00:00,403/)
    }
  }
})

test('NC04: a second default angle cannot disappear silently, image bytes survive MKV and MP4 trim', async () => {
  const input = await fixture('cover', async folder => {
    invoke(ffmpeg, ['-nostdin', '-f', 'lavfi', '-i', 'color=red:s=64x64', '-frames:v', '1', '-threads:v', '1', 'cover.png'], folder)
    return [...video, ...video, '-map', '0', '-map', '1', ...sourceCodec, '-disposition:v:0', '0', '-disposition:v:1', 'default',
      '-attach', 'cover.png', '-metadata:s:t:0', 'mimetype=image/png', '-metadata:s:t:0', 'filename=cover.png']
  })
  for (const format of ['mkv', 'mp4', 'webm']) {
    const req = settings('cover-' + format, { format, range: { range: 'time', start: 0.15, end: 1.9 } })
    const plan = await getTrackPlan(input.video, req)
    assert.equal(plan.tracks.video[1].action, 'omit')
    assert.match(plan.warnings.join(' '), /predeterminada/)
    assert.equal(plan.attachmentCount, format === 'webm' ? 0 : 1)
    await assert.rejects(encode(input, req), /Confirma/)
    const result = await encode(input, req, plan)
    assert.equal(result.verification.safeToRecycle, false)
    assert.equal(result.verification.attachments, plan.attachmentCount)
    assert.equal(streams(result.path).filter(s => s.disposition?.attached_pic).length, plan.attachmentCount)
    if (format !== 'webm') {
      const image = invoke(ffmpeg, ['-nostdin', '-i', result.path, '-map', '0:v:1', '-c', 'copy', '-f', 'image2pipe', 'pipe:1'], input.folder, 'buffer')
      assert.deepEqual(image, await fs.readFile(path.join(input.folder, 'cover.png')))
    }
  }
})

test('NC11/13/14: explicit missing rules, empty audio ranges and incompatible flags require approval', async () => {
  const input = await fixture('timing', () => [...video, '-itsoffset', '1.2', ...tone,
    '-f', 'lavfi', '-i', 'sine=sample_rate=48000:duration=0.8', '-map', '0', '-map', '1', '-map', '2', ...sourceCodec,
    '-c:a', 'flac', '-disposition:a:0', 'original+default', '-disposition:a:1', 'comment+visual_impaired'])
  const rules = settings('rules', { audio: { mode: 'rules' }, tracks: [{ source: 0, codec: 'copy' }, { source: 5, codec: 'aac' }] })
  const plan = await getTrackPlan(input.video, rules)
  assert.equal(plan.tracks.audio.find(row => row.sourceIndex === 6).action, 'omit')
  await assert.rejects(encode(input, rules), /Confirma/)
  assert.equal((await encode(input, rules, plan)).verification.safeToRecycle, false)
  for (const format of ['mp4', 'webm']) {
    const req = settings('flags-' + format, { format })
    const flagged = await getTrackPlan(input.video, req)
    assert.deepEqual(flagged.tracks.audio[0].droppedFlags, ['original'])
    if (format === 'webm') assert.deepEqual(flagged.tracks.audio[1].droppedFlags, ['comment', 'visual_impaired'])
    assert.equal((await encode(input, req, flagged)).verification.safeToRecycle, false)
  }
  for (const [start, end, omitted] of [[0, 0.6, 1], [1.3, 1.9, 2]]) {
    const req = settings('trim-' + omitted, { range: { range: 'time', start, end } })
    for (const source of [input.video, { ...input.video, audioTracks: input.video.audioTracks.map(track => ({ ...track, timing: {} })) }]) {
      const preview = await getTrackPlan(source, req)
      assert.equal(preview.tracks.audio[omitted - 1].action, 'omit')
      assert.equal(preview.audioCount, 1)
      assert(preview.omitsTracks)
    }
    await assert.rejects(encode(input, req), /Confirma/)
    const result = await encode(input, req, await getTrackPlan(input.video, req))
    assert.equal(result.verification.audioTracks, 1)
    assert.equal(result.verification.safeToRecycle, false)
  }
})

test('NC07/12: each input speaker remains identifiable through Opus, including LFE and back center', async () => {
  for (const [layout, lanes, target] of [
    ['5.1(side)', [0, 1, 2, 3, 4, 5], '5.1'],
    ['2.1', [0, 1, -1, 2, -1, -1], '5.1'],
    ['4.0', [0, 1, 2, 3, 3], '5.0'],
    ['7.1', [0, 1, 2, 3, 4, 5, 6, 7], '7.1'],
  ]) {
    // One non-overlapping low-frequency test pulse per speaker in native order.
    const signal = Array.from({ length: Math.max(...lanes) + 1 }, (_, index) =>
      `if(between(t\\,${0.1 + index * 0.22}\\,${0.24 + index * 0.22})\\,0.3*sin(2*PI*80*t)\\,0)`).join('|')
    const input = await fixture('channel', () => [...video, '-f', 'lavfi', '-i', `aevalsrc=${signal}:s=48000:d=2:c=${layout}`,
      ...sourceCodec, '-c:a', layout === '5.1(side)' ? 'ac3' : 'flac'])
    const req = settings('opus', { format: layout === '5.1(side)' ? 'mkv' : 'webm',
      tracks: [{ source: 'first', codec: 'opus', bitrate: 400 }] })
    const preview = await getTrackPlan(input.video, req)
    assert.equal(preview.tracks.audio[0].targetLayout, target)
    assert.equal(preview.tracks.audio[0].targetChannels, lanes.length)
    const encoded = await encode(input, req, preview)
    assert.equal(streams(encoded.path)[1].channel_layout, target)
    if (preview.omitsTracks) assert.equal(encoded.verification.safeToRecycle, false)
    const pcm = invoke(ffmpeg, ['-nostdin', '-i', encoded.path, '-map', '0:a:0', '-c:a', 'pcm_f32le', '-f', 'f32le', 'pipe:1'], input.folder, 'buffer')
    for (const [speaker, reference] of lanes.entries()) {
      const energy = Array.from({ length: Math.max(...lanes) + 1 }, (_, lane) => {
        const start = Math.round((0.12 + lane * 0.22) * 48000)
        let sum = 0
        for (let frame = start; frame < start + 4800; frame++) {
          sum += pcm.readFloatLE((frame * lanes.length + speaker) * 4) ** 2
        }
        return Math.sqrt(sum / 4800)
      })
      if (reference < 0) assert(Math.max(...energy) < 0.01, layout + ' unexpected signal on silent lane')
      else {
        assert(energy[reference] > 0.04, layout + ' missing signal on lane ' + speaker)
        assert.equal(energy.indexOf(Math.max(...energy)), reference)
      }
    }
    if (layout !== '5.1(side)') continue
    const downmix = settings('mp3', { tracks: [{ source: 'first', codec: 'mp3', channels: 0 }] })
    const review = await getTrackPlan(input.video, downmix)
    assert.equal(review.tracks.audio[0].sourceChannels, 6)
    assert.equal(review.tracks.audio[0].targetChannels, 2)
    await assert.rejects(encode(input, downmix), /Confirma/)
    const result = await encode(input, downmix, review)
    assert.equal(result.verification.safeToRecycle, false)
    assert.equal(streams(result.path)[1].channels, 2)
  }
})

test('HDR output verifies transfer, primaries, matrix and depth before allowing recycling', async () => {
  const input = await fixture('hdr', () => [...video, ...sourceCodec, '-color_range', 'tv',
    '-vf', 'format=yuv420p10le,setparams=color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc',
    '-color_trc', 'smpte2084', '-colorspace', 'bt2020nc', '-color_primaries', 'bt2020'])
  assert.equal(input.video.hdrSource.color_transfer, 'smpte2084')
  const hdr = await encode(input, settings('hdr', { bitDepth: 10 }))
  const stream = streams(hdr.path)[0]
  assert.equal(stream.pix_fmt, 'yuv420p10le')
  assert.equal(stream.color_transfer, 'smpte2084')
  assert.equal(stream.color_primaries, 'bt2020')
  assert.equal(stream.color_space, 'bt2020nc')
  assert.equal(hdr.verification.safeToRecycle, true)
  const reduced = await encode(input, settings('reduced', { bitDepth: 8 }))
  assert.equal(reduced.verification.safeToRecycle, false)
  assert.match(reduced.warnings.join(' '), /HDR/)
})

// Original HDMV Presentation Graphics display set. A 32x8 white rectangle
// at (64,72) is displayed from 300 ms to 1500 ms on a 160x96 black frame.
function pgsSample() {
  const u16 = n => [n >> 8, n & 255]
  function segment(ms, type, data = []) {
    const header = Buffer.alloc(13)
    header.write('PG')
    header.writeUInt32BE(ms * 90, 2)
    header[10] = type
    header.writeUInt16BE(data.length, 11)
    return Buffer.concat([header, Buffer.from(data)])
  }
  const canvas = [...u16(160), ...u16(96), 0x20]
  const position = [...u16(64), ...u16(72)]
  const rect = [...u16(32), ...u16(8)]
  const pixels = Array.from({ length: 8 }, () => [0, 0x80 | 32, 1, 0, 0]).flat()
  return Buffer.concat([
    segment(300, 0x16, [...canvas, ...u16(0), 0x80, 0, 0, 1, ...u16(0), 0, 0x40, ...position]),
    segment(300, 0x17, [1, 0, ...position, ...rect]),
    segment(300, 0x14, [0, 0, 0, 16, 128, 128, 0, 1, 235, 128, 128, 255]),
    segment(300, 0x15, [...u16(0), 0, 0xc0, 0, ...u16(pixels.length + 4), ...rect, ...pixels]),
    segment(300, 0x80),
    segment(1500, 0x16, [...canvas, ...u16(1), 0, 0, 0, 0]),
    segment(1500, 0x80),
  ])
}

test('PGS: real bitmap survives MKV and unsupported output formats require an explicit omission', async () => {
  const input = await fixture('pgs', async folder => {
    await fs.writeFile(path.join(folder, 'rectangle.sup'), pgsSample())
    return ['-f', 'lavfi', '-i', 'color=black:s=160x96:r=24:d=2', '-f', 'sup', '-i', 'rectangle.sup',
      '-map', '0:v:0', '-map', '1:s:0', ...sourceCodec, '-c:s', 'copy', '-disposition:s:0', 'forced',
      '-metadata:s:s:0', 'language=spa']
  })
  assert.equal(input.video.subtitleTracks[0].codec, 'hdmv_pgs_subtitle')
  const active = file => invoke(ffmpeg, ['-nostdin', '-i', file, '-filter_complex',
    '[0:v][0:s:0]overlay,crop=8:4:76:74[out]', '-map', '[out]', '-ss', '0.8',
    '-frames:v', '1', '-pix_fmt', 'gray', '-f', 'rawvideo', 'pipe:1'], input.folder, 'buffer')
  const white = active(input.video.path)
  assert.equal(white.length, 32)
  assert(white.every(pixel => pixel >= 220))
  const req = settings('kept')
  const preview = await getTrackPlan(input.video, req)
  assert.equal(preview.tracks.subtitles[0].action, 'copy')
  const result = await encode(input, req)
  assert.equal(result.verification.subtitleContents, 1)
  assert.equal(streams(result.path)[1].disposition.forced, 1)
  assert.deepEqual(active(result.path), white)
  const clipped = settings('trimmed-bitmap', { range: { range: 'time', start: 0.6, end: 1.8 } })
  const warning = await getTrackPlan(input.video, clipped)
  assert.match(warning.warnings.join(' '), /subtítulos de imagen/)
  await assert.rejects(encode(input, clipped), /Confirma/)
  const trimmed = await encode(input, clipped, warning)
  assert.equal(trimmed.verification.safeToRecycle, false)
  for (const format of ['mp4', 'webm']) {
    const request = settings('unsupported-' + format, { format })
    const review = await getTrackPlan(input.video, request)
    assert.equal(review.omitsTracks, true)
    assert.equal(review.tracks.subtitles[0].action, 'omit')
    await assert.rejects(encode(input, request), /Confirma/)
    const omitted = await encode(input, request, review)
    assert.equal(omitted.verification.subtitleTracks, 0)
    assert.equal(omitted.verification.safeToRecycle, false)
  }
})
