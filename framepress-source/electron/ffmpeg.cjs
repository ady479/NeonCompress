const { execFile, spawn } = require('node:child_process')
const { randomUUID, createHash } = require('node:crypto')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { createInterface } = require('node:readline')
const { createProgress } = require('./progress.cjs')
const { checkParameters } = require('./svt-limits.cjs')
const { promisify } = require('node:util')
const { setTimeout: delay } = require('node:timers/promises')
const { pictureFilters, audioOutput, prepareMedia } = require('./media-options.cjs')
const { mediaInputArgs, verifyDvdTitle, isDvdDestination } = require('./dvd.cjs')
const { verifyOutput, streamTiming, packetOverlap, hdrSource, metadataTags } = require('./verify.cjs')
const { compareQuality } = require('./quality.cjs')
const { abortable } = require('./abort.cjs')
const { describeFile, fileIdentity, directoryIdentity, sealFile, samePublishedFile, removeVerifiedBackup } = require('./file-identity.cjs')
const { copiedAudioBudget } = require('./audio-budget.cjs')
const { subtitleOptions, inspectSidecar, subtitleTimeline, overlapsSegment, materializeSidecars } = require('./subtitle-input.cjs')
const {
  videoSegment, selectAudio, planSubtitles, subtitleOutput,
  clipAss, textSubtitles, safeTrackName, destinationFolder, collisionMode, resolveOutput, publishOutput, claimRenamed, claimVerified,
} = require('./selection.cjs')
const { requestedFilename } = require('./destination-plan.cjs')

const execFileAsync = promisify(execFile)
const ffmpeg = process.env.FRAMEPRESS_FFMPEG || 'ffmpeg'
const ffprobe = process.env.FRAMEPRESS_FFPROBE || 'ffprobe'
const probeCwd = path.isAbsolute(ffmpeg) && path.basename(ffprobe) === 'NeonCompress.exe' ? path.dirname(ffmpeg) : undefined

const formats = new Set(['mp4', 'mkv', 'webm'])
const tunes = new Map([['vq', 0], ['psnr', 1], ['ssim', 2], ['ms-ssim', 4]])
const levels = ['2.0', '2.1', '3.0', '3.1', '4.0', '4.1', '5.0', '5.1', '5.2', '5.3', '6.0', '6.1', '6.2', '6.3']
const advancedParameters = new Set([
  'ac-bias', 'adaptive-film-grain', 'aq-mode', 'asm',
  'chroma-qm-min', 'chroma-qm-max', 'chroma-u-ac-qindex-offset', 'chroma-u-dc-qindex-offset',
  'chroma-v-ac-qindex-offset', 'chroma-v-dc-qindex-offset',
  'enable-cdef', 'enable-dg', 'enable-dlf', 'enable-intrabc', 'enable-kf-tf', 'enable-mfmv',
  'enable-overlays', 'enable-qm', 'enable-restoration', 'enable-stat-report', 'enable-tf',
  'enable-variance-boost', 'film-grain', 'film-grain-denoise', 'gop-constraint-rc', 'hbd-mds',
  'hierarchical-levels', 'irefresh-type', 'key-frame-chroma-qindex-offset', 'key-frame-qindex-offset',
  'keyint', 'lookahead', 'lp', 'luma-y-dc-qindex-offset', 'luminance-qp-bias',
  'max-inter-bitrate-pct', 'max-intra-bitrate-pct', 'max-qp', 'max-tx-size', 'maxsection-pct',
  'mbr', 'mbr-overshoot-pct', 'min-qp', 'minsection-pct', 'overshoot-pct', 'pred-struct',
  'qm-min', 'qm-max', 'qp-scale-compress-strength', 'recode-loop', 'rtc',
  'scd', 'scm', 'sframe-dist', 'sframe-mode', 'sharpness', 'startup-mg-size', 'startup-qp-offset',
  'superres-denom', 'superres-kf-denom', 'superres-kf-qthres', 'superres-mode', 'superres-qthres',
  'tf-strength', 'tier', 'tile-columns', 'tile-rows', 'undershoot-pct', 'use-fixed-qindex-offsets',
  'variance-boost-curve', 'variance-boost-strength', 'variance-octile',
])
const advancedLists = new Set([
  'chroma-qindex-offsets', 'content-light', 'lambda-scale-factors', 'qindex-offsets',
  'sframe-posi', 'sframe-qp', 'sframe-qp-offset',
])
const colorParameters = new Map([
  ['color-primaries', '-color_primaries:v'], ['transfer-characteristics', '-color_trc:v'],
  ['matrix-coefficients', '-colorspace:v'], ['color-range', '-color_range:v'],
  ['chroma-sample-position', '-chroma_sample_location:v'],
])

let capabilityCheck

// Check the actual descriptors as well as option support. Older engines can
// still use ordinary -progress, with or without the separate warmup stream.
const preparationStats = ['-stats_enc_pre:v:0', 'pipe:3', '-stats_enc_pre_fmt:v:0', '{n}']
const videoStats = ['-stats_mux_pre', 'pipe:4', '-stats_mux_pre_fmt', '{sidx} {n} {pts} {tb} {size}']
let statsCheck
function probeStats(videoClock) {
  return new Promise(resolve => {
    const child = spawn(ffmpeg, [
      '-hide_banner', '-loglevel', 'error', '-nostdin', '-f', 'lavfi', '-i', 'color=s=16x16:r=1',
      '-frames:v', '1', '-an', '-c:v', 'rawvideo', '-threads:v', '1', ...preparationStats,
      ...(videoClock ? videoStats : []), '-f', 'null', '-',
    ], { windowsHide: true, timeout: 5000, stdio: ['ignore', 'ignore', 'ignore', 'pipe', videoClock ? 'pipe' : 'ignore'] })
    let response = ''
    let packets = ''
    child.on('error', () => resolve(false))
    child.stdio[3]?.on('error', () => resolve(false))
    child.stdio[3]?.on('data', chunk => { response += chunk })
    child.stdio[4]?.on('error', () => resolve(false))
    child.stdio[4]?.on('data', chunk => { packets += chunk })
    child.on('close', code => resolve(code === 0 && response.trim() === '0' &&
      (!videoClock || /^0 0 0 \d+\/\d+ \d+$/.test(packets.trim()))))
  }).catch(() => false)
}

function availableStats() {
  statsCheck ??= probeStats(true).then(async supported => {
    if (supported) return [...preparationStats, ...videoStats]
    return await probeStats(false) ? preparationStats : []
  })
  return statsCheck
}

function probeEncoder(args, tune, timeout = 8000) {
  // Only the synthetic startup checks use minimal parallelism. A 64x64
  // probe should not allocate a normal encode's thread and picture pools.
  return execFileAsync(ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-threads', '1', '-filter_threads', '1',
    '-f', 'lavfi', '-i', 'color=s=64x64:r=4',
    '-frames:v', '2', '-an', '-c:v', 'libsvtav1', '-preset', '8', '-err_detect:v', 'explode',
    '-svtav1-params', tune === undefined ? 'lp=1' : `lp=1:tune=${tune}`,
    ...args, '-f', 'null', '-',
  ], { windowsHide: true, timeout, maxBuffer: 64 * 1024 })
}

async function probeTwoPass() {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'NeonCompress-svt-'))
  const log = path.join(folder, 'test')
  try {
    const args = ['-b:v', '100k', '-passlogfile', log]
    await probeEncoder([...args, '-pass', '1'])
    const stats = await fs.stat(`${log}-0.log`)
    if (!stats.size) return false
    await probeEncoder([...args, '-pass', '2'])
    return true
  } finally {
    await fs.rm(folder, { force: true, recursive: true }).catch(() => {})
  }
}

function probeFailure(error) {
  // Keep the command, paths and raw stderr out of renderer diagnostics.
  const code = error.code
  const status = Number.isInteger(code) ? code >>> 0 : undefined
  if (code === 'ENOENT' || status === 0xc0000135 || status === 0xc000007b) {
    return { reason: 'installation', retry: false }
  }
  if (code === 'EACCES' || code === 'EPERM' || status === 0xc0000022) return { reason: 'access', retry: false }
  if (code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return { reason: 'buffer', retry: false }
  if (error.killed || code === 'ETIMEDOUT') return { reason: 'timeout', retry: true }
  if (code === 'ENOMEM' || code === 'EAGAIN' || status === 0xfffffff4 ||
      /insufficient resources|allocate memory failed|cannot allocate memory|out of memory/i.test(error.stderr || '')) {
    return { reason: 'resources', retry: true }
  }
  return { reason: 'start', retry: status !== 0xc000001d }
}

async function readEncoderCapabilities() {
  let version
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const { stderr } = await probeEncoder([], undefined, attempt ? 15000 : 8000)
      version = stderr.match(/SVT-AV1 Encoder Lib\s+v?([0-9][\w.-]+)/)?.[1]
      break
    } catch (error) {
      const { reason, retry } = probeFailure(error)
      if (attempt === 0 && retry) {
        await delay(750)
        continue
      }
      const code = Number.isInteger(error.code) || /^E[A-Z_]{1,39}$/.test(error.code) ? String(error.code) : undefined
      return { available: false, tunes: ['auto'], levels: [], twoPass: false, reason, code }
    }
  }

  // Do not start five extra copies of the engine simultaneously.
  const availableTunes = ['auto']
  for (const [name, tune] of tunes) {
    try {
      await probeEncoder([], tune)
      availableTunes.push(name)
    } catch { /* An unsupported tune does not disable the encoder. */ }
  }
  return {
    available: true,
    version,
    tunes: availableTunes,
    levels: [...levels],
    twoPass: await probeTwoPass().catch(() => false),
  }
}

function getEncoderCapabilities() {
  // Coalesce callers and retain successful probes only. A transient failure
  // must be recoverable in the same process, even after both attempts fail.
  capabilityCheck ??= readEncoderCapabilities().then(result => {
    if (!result.available) capabilityCheck = undefined
    return result
  }, error => {
    capabilityCheck = undefined
    throw error
  })
  return capabilityCheck
}

function positiveNumber(value) {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? number : undefined
}

function frameRateValue(value) {
  if (typeof value !== 'string' || !/^\d+(?:\.\d+|\/\d+)?$/.test(value)) return undefined
  const [numerator, denominator = '1'] = value.split('/')
  return positiveNumber(Number(numerator) / Number(denominator))
}

function trackNameFields(tags) {
  // MP4 can use the media handler as a display name. Matroska stores the
  // handler as a generic HANDLER_NAME tag, distinct from the actual title.
  const title = tags?.title || tags?.TITLE
  if (title) return { title }
  const handler = (tags?.handler_name || tags?.HANDLER_NAME)?.trim()
  if (!handler || /^(?:(?:sound|audio|subtitle|text)handler|ISO Media file produced by Google Inc\.?)$/i.test(handler)) return {}
  return { title: handler, titleFromHandler: true }
}

function probeAudioTracks(streams, dvd) {
  return streams.filter(stream => stream.codec_type === 'audio').map((stream, index) => ({
    index: stream.index,
    codec: stream.codec_name || '',
    profile: stream.profile || '',
    bitrate: (positiveNumber(stream.bit_rate) || 0) / 1000,
    sampleRate: positiveNumber(stream.sample_rate),
    timing: streamTiming(stream),
    bitsPerSample: positiveNumber(stream.bits_per_raw_sample),
    initialPadding: positiveNumber(stream.initial_padding) || 0,
    channels: stream.channels,
    layout: stream.channel_layout,
    language: stream.tags?.language,
    ...trackNameFields(stream.tags),
    disposition: stream.disposition,
    default: Boolean(stream.disposition?.default),
    ...(dvd?.audio.get(Number(stream.id)) || (dvd && index === 0 ? { default: true } : {})),
  }))
}

function probeSubtitleTracks(streams, dvd) {
  return streams.filter(stream => stream.codec_type === 'subtitle').map(stream => ({
    index: stream.index,
    codec: stream.codec_name || '',
    styleDigest: stream.extradata_hash,
    timing: streamTiming(stream),
    language: stream.tags?.language,
    ...trackNameFields(stream.tags),
    disposition: stream.disposition,
    default: Boolean(stream.disposition?.default),
    forced: Boolean(stream.disposition?.forced),
    ...dvd?.subtitles.get(Number(stream.id)),
  }))
}

function probeChapters(chapters) {
  return (chapters || []).map(chapter => ({
    start: Number(chapter.start_time),
    end: Number(chapter.end_time),
    title: chapter.tags?.title || '',
  })).filter(chapter => Number.isFinite(chapter.start) && Number.isFinite(chapter.end) && chapter.end > chapter.start)
}

async function probeVideo(filePath, { dvd, signal, deferThumbnail = false } = {}) {
  signal?.throwIfAborted()
  const file = dvd ? { size: dvd.size } : await abortable(signal, () => fs.stat(filePath))
  if (dvd) await verifyDvdTitle(dvd, { signal })
  else if (!file.isFile()) throw new Error('Selecciona un archivo de video.')
  const source = { path: filePath, dvd }

  let probe
  try {
    const { stdout } = await execFileAsync(ffprobe, [
      '-v', 'error', ...mediaInputArgs(source),
      '-show_streams', '-show_format', '-show_chapters', '-show_data_hash', 'sha256', '-of', 'json',
    ], {
      windowsHide: true, timeout: 20_000, maxBuffer: 8 * 1024 * 1024,
      // The bundled inspector shares the encoder's libraries. Use only our
      // installation folder as its working directory, never the input folder.
      cwd: probeCwd, signal,
    })
    probe = JSON.parse(stdout)
  } catch (error) {
    signal?.throwIfAborted()
    if (error.code === 'ENOENT') throw new Error('No se encontró el lector de video. Revisa la instalación de NeonCompress.')
    throw new Error('No se pudo leer el video.')
  }

  const streams = probe.streams || []
  const pictures = streams.filter(item => item.codec_type === 'video' && !item.disposition?.attached_pic && !item.disposition?.timed_thumbnails)
  const stream = pictures[0]
  if (!stream?.width || !stream?.height) throw new Error('El archivo no contiene una pista de video.')
  const rotation = Number(stream.side_data_list?.find(data => data.rotation !== undefined)?.rotation || 0)
  const rotated = Math.abs(rotation % 180) === 90
  const duration = [dvd?.duration, stream.duration, probe.format?.duration].map(Number)
    .find(value => Number.isFinite(value) && value > 0) || 0
  const frameRate = [stream.avg_frame_rate, stream.r_frame_rate].find(frameRateValue)
  const chapters = dvd?.chapters || probeChapters(probe.chapters)

  const thumbnail = deferThumbnail ? undefined : await createThumbnail(source, duration, signal)
  return {
    name: dvd ? `${dvd.name} - T${String(dvd.number).padStart(2, '0')}.DVD` : path.basename(filePath),
    path: filePath,
    size: file.size,
    width: rotated ? stream.height : stream.width,
    height: rotated ? stream.width : stream.height,
    codedWidth: stream.width,
    codedHeight: stream.height,
    duration,
    timelineStart: Number(probe.format?.start_time) || 0,
    videoTiming: streamTiming(stream),
    rotation,
    fps: frameRateValue(frameRate),
    frameRate,
    sampleAspectRatio: stream.sample_aspect_ratio,
    pixelFormat: stream.pix_fmt,
    colorSpace: stream.color_space,
    colorPrimaries: stream.color_primaries,
    colorTransfer: stream.color_transfer,
    hdrSource: hdrSource(stream),
    sourceMetadata: {
      format: metadataTags(probe.format?.tags), picture: metadataTags(stream.tags),
      tracks: Object.fromEntries(streams.filter(item => ['audio', 'subtitle'].includes(item.codec_type))
        .map(item => [item.index, metadataTags(item.tags, true)])),
      otherStreams: streams.some(item => item.codec_type === 'data' &&
        !(chapters.length && item.codec_tag_string === 'text')),
    },
    audioTracks: probeAudioTracks(streams, dvd),
    subtitleTracks: probeSubtitleTracks(streams, dvd),
    pictures: pictures.map(item => ({
      index: item.index, codec: item.codec_name, title: item.tags?.title, default: Boolean(item.disposition?.default),
    })),
    covers: streams.filter(item => item.codec_type === 'video' && (item.disposition?.attached_pic || item.disposition?.timed_thumbnails)).map(item => ({
      index: item.index, codec: item.codec_name, name: item.tags?.filename, mediaType: item.tags?.mimetype,
      title: item.tags?.title, timed: Boolean(item.disposition?.timed_thumbnails),
    })),
    attachments: streams.filter(item => item.codec_type === 'attachment').map(item => ({
      index: item.index, name: item.tags?.filename, mediaType: item.tags?.mimetype, digest: item.extradata_hash,
    })),
    chapters,
    hasChapters: Boolean(chapters.length),
    codec: stream.codec_name || '',
    format: dvd ? 'DVD' : path.extname(filePath).slice(1).toUpperCase(),
    thumbnail,
    ...(dvd ? { dvdTitle: dvd.number, dvdName: dvd.name } : {}),
  }
}

async function createThumbnail(video, duration, signal) {
  try {
    const { stdout } = await execFileAsync(ffmpeg, [
      '-hide_banner', '-loglevel', 'error', '-nostdin',
      ...mediaInputArgs(video, ['-ss', Math.min(3, duration / 10).toFixed(3)]),
      '-map', '0:V:0', '-an', '-frames:v', '1',
      '-vf', 'scale=320:200:force_original_aspect_ratio=decrease:force_divisible_by=2',
      '-c:v', 'mjpeg', '-q:v', '4', '-f', 'image2pipe', 'pipe:1',
    ], { windowsHide: true, timeout: 12_000, encoding: 'buffer', maxBuffer: 2 * 1024 * 1024, signal })
    if (stdout.length) return `data:image/jpeg;base64,${stdout.toString('base64')}`
  } catch {
    signal?.throwIfAborted()
    // A thumbnail is optional for formats without reliable frame seeking.
  }
}

function parseAdvancedParameters(text = '') {
  if (typeof text !== 'string' || text.length > 6000) throw new Error('Los parámetros avanzados de video son demasiado largos.')
  const parameters = new Map()
  if (!text.trim()) return parameters

  for (const pair of text.split(':')) {
    const match = pair.trim().match(/^([a-z][a-z0-9-]*)\s*=\s*(\S.*)$/)
    if (!match) throw new Error('Escribe los parámetros como clave=valor, separados por dos puntos.')
    const [, key, value] = match
    if (!advancedParameters.has(key) && !advancedLists.has(key) && !colorParameters.has(key)) {
      throw new Error(`El parámetro avanzado «${key}» no está disponible en NeonCompress.`)
    }
    if (parameters.has(key)) throw new Error(`El parámetro «${key}» aparece más de una vez.`)

    const normalized = advancedLists.has(key) ? value.replace(/\s/g, '').replace(/^\[([\d,-]+)\]$/, '$1') : value
    let pattern = /^-?\d+$/
    if (advancedLists.has(key)) pattern = /^-?\d+(?:,-?\d+)*$/
    if (key === 'ac-bias') pattern = /^\d+(?:\.\d+)?$/
    if (key === 'mbr') pattern = /^\d+[bkm]?$/
    if (key === 'keyint') pattern = /^(?:-?\d+|\d+(?:\.\d+)?s)$/
    if (!pattern.test(normalized)) throw new Error(`El valor de «${key}» no tiene un formato numérico válido.`)
    parameters.set(key, normalized)
  }
  return parameters
}

function targetBitrate(settings, duration, audioKbps) {
  if (settings.mode === 'bitrate') {
    if (Number.isInteger(settings.bitrate) && settings.bitrate >= 1 && settings.bitrate <= 100_000) {
      return settings.bitrate
    }
    throw new Error('Introduce un bitrate de video entre 1 y 100 000 kb/s.')
  }
  if (!Number.isFinite(settings.size) || settings.size < 0.1 || settings.size > 100000) throw new Error('Introduce un tamaño objetivo válido en MB.')
  if (!positiveNumber(duration)) throw new Error('El tamaño objetivo requiere conocer la duración del video.')
  // Reserve space for the container, then remove the estimated audio bitrate.
  const targetBits = (settings.size * 1_000_000 * 0.985 - 4096) * 8
  const kbps = Math.floor(targetBits / duration / 1000 - (audioKbps ?? 0))
  if (!Number.isFinite(kbps)) throw new Error('Introduce un tamaño objetivo válido en MB.')
  if (kbps < 1) throw new Error('El tamaño objetivo es insuficiente para las pistas de audio y video.')
  if (kbps > 100_000) throw new Error('El tamaño objetivo requiere superar el máximo de 100 000 kb/s.')
  return kbps
}

function svtArguments(settings, duration, audioKbps, colorConversion, parallelism, width) {
  if (!Number.isInteger(settings.preset) || settings.preset < 0 || settings.preset > 13) {
    throw new Error('La velocidad de compresión debe estar entre 0 y 13.')
  }
  if (![8, 10].includes(settings.bitDepth)) throw new Error('Selecciona una profundidad de 8 o 10 bits.')
  if (!['crf', 'bitrate', 'size'].includes(settings.mode)) throw new Error('Selecciona un modo de compresión AV1.')
  if (settings.mode === 'crf' && settings.twoPass) throw new Error('La codificación en dos pasadas requiere un bitrate o tamaño objetivo.')

  const params = parseAdvancedParameters(settings.params)
  checkParameters(params, settings)
  if (settings.mode === 'crf' && params.has('aq-mode') && Number(params.get('aq-mode')) === 0) {
    throw new Error('El parámetro «aq-mode=0» cambia a cuantización fija y no se puede usar en modo CRF.')
  }
  if (settings.mode !== 'crf' && (params.has('mbr') || params.has('mbr-overshoot-pct'))) {
    throw new Error('El límite «mbr» requiere el modo CRF.')
  }
  if (settings.tune === 'iq') throw new Error('El ajuste IQ está destinado a imágenes fijas.')
  if (settings.mode !== 'crf' && ['ssim', 'ms-ssim'].includes(settings.tune)) {
    throw new Error('Los ajustes SSIM y MS-SSIM requieren el modo CRF.')
  }
  if (settings.tune !== 'auto') {
    if (!tunes.has(settings.tune)) throw new Error('Selecciona un ajuste de optimización de video válido.')
    params.set('tune', tunes.get(settings.tune))
  }
  if (settings.profile === 'main') params.set('profile', 0)
  else if (settings.profile !== 'auto') throw new Error('Selecciona el perfil Main o automático de AV1.')
  if (settings.level !== 'auto') {
    if (!levels.includes(settings.level)) throw new Error('Selecciona un nivel de AV1 válido.')
    params.set('level', settings.level.replace('.', ''))
  }
  if (settings.fastDecode) params.set('fast-decode', 1)
  // Flat frames at these widths can stall automatic super-resolution in
  // the bundled encoder. Use the filtered width, including any padding.
  if (width <= 128 && Number(params.get('superres-mode')) === 4) {
    if (params.has('lp') && Number(params.get('lp')) !== 1) {
      throw new Error('Para usar superres-mode=4 con un ancho de hasta 128 píxeles, usa lp=1 o elimina el parámetro lp.')
    }
    params.set('lp', 1)
  } else if (parallelism && !params.has('lp')) params.set('lp', parallelism)

  const effectivePreset = Number(params.get('rtc')) === 1 ? settings.preset : Math.min(settings.preset, 11)
  const args = ['-c:v', 'libsvtav1', '-preset', String(effectivePreset), '-err_detect:v', 'explode',
    '-pix_fmt', settings.bitDepth === 10 ? 'yuv420p10le' : 'yuv420p']
  for (const [parameter, argument] of colorParameters) {
    if (!params.has(parameter)) continue
    if (colorConversion && colorConversion !== 'off') {
      throw new Error('Usa el filtro de color o las etiquetas de color avanzadas por separado.')
    }
    const value = Number(params.get(parameter))
    // Keep muxer color metadata consistent with the numeric AV1 sequence header values.
    let outputValue = String(value)
    if (parameter === 'color-range' && [0, 1].includes(value)) outputValue = ['tv', 'pc'][value]
    if (parameter === 'chroma-sample-position' && [0, 1, 2].includes(value)) outputValue = ['unspecified', 'left', 'topleft'][value]
    args.push(argument, outputValue)
  }
  if (settings.mode === 'crf') {
    const { crf } = settings
    if (!Number.isFinite(crf) || crf < 1 || crf > 63 || !Number.isInteger(crf * 4)) {
      throw new Error('Introduce un CRF de 1 a 63 en incrementos de 0,25.')
    }
    if (Number.isInteger(crf)) args.push('-crf', String(crf))
    else params.set('crf', crf)
  } else {
    args.push('-b:v', `${targetBitrate(settings, duration, audioKbps)}k`)
  }
  if (params.size) args.push('-svtav1-params', [...params].map(([key, value]) => `${key}=${value}`).join(':'))
  return args
}

function frameRateArguments(video, settings, filters) {
  if (!['vfr', 'cfr'].includes(settings.fpsMode)) throw new Error('Selecciona una cadencia de video válida.')
  const sourceRate = settings.fps === 'source'
  const rate = sourceRate ? video.frameRate : settings.fps
  const numericRate = frameRateValue(rate)
  if (!sourceRate && (!numericRate || numericRate > 240)) throw new Error('Introduce una frecuencia de hasta 240 FPS.')

  if (settings.fpsMode === 'cfr') {
    return numericRate ? ['-r:v', rate, '-fps_mode:v', 'cfr'] : ['-fps_mode:v', 'cfr']
  }
  if (!sourceRate) {
    // Keep source timestamps while selecting at most one frame in each output-rate interval.
    const bin = `*${rate}+0.000001`
    filters.push(`select=isnan(prev_selected_t)+gt(floor(t${bin})\\,floor(prev_selected_t${bin}))`)
  }
  return ['-fps_mode:v', 'vfr']
}

async function extractSubtitle(video, track, file, signal, control) {
  const srt = file.endsWith('.srt')
  try {
    await prepareMedia(control, [
      '-hide_banner', '-loglevel', 'error', '-nostdin',
      ...mediaInputArgs(track.file ? { path: track.file } : video), '-map', track.file ? '0:s:0' : `0:${track.index}`,
      '-c:s', srt ? 'copy' : 'ass', '-f', srt ? 'srt' : 'ass', file,
    ], { windowsHide: true, signal, timeout: 45_000, maxBuffer: 1024 * 1024 })
  } catch (error) {
    if (signal.aborted) throw error
    throw new Error('No se pudo preparar la pista de subtítulos de texto.')
  }
}

async function trimTextSubtitles(video, tracks, preferences, segment, workingFolder, signal, control) {
  if (!segment.start && segment.end === undefined) return tracks
  const clipped = []
  for (const [index, track] of tracks.entries()) {
    if (!textSubtitles.has(track.codec) || index === 0 && preferences?.burn === 'first') {
      clipped.push(track)
      continue
    }
    // Keep SubRip in milliseconds. Going through ASS would erase cues
    // shorter than one centisecond before clipAss can see them.
    const srt = track.codec === 'subrip'
    const file = path.join(workingFolder, `subtitle-${index}.${srt ? 'srt' : 'ass'}`)
    await extractSubtitle(video, track, file, signal, control)
    const content = await fs.readFile(file, 'utf8')
    const text = srt ? subtitleTimeline(content, 'subrip', 0, segment).text : clipAss(content, segment)
    await fs.writeFile(file, text, 'utf8')
    clipped.push({ ...track, file, codec: srt ? 'subrip' : 'ass', normalized: true, clipStart: segment.start })
  }
  return clipped
}

function ffmetadata(value) {
  return value.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/[\\=#;]/g, '\\$&')
}

function plannedChapters(video, segment, container) {
  if (!container.chapters) return []
  const names = container.chapterNames ?? []
  if (!Array.isArray(names) || names.length > 1024 || names.some(name => typeof name !== 'string')) {
    throw new Error('Introduce nombres de capítulo válidos.')
  }
  return (video.chapters || []).map((chapter, index) => ({
    title: safeTrackName(names[index]) || chapter.title,
    start: Math.max(chapter.start, segment.start), end: Math.min(chapter.end, segment.end ?? Infinity),
  })).filter(chapter => chapter.end > chapter.start)
}

function hasMp4ChapterGaps(chapters, segment, video) {
  if (!chapters.length) return false
  const knownEnd = video.videoTiming?.end === undefined
    ? undefined : video.videoTiming.end - (video.timelineStart ?? 0)
  const selectedEnd = segment.end ?? knownEnd
  const lastFrameAllowance = Math.max(0.05, video.fps > 0 ? 1 / video.fps + 0.01 : 0.10)
  return chapters.some((chapter, index) =>
    Math.abs(chapter.start - (index ? chapters[index - 1].end : segment.start)) > 0.024) ||
    (selectedEnd !== undefined && selectedEnd - chapters.at(-1).end > lastFrameAllowance)
}

function plannedPictures(video, format, keepMetadata) {
  const rows = []
  const warnings = []
  const covers = []
  const pictures = video.pictures ?? []
  if (pictures.length > 1) {
    const reason = pictures.slice(1).some(track => track.default)
      ? 'Se codificará solo el primer vídeo. Se omitirá otra pista marcada como predeterminada.'
      : 'Se codificará solo el primer vídeo. Se omitirán las demás pistas de vídeo.'
    warnings.push(reason)
    for (const [index, track] of pictures.entries()) {
      rows.push({ sourceIndex: index + 1, sourceCodec: track.codec, name: safeTrackName(track.title) || undefined,
        ...(index === 0 ? { action: 'encode', outputIndex: 1, targetCodec: 'av1' } : { action: 'omit', reason }) })
    }
  }
  for (const [index, track] of (video.covers ?? []).entries()) {
    const type = { png: 'image/png', mjpeg: 'image/jpeg' }[track.codec]
    const name = safeTrackName(track.name) || `cover${index || ''}.${track.codec === 'png' ? 'png' : 'jpg'}`
    const row = { sourceIndex: pictures.length + index + 1, sourceCodec: track.codec, name }
    rows.push(row)
    if (!type || track.timed || !keepMetadata || format === 'webm') {
      const reason = 'Se omitirá una portada o pista de miniaturas incompatible con estos ajustes.'
      warnings.push(`${reason} (${name})`)
      Object.assign(row, { action: 'omit', reason })
      continue
    }
    const reason = format === 'mp4' && (track.name || track.title)
      ? 'MP4 conserva la imagen de portada, pero no sus etiquetas de archivo.' : undefined
    if (reason) warnings.push(reason)
    covers.push({ ...track, name, mediaType: track.mediaType || type })
    Object.assign(row, { action: 'copy', targetCodec: track.codec, outputIndex: 1 + covers.length, reason })
  }
  return { rows, warnings: [...new Set(warnings)], covers }
}

// The Matroska demuxer exposes image attachments as attached_pic video.
// Mapping them as ordinary video would produce a single-frame AV1 stream.
// Use a private path independent of the embedded filename. Reattach the
// original compressed bytes, then compare their digest after multiplexing.
async function prepareCovers(video, tracks, format, folder, inputIndex, signal, control) {
  const inputs = []
  const args = []
  const expected = []
  for (const [i, cover] of tracks.pictures.covers.entries()) {
    const file = path.join(folder, `image-${i}.${cover.codec === 'png' ? 'png' : 'jpg'}`)
    const { stdout } = await prepareMedia(control, [
      '-hide_banner', '-nostdin', '-v', 'error', ...mediaInputArgs(video),
      '-map', `0:${cover.index}`, '-frames:v', '1', '-c:v', 'copy', '-f', 'image2pipe', 'pipe:1',
    ], { windowsHide: true, signal, timeout: 45000, encoding: 'buffer', maxBuffer: 32 * 1024 * 1024 })
    if (!stdout.length) throw new Error('No se pudo leer la imagen de portada.')
    await fs.writeFile(file, stdout, { flag: 'wx', signal })
    const digest = `SHA256:${createHash('sha256').update(stdout).digest('hex')}`
    if (format === 'mkv') {
      const spec = `t:${tracks.attachments.expected.length + i}`
      args.push('-attach', file, `-metadata:s:${spec}`, `filename=${cover.name}`,
        `-metadata:s:${spec}`, `mimetype=${cover.mediaType}`)
      if (cover.title) args.push(`-metadata:s:${spec}`, `title=${cover.title}`)
      expected.push({ ...cover, digest })
    } else {
      // Rebase the single image at the cut so that -ss does not discard it.
      inputs.push('-protocol_whitelist', 'file', '-itsoffset', tracks.segment.start.toFixed(6), '-i', file)
      args.push('-map', `${inputIndex + i}:v:0`, `-c:v:${i + 1}`, 'copy', `-disposition:v:${i + 1}`, 'attached_pic')
      expected.push({ codec: cover.codec, digest })
    }
  }
  return { inputs, args, expected }
}

function plannedAttachments(video, format, keepMetadata) {
  const source = video.attachments ?? []
  if (!source.length) return { args: [], expected: [], rows: [], warnings: [] }
  const keep = format === 'mkv' && keepMetadata
  const reason = format !== 'mkv' ? 'El contenedor no admite los adjuntos del origen.'
    : 'Los adjuntos se omiten cuando se desactivan los metadatos del origen.'
  const rows = source.map((track, index) => ({ sourceIndex: index + 1, name: safeTrackName(track.name) || undefined,
    sourceCodec: track.mediaType, ...(keep ? { action: 'copy', outputIndex: index + 1, targetCodec: track.mediaType }
      : { action: 'omit', reason }) }))
  const named = source.map((track, index) => safeTrackName(track.name) || `#${index + 1}`)
  return {
    args: keep ? source.flatMap((track, index) => [
      '-map', `0:${track.index}`, `-c:t:${index}`, 'copy', `-map_metadata:s:t:${index}`, `0:s:${track.index}`,
    ]) : [],
    expected: keep ? source : [], rows,
    warnings: keep ? [] : [`Se omitirán adjuntos del origen: ${named.join(', ')}.`],
  }
}

async function chapterMappings(chapters, segment, workingFolder, inputIndex) {
  if (!chapters.length) return { inputs: [], args: ['-map_chapters', '-1'], expected: [] }

  const file = path.join(workingFolder, 'chapters.ffmetadata')
  const blocks = chapters.map(({ start, end, title }) => [
    '[CHAPTER]', 'TIMEBASE=1/1000000', `START=${Math.round(start * 1_000_000)}`,
    `END=${Math.round(end * 1_000_000)}`, `title=${ffmetadata(title)}`,
  ].join('\n'))
  await fs.writeFile(file, `\x3bFFMETADATA1\n${blocks.join('\n')}\n`, 'utf8')
  return {
    inputs: ['-protocol_whitelist', 'file', '-f', 'ffmetadata', '-i', file],
    args: ['-map_chapters', String(inputIndex)],
    expected: chapters.map(({ start, end, title }) => ({
      start: start - segment.start, end: end - segment.start,
      title: title.replace(/[\x00-\x1f\x7f]/g, ' ').trim(),
    })),
  }
}

function expectedSubtitles(video, selected, subtitles) {
  return subtitles.expected.map(({ sourcePosition, ...track }) => {
    const source = selected[sourcePosition]
    return {
      ...track, sourceIndex: source.index,
      styleDigest: source.styleDigest,
      sourceArgs: mediaInputArgs(source.file ? { path: source.file } : video),
      sourceMap: source.file ? '0:s:0' : `0:${source.index}`,
    }
  })
}

function omissionWarnings(format, audio, subtitles) {
  const name = format.toUpperCase()
  const warnings = []
  if (audio.omitted.length) warnings.push(`Se omitieron pistas de audio sin códec de respaldo en ${name}: ${audio.omitted.join(', ')}.`)
  if (subtitles.omitted.length) warnings.push(`Se omitieron subtítulos incompatibles con ${name}: ${subtitles.omitted.map(safeTrackName).join(', ')}.`)
  for (const row of audio.rows) {
    if (row.channelWarning) warnings.push(`Audio ${row.sourceIndex} (${row.sourceChannels} → ${row.targetChannels}). ${row.channelWarning}`)
  }
  for (const [label, rows] of [['Audio', audio.rows], ['Subtítulos', subtitles.rows]]) {
    for (const row of rows) {
      if (row.droppedFlags?.length) warnings.push(`${label} ${row.outputIndex}. ${name} no conservará estos indicadores: ${row.droppedFlags.join(', ')}.`)
    }
  }
  return warnings
}

function unavailableTracks(choice, label) {
  const warnings = []
  const rows = []
  if (choice.unavailableIndices?.length) {
    const reason = label === 'audio' ? 'No existen las pistas de audio solicitadas.'
      : 'No existen las pistas de subtítulos solicitadas.'
    warnings.push(label === 'audio' ? `No existen las pistas de audio solicitadas: ${choice.unavailableIndices.join(', ')}.`
      : `No existen las pistas de subtítulos solicitadas: ${choice.unavailableIndices.join(', ')}.`)
    for (const sourceIndex of choice.unavailableIndices) rows.push({ action: 'omit', sourceIndex, reason })
  }
  if (choice.unavailableLanguages?.length) {
    const reason = label === 'audio' ? 'No hay pistas de audio en este idioma.'
      : 'No hay pistas de subtítulos en este idioma.'
    warnings.push(label === 'audio' ? `No hay pistas de audio en los idiomas solicitados: ${choice.unavailableLanguages.join(', ')}.`
      : `No hay pistas de subtítulos en los idiomas solicitados: ${choice.unavailableLanguages.join(', ')}.`)
    for (const language of choice.unavailableLanguages) rows.push({ action: 'omit', language, reason })
  }
  return { rows, warnings }
}

async function mp4SubtitleErrors(video, selected, subtitles, segment, { signal, control }) {
  const errors = []
  for (const [index, track] of selected.entries()) {
    if (subtitles.rows[index].targetCodec !== 'mov_text' || track.codec === 'mov_text' || track.inputError) continue
    let cues = track.cues
    if (!cues) {
      try {
        const { stdout } = await prepareMedia(control, [
          '-hide_banner', '-v', 'error', '-nostdin', ...mediaInputArgs(video),
          '-map', `0:${track.index}`, '-c:s', 'ass', '-f', 'ass', 'pipe:1',
        ], { windowsHide: true, signal, maxBuffer: 8 * 1024 * 1024, timeout: 45_000 })
        cues = subtitleTimeline(stdout, 'ass').cues
      } catch {
        signal?.throwIfAborted()
        errors.push('No se pudo revisar el contenido de los subtítulos para MP4. Usa MKV o cambia la selección.')
        continue
      }
    }
    if (overlapsSegment(cues, segment)) {
      errors.push('MP4 recortaría subtítulos superpuestos. Usa MKV o cambia la selección de subtítulos.')
    }
  }
  return [...new Set(errors)]
}

async function outsideAudioRange(video, output, segment, signal, control) {
  const start = (video.timelineStart ?? 0) + segment.start
  const end = (video.timelineStart ?? 0) + (segment.end ?? Infinity)
  const outside = new Set()
  const missing = new Set()
  for (const { timing, sourceIndex } of output.expected) {
    if (timing?.start >= end || timing?.end <= start) outside.add(sourceIndex)
    else if (!Number.isFinite(timing?.start) || !Number.isFinite(timing?.end)) missing.add(sourceIndex)
  }
  if (missing.size) {
    const empty = await packetOverlap(mediaInputArgs(video), missing, start, end, { ffprobe, probeCwd, signal, control })
    for (const index of empty) outside.add(index)
  }
  return outside
}

async function selectedTrackPlan(video, request, { signal, control } = {}) {
  const { settings, selection } = request
  const { container, video: videoSettings, audio } = settings || {}
  if (!container || !videoSettings) throw new Error('Faltan los ajustes de compresión AV1.')
  if (!formats.has(container.format)) throw new Error('Selecciona un formato de salida válido.')
  const segment = videoSegment(video, selection?.video)
  const chapters = plannedChapters(video, segment, container)
  const audioChoices = selectAudio(video, selection?.audio, request.lastAudioIndices)
  const keepMetadata = selection?.metadata !== false
  const pictures = plannedPictures(video, container.format, keepMetadata)
  const attachments = plannedAttachments(video, container.format, keepMetadata)
  const trimming = segment.start > 0 || (segment.end > 0 && (!video.duration || segment.end < video.duration))
  const audioRules = { ...audioChoices, keepMetadata, trim: trimming ? segment : undefined }
  let outputAudio = audioOutput(video, audio, container.format, audioRules)
  const errors = []
  const emptyAudio = []
  if (trimming) {
    const origin = video.timelineStart ?? 0
    if (video.videoTiming?.start >= origin + segment.end || video.videoTiming?.end <= origin + segment.start) {
      errors.push('El intervalo seleccionado no contiene imágenes de vídeo.')
    }
    try {
      const outside = await outsideAudioRange(video, outputAudio, segment, signal, control)
      if (outside.size) {
        outputAudio = audioOutput(video, audio, container.format, { ...audioRules, outside })
        video.audioTracks.forEach((track, i) => { if (outside.has(track.index)) emptyAudio.push(i + 1) })
      }
    } catch (error) {
      signal?.throwIfAborted()
      errors.push('No se pudo determinar el intervalo de una pista de audio.')
    }
  }
  const primaryAudio = outputAudio.primaryIndex === undefined ? [] : [outputAudio.primaryIndex]
  const subtitleChoices = await planSubtitles(video, selection?.subtitles, primaryAudio,
    selection?.audio, request.lastSubtitleIndices)
  const sidecarOptions = subtitleChoices.tracks.some(track => track.file) ? subtitleOptions(selection?.subtitles) : undefined
  const selectedSubtitles = []
  for (const track of subtitleChoices.tracks) {
    signal?.throwIfAborted()
    if (!track.file) {
      selectedSubtitles.push(track)
      continue
    }
    try { selectedSubtitles.push(await inspectSidecar(track, sidecarOptions)) }
    catch (error) {
      const message = error.code ? `No se pudo leer este subtítulo: ${path.basename(track.file)}.` : error.message
      selectedSubtitles.push({ ...track, inputError: message })
      errors.push(message)
    }
  }
  const previewSubtitles = selectedSubtitles.map((track, index) =>
    (segment.start || segment.end !== undefined) && textSubtitles.has(track.codec) &&
      !(index === 0 && selection?.subtitles?.burn === 'first')
      ? { ...track, sourceCodec: track.sourceCodec || track.codec, codec: track.codec === 'subrip' ? 'subrip' : 'ass', normalized: true } : track)
  const subtitles = subtitleOutput(previewSubtitles, container.format, selection?.subtitles, { keepMetadata })
  if (container.format === 'mp4') {
    if (hasMp4ChapterGaps(chapters, segment, video)) {
      errors.push('MP4 no conserva capítulos discontinuos. Usa MKV o desactiva los capítulos para esta exportación.')
    }
    errors.push(...await mp4SubtitleErrors(video, selectedSubtitles, subtitles, segment, { signal, control }))
  }
  const audioUnavailable = unavailableTracks({ ...audioChoices,
    unavailableIndices: [...new Set([...(audioChoices.unavailableIndices || []), ...outputAudio.unavailableIndices])],
  }, 'audio')
  const subtitlesUnavailable = unavailableTracks(subtitleChoices, 'subtitle')
  const warnings = [...audioUnavailable.warnings, ...subtitlesUnavailable.warnings,
    ...omissionWarnings(container.format, outputAudio, subtitles), ...attachments.warnings, ...pictures.warnings]
  if ((segment.start || segment.end !== undefined) && subtitles.expected.some(track => !textSubtitles.has(track.codec))) {
    warnings.push('El recorte puede omitir subtítulos de imagen que atraviesen sus límites. Se conservará el origen.')
  }
  if (emptyAudio.length) warnings.push(`Se omitirán pistas de audio fuera del intervalo seleccionado: ${emptyAudio.join(', ')}.`)
  if (!outputAudio.count && video.audioTracks?.length && selection?.audio?.mode !== 'none' &&
      !audioUnavailable.warnings.length && !outputAudio.omitted.length && !emptyAudio.length) {
    warnings.push('La selección dejará el video sin audio.')
  }
  const rows = { audio: [...outputAudio.rows, ...audioUnavailable.rows], subtitles: [...subtitles.rows, ...subtitlesUnavailable.rows],
    ...(pictures.rows.length ? { video: pictures.rows } : {}),
    ...(attachments.rows.length ? { attachments: attachments.rows } : {}) }
  for (const [index, track] of selectedSubtitles.entries()) {
    if (track.inputError) rows.subtitles[index].reason = track.inputError
  }
  return { segment, outputAudio, selectedSubtitles, subtitles, chapters, attachments, pictures, keepMetadata, warnings, rows, errors: [...new Set(errors)] }
}

function planId(rows, warnings) {
  return createHash('sha256').update(JSON.stringify([rows, warnings])).digest('hex')
}
async function getTrackPlan(video, request, { signal } = {}) {
  if (video.dvd) await verifyDvdTitle(video.dvd, { signal })
  const { outputAudio, segment, subtitles, attachments, pictures, warnings, errors, rows } = await selectedTrackPlan(video, request, { signal })
  const { video: options, filters, picture } = request.settings
  // Use the same validators as the actual command, prior to showing a viable plan.
  try {
    const audioKbps = await bitrateBudget(options, video, outputAudio, segment, signal)
    frameRateArguments(video, options, [])
    const dimensions = {}
    if (picture?.cropMode !== 'auto' && picture?.cropMode !== 'conservative') {
      await pictureFilters(video, picture, filters, { signal, dimensions })
      checkVideoSize(options, dimensions)
    }
    svtArguments(options, segment.duration, audioKbps, filters?.color, undefined, dimensions.width)
  } catch (error) {
    signal?.throwIfAborted()
    errors.push(error.message)
  }
  return {
    audioCount: outputAudio.count, subtitleCount: subtitles.count, burnedSubtitle: Boolean(subtitles.burn),
    attachmentCount: attachments.expected.length + pictures.covers.length,
    planId: planId(rows, warnings),
    ...(outputAudio.losslessFlacTrim ? { losslessFlacTrim: true } : {}),
    omitsTracks: warnings.length > 0, warnings, blocked: errors.length > 0, errors, tracks: rows,
  }
}

// Stream copy bypasses encoder packet statistics. Use declared rates when
// possible and a short bounded sample otherwise. Never use these estimates
// to change the requested bitrate, track choices or output.
async function copiedAudioRates(video, expected, signal, control) {
  const rates = expected.map(track => track.copied
    ? video.audioTracks.find(item => item.index === track.sourceIndex)?.bitrate * 125 || 0 : 0)
  if (video.dvd || !expected.some((track, i) => track.copied && !rates[i])) return rates
  const samples = new Map()
  try {
    const { stdout } = await prepareMedia(control, [
      '-v', 'error', '-read_intervals', '%+4', '-select_streams', 'a', ...mediaInputArgs(video),
      '-show_entries', 'packet=stream_index,size,duration_time', '-of', 'csv=p=0',
    ], { windowsHide: true, cwd: probeCwd, timeout: 4000, signal, maxBuffer: 1024 * 1024 }, ffprobe)
    for (const line of stdout.split(/\r?\n/)) {
      const [index, duration, bytes] = line.split(',').map(Number)
      if (!(duration > 0 && bytes > 0)) continue
      const sample = samples.get(index) || { seconds: 0, bytes: 0 }
      sample.seconds += duration
      sample.bytes += bytes
      samples.set(index, sample)
    }
  } catch { signal.throwIfAborted() }
  return expected.map((track, i) => {
    const sample = samples.get(track.sourceIndex)
    return track.copied && !rates[i] && sample?.seconds >= 0.5 ? sample.bytes / sample.seconds : rates[i]
  })
}

async function bitrateBudget(options, video, audio, segment, signal, control) {
  if (options.mode !== 'size' || !(segment.duration > 0)) return audio.kbps
  return copiedAudioBudget(video, audio, segment, { ffprobe, probeCwd, signal, control })
}

function checkVideoSize(options, { width, height }) {
  if (options.mode === 'crf' && (width < 64 || height < 64)) {
    throw new Error('El modo CRF requiere una imagen final de al menos 64 × 64 píxeles.')
  }
}

async function compressionPlan(video, request, workingFolder, signal, tracks, control) {
  const { settings, selection, runtime } = request
  const { container, video: videoSettings, picture, filters } = settings
  const { segment, outputAudio, selectedSubtitles, keepMetadata } = tracks
  const preparedSubtitles = await materializeSidecars(selectedSubtitles, workingFolder)
  const trimmedSubtitles = await trimTextSubtitles(video, preparedSubtitles, selection?.subtitles, segment, workingFolder, signal, control)
  const subtitles = subtitleOutput(trimmedSubtitles, container.format, selection?.subtitles, { keepMetadata })
  const chapters = await chapterMappings(tracks.chapters, segment, workingFolder, subtitles.inputs.length + 1)
  const covers = await prepareCovers(video, tracks, container.format, workingFolder,
    subtitles.inputs.length + 1 + Number(chapters.inputs.length > 0), signal, control)
  const cpu = await parallelismOptions(runtime)
  const audioKbps = await bitrateBudget(videoSettings, video, outputAudio, segment, signal, control)
  const dimensions = {}
  const filterChain = await pictureFilters(video, picture, filters, { signal, previewCount: runtime?.previewCount, control, dimensions })
  checkVideoSize(videoSettings, dimensions)
  const encoder = svtArguments(videoSettings, segment.duration, audioKbps, filters?.color, cpu.level, dimensions.width)
  if (subtitles.burn) {
    await extractSubtitle(video, subtitles.burn, path.join(workingFolder, 'burn.ass'), signal, control)
    filterChain.push('subtitles=filename=burn.ass')
  }
  const rate = frameRateArguments(video, videoSettings, filterChain)
  const fps = frameRateValue(videoSettings.fps === 'source' ? video.frameRate : videoSettings.fps)
  const decoder = runtime?.decoder === 'cpu' ? ['-hwaccel', 'none'] : runtime?.decoder === 'auto' ? ['-hwaccel', 'auto'] : []
  const logLevel = { minimal: 'error', normal: 'info', verbose: 'verbose' }[runtime?.logLevel] || 'error'
  const subtitleInputs = subtitles.inputs.flatMap(file => [
    '-protocol_whitelist', 'file',
    // A valid cut can leave the track empty. Explicitly identify that SRT.
    ...(/^subtitle-\d+\.srt$/.test(path.basename(file)) ? ['-f', 'srt'] : []), '-i', file,
  ])
  const statistics = await availableStats()
  const copiedRates = statistics.includes('-stats_mux_pre') && segment.duration > 0
    ? await copiedAudioRates(video, outputAudio.expected, signal, control) : []
  const input = [
    '-hide_banner', '-loglevel', 'level+' + logLevel, '-xerror', runtime?.keepPartial ? '-stdin' : '-nostdin', '-n',
    '-abort_on', 'empty_output',
    ...mediaInputArgs(video, [...decoder, ...cpu.input]), ...subtitleInputs, ...chapters.inputs, ...covers.inputs,
    '-map', '0:V:0', ...(filterChain.length ? [covers.inputs.length ? '-filter:v:0' : '-vf', filterChain.join(',')] : []),
    ...rate, ...encoder, ...segment.args, ...statistics,
    '-progress', 'pipe:1', '-nostats',
  ]
  const output = [
    ...outputAudio.args, ...subtitles.args, ...tracks.attachments.args, ...covers.args, '-map_metadata:g', keepMetadata ? '0:g' : '-1',
    ...(keepMetadata ? ['-map_metadata:s:v:0', '0:s:V:0'] : ['-map_metadata:s', '-1']),
    ...chapters.args,
  ]
  if (outputAudio.clipEndMs) {
    // SVT can leave the packet duration unset. Bound the last frame in the MKV
    // clock without changing the encoder time base, frame cadence or pass one.
    const lastFrameMs = fps ? Math.ceil(1000 / fps) : 'DURATION'
    const remaining = `max(1\\,${outputAudio.clipEndMs}-PTS)`
    const last = `min(if(gt(DURATION\\,0)\\,DURATION\\,${lastFrameMs})\\,${remaining})`
    output.push('-bsf:v:0', `setts=time_base=1/1000:prescale=1:duration=if(eq(NEXT_PTS\\,NOPTS)\\,${last}\\,DURATION)`)
  }
  if (container.format === 'mp4' && container.fastStart) output.push('-movflags', '+faststart')
  return {
    input, output, format: container.format, duration: segment.duration, twoPass: Boolean(videoSettings.twoPass),
    fps, constantRate: videoSettings.fpsMode === 'cfr',
    videoClock: statistics.includes('-stats_mux_pre'), audioCount: outputAudio.expected.length, copiedRates,
    filterChain,
    verification: {
      format: container.format, duration: segment.duration, segment, fps, dimensions,
      pixelFormat: videoSettings.bitDepth === 10 ? 'yuv420p10le' : 'yuv420p',
      sourceArgs: mediaInputArgs(video), sourceOrigin: video.timelineStart, sourceVideo: video.videoTiming,
      hdrSource: video.hdrSource, sourceMetadata: keepMetadata ? video.sourceMetadata : undefined,
      audio: outputAudio.expected,
      subtitles: expectedSubtitles(video, preparedSubtitles, subtitles), covers: covers.expected,
      chapters: chapters.expected, attachments: tracks.attachments.expected, burnedSubtitle: Boolean(subtitles.burn),
    },
    audioIndices: outputAudio.indices, subtitleIndices: subtitles.indices, warnings: tracks.warnings,
  }
}

async function parallelismOptions(runtime) {
  const percent = runtime?.cpuPercent
  if (!Number.isFinite(percent) || percent >= 100) return { input: [] }
  const threads = Math.max(1, Math.ceil(os.availableParallelism() * Math.max(1, percent) / 100))
  const { version } = await getEncoderCapabilities()
  const legacy = Number(version?.split('.')[0]) < 3
  return {
    level: legacy ? threads : Math.max(1, Math.ceil(percent * 6 / 100)),
    input: ['-threads', String(threads), '-filter_threads', String(threads)],
  }
}

async function firstPassArguments(input, preset) {
  if (process.platform !== 'win32' || preset !== 9) return input
  const decoderThreads = input.indexOf('-threads')
  const singleInput = decoderThreads !== -1 && input[decoderThreads + 1] === '1'
  const params = input.indexOf('-svtav1-params')
  const singleLevel = params !== -1 && /(?:^|:)lp=0*1(?::|$)/.test(input[params + 1])
  if (!singleInput && !singleLevel) return input
  const { version } = await getEncoderCapabilities()
  if (!/^4\.1\.0(?:$|[-+])/.test(version ?? '')) return input

  // SVT-AV1 4.1.0 can fail in preset 9 analysis with a single decoder
  // thread or low encoder parallelism. These two limits are independent.
  // The preset 8 analysis is compatible with the original preset for encoding.
  const analysis = [...input]
  analysis[analysis.indexOf('-preset') + 1] = '8'
  return analysis
}

const priorityClasses = {
  high: os.constants.priority.PRIORITY_HIGH,
  above: os.constants.priority.PRIORITY_ABOVE_NORMAL,
  normal: os.constants.priority.PRIORITY_NORMAL,
  below: os.constants.priority.PRIORITY_BELOW_NORMAL,
  low: os.constants.priority.PRIORITY_LOW,
}

function runEncoder(args, signal, progress, { cwd, runtime, log, control }) {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const keepPartial = runtime?.keepPartial === true
    const child = spawn(ffmpeg, args, {
      cwd, windowsHide: true, stdio: [keepPartial ? 'pipe' : 'ignore', 'pipe', 'pipe',
        args.includes('-stats_enc_pre:v:0') ? 'pipe' : 'ignore',
        args.includes('-stats_mux_pre') ? 'pipe' : 'ignore'],
      signal: keepPartial ? undefined : signal,
    })
    if (runtime?.logLevel === 'verbose') log(`FFmpeg ${JSON.stringify(args)}\n`)
    const priority = priorityClasses[runtime?.priority]
    if (priority !== undefined && child.pid) {
      try {
        os.setPriority(child.pid, priority)
      } catch {
        log('No se pudo aplicar la prioridad solicitada.\n')
      }
    }

    let stopTimer
    const stop = () => {
      child.stdin?.write('q')
      stopTimer = setTimeout(() => child.kill(), 5000)
      stopTimer.unref()
    }
    if (keepPartial) {
      child.stdin.on('error', () => {})
      signal.addEventListener('abort', stop, { once: true })
      if (signal.aborted) stop()
    }
    let processError
    let errorOutput = ''
    let mediaError = false
    const lines = createInterface({ input: child.stdout })
    lines.on('line', progress.readLine)
    if (child.stdio[3]) {
      const warmup = createInterface({ input: child.stdio[3] })
      warmup.on('error', () => log('No se pudo leer el contador de preparación.\n'))
      warmup.on('line', progress.prepared)
    }
    if (child.stdio[4]) {
      const packets = createInterface({ input: child.stdio[4] })
      packets.on('error', progress.clockUnavailable)
      packets.on('line', progress.videoPacket)
    }

    child.stderr.setEncoding('utf8')
    child.stderr.on('data', chunk => {
      // Some demuxers and decoders log errors yet return 0 even with -xerror.
      // Latch the level across chunk boundaries before rotating the diagnostic tail.
      // Ignore filenames and metadata containing the literal text "[error]".
      const recent = errorOutput.slice(-512) + chunk
      if (/(?:^|[\r\n])(?:\[[^\r\n\]]{1,240} @ [\da-fx]+\] )?\[(?:error|fatal|panic)\]/i.test(recent)) mediaError = true
      errorOutput = (errorOutput + chunk).slice(-16384)
      log(chunk)
    })
    child.on('error', error => { processError = error })
    child.on('close', code => {
      signal.removeEventListener('abort', stop)
      clearTimeout(stopTimer)
      if (signal.aborted) return reject(new Error('Se canceló la compresión.'))
      if (processError) {
        log(`${processError.message}\n`)
        if (processError.code === 'ENOENT') {
          return reject(new Error('No se encontró el motor de compresión. Revisa la instalación de NeonCompress.'))
        }
        return reject(new Error('No se pudo iniciar el motor de compresión.'))
      }
      const badParam = errorOutput.match(/Error parsing option ([a-z0-9-]+):/i)
      if (badParam) return reject(new Error(`El codificador rechazó el ajuste «${badParam[1]}».`))
      if (code !== 0) {
        if (/No such filter: '?subtitles/i.test(errorOutput)) {
          return reject(new Error('No está disponible la incrustación de subtítulos en esta instalación.'))
        }
        if (/Unknown encoder.*libsvtav1/i.test(errorOutput)) {
          return reject(new Error('No está disponible la compresión AV1 en esta instalación.'))
        }
        return reject(new Error('No se pudo completar la compresión. Consulta el registro para ver el detalle.'))
      }
      if (mediaError) {
        return reject(new Error('Se detectaron errores al leer o procesar el archivo. Se conservó el original y no se publicó la salida.'))
      }
      resolve()
    })
    try { control?.track(child) }
    catch (error) { processError = error; child.kill() }
  })
}

async function saveJobLog(runtime, output, data) {
  if (!runtime || !data) return
  const folder = runtime.logBeside ? path.dirname(output) : runtime.logFolder
  if (!folder || !path.isAbsolute(folder)) return
  const stem = path.parse(output).name.slice(0, 150)
  const log = path.join(folder, `${stem}_${randomUUID().slice(0, 8)}.log`)
  await fs.writeFile(log, data, { encoding: 'utf8', flag: 'wx' })
  return log
}

function partialFile(output, naming) {
  const { dir, name, ext } = path.parse(output)
  return path.join(dir, naming === 'after' ? `${name}${ext}.part` : `${name}.part${ext}`)
}

function preserveWindowsCreationDate(file, birthtime) {
  const command = [
    '$ErrorActionPreference = "Stop"',
    '$date = [DateTimeOffset]::Parse($env:FRAMEPRESS_OUTPUT_BIRTHTIME, [Globalization.CultureInfo]::InvariantCulture)',
    '[IO.File]::SetCreationTimeUtc($env:FRAMEPRESS_OUTPUT_FILE, $date.UtcDateTime)',
  ].join('\n')
  const executable = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  return execFileAsync(executable, ['-NoProfile', '-NonInteractive', '-Command', command], {
    env: { ...process.env, FRAMEPRESS_OUTPUT_FILE: file, FRAMEPRESS_OUTPUT_BIRTHTIME: birthtime.toISOString() },
    windowsHide: true, timeout: 8000, maxBuffer: 64 * 1024,
  })
}

const changedSourceMessage = 'El video de origen ha cambiado. Vuelve a añadirlo antes de comprimir.'
const changedOutputMessage = 'La salida cambió después de la verificación. Se conservó el original.'

async function sourceSnapshot(file) {
  const stat = await fs.lstat(file, { bigint: true }).catch(() => null)
  if (!stat?.isFile()) throw new Error(changedSourceMessage)
  return stat
}

async function verifySourceSnapshot(video, original) {
  if (video.dvd) return verifyDvdTitle(video.dvd)
  const current = await sourceSnapshot(video.path)
  if (['dev', 'ino', 'birthtimeNs', 'size', 'mtimeNs', 'ctimeNs'].some(field => current[field] !== original[field])) {
    throw new Error(changedSourceMessage)
  }
}

async function directorySnapshot(directory) {
  const snapshot = await directoryIdentity(directory)
  if (!snapshot) throw new Error('La carpeta de salida cambió durante la compresión.')
  return snapshot
}

async function flushFile(file) {
  const handle = await fs.open(file, 'r+')
  try { await handle.sync() } finally { await handle.close() }
}

async function compressVideo(video, folder, request, {
  signal, onProgress, onSaving, resolveConflict, protectedPaths = [], control, preparePublication, verifyDestination, deferBackupCleanup,
  destinationPlan,
}) {
  signal.throwIfAborted()
  await verifyDestination?.()
  const root = await directorySnapshot(folder)
  const checkRoot = async () => {
    await verifyDestination?.()
    if ((await directorySnapshot(folder)).version !== root.version) throw new Error('La carpeta de salida cambió durante la compresión.')
  }
  const progress = createProgress(onProgress, request.settings?.video?.twoPass ? 2 : 1, control?.now)
  progress.prepare()
  if (video.dvd) {
    await verifyDvdTitle(video.dvd)
    if (isDvdDestination(video.dvd, folder)) throw new Error('Elige una carpeta de salida fuera del DVD.')
  }
  const { runtime } = request
  const format = request.settings?.container?.format
  const filename = requestedFilename(video, request)
  const mode = destinationPlan?.action === 'rename' ? 'rename' : collisionMode(request)
  if (mode === 'skip' || destinationPlan) {
    const existing = path.join(await destinationFolder(video, folder, request, { create: false }), filename)
    destinationPlan?.check(video, request, existing, root)
    if (destinationPlan?.action === 'skip' || (mode === 'skip' && (await resolveOutput(existing, mode, [])).action === 'skip')) {
      return { path: existing, size: 0, skipped: true }
    }
  }
  const original = video.dvd ? null : await sourceSnapshot(video.path)
  if (original && video.sourceVersion !== undefined) {
    const version = describeFile(original).version
    if (version !== video.sourceVersion) throw new Error(changedSourceMessage)
  }
  const tracks = await selectedTrackPlan(video, request, { signal, control })
  if (tracks.errors.length) throw new Error(tracks.errors[0])
  if (tracks.warnings.length && (request.allowTrackOmissions !== true ||
      request.reviewedPlan !== undefined && request.reviewedPlan !== planId(tracks.rows, tracks.warnings))) {
    throw new Error('La exportación omitiría pistas seleccionadas. Confirma la omisión en los ajustes de exportación.')
  }
  signal.throwIfAborted()
  await checkRoot()
  const destination = await destinationFolder(video, folder, request)
  if (video.dvd && isDvdDestination(video.dvd, destination)) throw new Error('Elige una carpeta de salida fuera del DVD.')
  const directory = await directorySnapshot(destination)
  const expected = path.resolve(root.path, path.relative(folder, destination))
  if (path.relative(expected, directory.path) || (video.dvd && isDvdDestination(video.dvd, directory.path))) {
    throw new Error('La carpeta de salida cambió durante la compresión.')
  }
  const preferred = path.join(destination, filename)
  destinationPlan?.check(video, request, preferred, root, directory)
  const outputFile = destinationPlan?.file ?? preferred
  const protectedFiles = () => [...new Set([video.path, ...(video.dvd?.protectedPaths || []),
    ...(typeof protectedPaths === 'function' ? protectedPaths() : protectedPaths)])]
  const modification = runtime?.preserveDates ? original || await fs.stat(video.path) : null
  const initial = await destinationPlan?.approvedOverwrite() ?? await resolveOutput(outputFile, mode, protectedFiles, resolveConflict)
  signal.throwIfAborted()
  if (initial.action === 'skip') return { path: outputFile, size: 0, skipped: true }
  const tempFolder = path.join(destination, '.NeonCompress-' + randomUUID())
  // The Windows mkdtemp implementation rejects some valid extended paths.
  // mkdir retains the same exclusive claim and accepts a unique Unicode path.
  await fs.mkdir(tempFolder)
  const stageDirectory = await directorySnapshot(tempFolder)
  const tempFile = path.join(tempFolder, `video.${format}`)
  const statsFile = path.join(tempFolder, 'av1')
  let logData = runtime ? `NeonCompress · ${new Date().toISOString()}\nOrigen: ${video.path}\n` : ''
  const log = entry => {
    if (runtime) logData = (logData + entry).slice(-512 * 1024)
  }
  const cwd = tempFolder.length >= 248 ? path.toNamespacedPath(tempFolder) : tempFolder
  const worker = { cwd, runtime, log, control }
  let displaced
  try {
    signal.throwIfAborted()
    await control?.checkpoint()
    const plan = await compressionPlan(video, request, tempFolder, signal, tracks, control)
    let pass = []
    let analysisWarning
    if (plan.twoPass) {
      const analysis = await firstPassArguments(plan.input, request.settings.video.preset)
      if (analysis !== plan.input) {
        analysisWarning = 'La primera pasada se analizó con el preset 8 por compatibilidad. La segunda conservó el preset 9.'
        log(`${analysisWarning}\n`)
      }
      await control?.checkpoint()
      await runEncoder([...analysis, '-an', '-pass', '1', '-passlogfile', statsFile, '-f', 'null', '-'],
        signal, progress.beginPass(1, plan), worker)
      const stats = await fs.stat(`${statsFile}-0.log`).catch(() => null)
      if (!stats?.size) throw new Error('No se pudieron generar las estadísticas para la segunda pasada.')
      signal.throwIfAborted()
      pass = ['-pass', '2', '-passlogfile', statsFile]
    }
    await control?.checkpoint()
    await runEncoder([...plan.input, ...pass, ...plan.output, tempFile],
      signal, progress.beginPass(plan.twoPass ? 2 : 1, plan), worker)
    signal.throwIfAborted()
    const written = await fileIdentity(tempFile)
    const size = written?.size
    if (!size) throw new Error('El rango seleccionado no produjo un video.')
    const warnings = [...plan.warnings]
    let datesPreserved = true
    // Apply date metadata before sealing. The final pathname can refer to
    // another file after publication and must never be used for date changes.
    if (modification) {
      await fs.utimes(tempFile, modification.atime, modification.mtime).catch(() => {
        warnings.push('No se pudo conservar la fecha de modificación.')
        datesPreserved = false
      })
      if (process.platform === 'win32') {
        await preserveWindowsCreationDate(tempFile, modification.birthtime).catch(() => {
          warnings.push('No se pudo conservar la fecha de creación.')
          datesPreserved = false
        })
      }
    }
    await flushFile(tempFile)
    const staged = await sealFile(tempFile, signal)
    if (!modification && written.version !== staged.version) throw new Error(changedOutputMessage)
    if (modification && (written.size !== staged.size ||
        written.identity.split(':', 2).join(':') !== staged.identity.split(':', 2).join(':'))) throw new Error(changedOutputMessage)
    await control?.checkpoint()
    progress.verifying()
    if ((await fileIdentity(tempFile))?.version !== staged.version) throw new Error(changedOutputMessage)
    plan.verification.frames = progress.finalFrames
    const verification = await verifyOutput(tempFile, plan.verification, { ffmpeg, ffprobe, probeCwd, signal, control })
    log(`\nVerificación: ${JSON.stringify(verification)}\n`)
    let quality
    if (runtime?.compareQuality === true) {
      await control?.checkpoint()
      progress.quality()
      quality = await compareQuality({ video, file: tempFile, plan, segment: tracks.segment, settings: request.settings,
        expectedFrames: verification.videoFrames, cwd, signal, control, log })
    }
    await control?.checkpoint()
    signal.throwIfAborted()
    onSaving()
    progress.saving()
    warnings.push(...verification.warnings)
    if (quality?.warning) warnings.push(quality.warning)
    if (plan.warnings.length || quality?.warning || !datesPreserved) verification.safeToRecycle = false
    if (analysisWarning) warnings.push(analysisWarning)
    let published
    const transaction = {
      reservedByOther: destinationPlan?.reservedByOther,
      renameBase: destinationPlan?.preferred,
      async check() {
        await checkRoot()
        if ((await directorySnapshot(destination)).version !== directory.version) throw new Error('La carpeta de salida cambió durante la compresión.')
        if ((await fileIdentity(tempFile))?.version !== staged.version) throw new Error(changedOutputMessage)
      },
      prepare: (target, previous) => preparePublication?.(target, staged, previous, { path: path.dirname(target), version: directory.version }),
      retainDisplaced: backup => { displaced = backup },
      ...(process.platform === 'win32' && { claim: target => claimVerified(tempFile, target, async () => {
        signal.throwIfAborted()
        await transaction.check()
        await verifySourceSnapshot(video, original)
        signal.throwIfAborted()
      }) }),
      async commit(target) {
        const actual = await sealFile(target, signal)
        if (!samePublishedFile(staged, actual)) throw new Error(changedOutputMessage)
        published = actual
      },
    }
    // A destination can change after preflight. Never learn a user's time
    // answering a conflict dialog as the cost of publishing a file.
    const askAtPublication = resolveConflict && (conflict => {
      control?.excludeSaveTiming?.()
      return resolveConflict(conflict)
    })
    const output = await publishOutput(tempFile, outputFile, mode, initial, protectedFiles, askAtPublication, signal,
      () => verifySourceSnapshot(video, original), transaction)
    if (!output) return { path: outputFile, size: 0, skipped: true }
    log(`\nSalida: ${output}\nTamaño: ${size} bytes\n`)
    if (displaced) log(`Respaldo del destino previo: ${displaced.path}\n`)
    if (plan.warnings.length) log(`${plan.warnings.join('\n')}\n`)
    const logPath = await saveJobLog(runtime, output, logData).catch(() => {
      warnings.push('No se pudo guardar el registro de compresión.')
      return undefined
    })
    async function checkPublished() {
      if ((await fileIdentity(output))?.version !== published.version) {
        const error = new Error(changedOutputMessage)
        if (logPath) error.logPath = logPath
        throw error
      }
    }
    await checkPublished()
    const { start, end } = tracks.segment
    const trimmed = start > 0 || (end !== undefined && (!video.duration || end < video.duration))
    progress.done()
    await checkPublished()
    if (displaced && !deferBackupCleanup && await removeVerifiedBackup(displaced).catch(() => false)) displaced = undefined
    return { path: output, size, trimmed, outputSeal: published, displaced, audioIndices: plan.audioIndices, subtitleIndices: plan.subtitleIndices,
      warnings, logPath, verification, quality }
  } catch (error) {
    if (!error.displacedPath && displaced && await fileIdentity(displaced.path).catch(() => null)) {
      error.displacedPath = displaced.path
    }
    const failedCheck = error.code === 'OUTPUT_VERIFICATION_FAILED'
    if ((signal.aborted || failedCheck) && runtime?.keepPartial && (await fs.stat(tempFile).catch(() => null))?.size &&
        (await directorySnapshot(destination).catch(() => null))?.version === directory.version) {
      const partial = await claimRenamed(tempFile, partialFile(outputFile, runtime.partialNaming),
        undefined, 0, undefined, destinationPlan?.reservedByOther).catch(() => null)
      if (partial) {
        error.partialPath = partial
        log(`Se conservó la salida parcial: ${partial}\n`)
      }
    }
    log(`\n${error.message}\n`)
    if (error.displacedPath) log(`Respaldo del destino previo: ${error.displacedPath}\n`)
    if (error.verificationDetail) log(`${error.verificationDetail}\n`)
    if (error.code === 'OUTPUT_VERIFICATION_FAILED' && error.cause?.message) log(`${error.cause.message}\n`)
    const logPath = error.logPath || await saveJobLog(runtime, outputFile, logData).catch(() => undefined)
    if (logPath) error.logPath = logPath
    throw error
  } finally {
    if ((await directorySnapshot(tempFolder).catch(() => null))?.version === stageDirectory.version) {
      await fs.rm(tempFolder, { recursive: true, force: true }).catch(() => {})
    }
  }
}

module.exports = { probeVideo, createThumbnail, compressVideo, getEncoderCapabilities, getTrackPlan }
