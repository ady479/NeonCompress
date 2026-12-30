const { execFile } = require('node:child_process')
const { promisify } = require('node:util')
const { mediaInputArgs, verifyDvdTitle } = require('./dvd.cjs')
const { normalizeLanguage, safeTrackName, writeTrackTitle, trackDispositions } = require('./selection.cjs')

const run = promisify(execFile)
const ffmpeg = process.env.FRAMEPRESS_FFMPEG || 'ffmpeg'
const maximumDimension = 8192
const sizes = { down: 1, any: Infinity, '2x': 2, '3x': 3, '4x': 4 }
const strengthPresets = { ultralight: 12, light: 23, medium: 40, strong: 60, stronger: 76, verystrong: 94 }
const colorPresets = ['bt709', 'bt2020', 'smpte170m', 'bt470bg']
const sideNames = ['top', 'right', 'bottom', 'left']

function option(value, allowed, fallback, label) {
  if (value === undefined) return fallback
  if (!allowed.includes(value)) throw new Error(`${label}: opción no válida.`)
  return value
}

function number(value, fallback, minimum, maximum, label) {
  if (value === undefined) return fallback
  if (!Number.isFinite(value) || value < minimum || value > maximum) {
    throw new Error(`${label}: usa un valor de ${minimum} a ${maximum}.`)
  }
  return value
}

function parseSides(input, label) {
  return Object.fromEntries(sideNames.map(side => {
    const value = number(input?.[side], 0, 0, maximumDimension, label)
    if (!Number.isInteger(value) || label === 'Relleno' && value % 2) {
      throw new Error('Usa valores enteros para el recorte y valores pares para el relleno.')
    }
    return [side, value]
  }))
}

function even(value) {
  return Math.floor(value / 2) * 2
}

function sourceGeometry(video, rotate) {
  const [numerator, denominator] = (video.sampleAspectRatio || '1:1').split(/[:/]/).map(Number)
  let ratio = numerator / denominator
  if (!Number.isFinite(ratio) || ratio <= 0) ratio = 1
  const turns = Math.round(((video.rotation || 0) + rotate) / 90)
  const swap = Math.abs(turns % 2) === 1
  const width = video.codedWidth ?? video.width
  const height = video.codedHeight ?? video.height
  return {
    width: swap ? height : width,
    height: swap ? width : height,
    ratio: swap ? 1 / ratio : ratio,
  }
}

function rotationFilters(angle) {
  if (angle === 90) return ['transpose=clock']
  if (angle === -90) return ['transpose=cclock']
  if (angle === 180) return ['hflip', 'vflip']
  return []
}

function cropRegions(stderr, width, height) {
  const regions = []
  for (const match of stderr.matchAll(/\bcrop=(\d+):(\d+):(\d+):(\d+)/g)) {
    const [, croppedWidth, croppedHeight, x, y] = match.map(Number)
    if (croppedWidth < 16 || croppedHeight < 16 || x + croppedWidth > width || y + croppedHeight > height) continue
    regions.push({ left: x, top: y, right: width - croppedWidth - x, bottom: height - croppedHeight - y })
  }
  return regions
}

// Pause short preparation workers too. Their watchdog measures active seconds,
// otherwise an ordinary pause could silently disable cropping or lose a subtitle.
async function prepareMedia(control, args, options, program = ffmpeg) {
  if (!control?.track || !control.now) return run(program, args, options)
  await control.checkpoint()
  const deadline = control.now() + options.timeout / 1000
  const result = run(program, args, { ...options, timeout: 0 })
  control.track(result.child)
  const timer = setInterval(() => {
    if (control.now() >= deadline) result.child.kill()
  }, 500)
  try { return await result } finally { clearInterval(timer) }
}

async function detectCrop(video, geometry, prefix, conservative, signal, sampleCount, control) {
  const duration = Number(video.duration) || 0
  const positions = duration >= 3 ? [0.1, 0.4, 0.7].map(fraction => duration * fraction) : [0]
  const detect = `cropdetect=limit=${conservative ? 0.075 : 0.09}:round=2:skip=1`
  const budget = Number.isInteger(sampleCount) && sampleCount >= 10 && sampleCount <= 60 ? sampleCount : 24
  const samples = await Promise.all(positions.map(async (position, index) => {
    const frames = Math.floor(budget / positions.length) + Number(index < budget % positions.length)
    try {
      const { stderr } = await prepareMedia(control, [
        '-hide_banner', '-nostdin', '-loglevel', 'info',
        ...mediaInputArgs(video, ['-ss', position.toFixed(3)]),
        '-map', '0:V:0', '-vf', [...prefix, detect].join(','),
        '-frames:v', String(frames), '-an', '-f', 'null', '-',
      ], { windowsHide: true, signal, timeout: 25_000, maxBuffer: 512 * 1024 })
      return cropRegions(stderr, geometry.width, geometry.height).at(-1)
    } catch (error) {
      if (signal?.aborted) throw error
      return undefined
    }
  }))

  const valid = samples.filter(Boolean)
  const empty = { top: 0, right: 0, bottom: 0, left: 0 }
  if (!valid.length) return empty
  if (conservative) {
    if (valid.length !== samples.length) return empty
    return Object.fromEntries(sideNames.map(side => {
      const minimum = Math.min(...valid.map(region => region[side]))
      return [side, minimum >= 4 ? minimum : 0]
    }))
  }

  const weight = candidate => valid.filter(region => (
    sideNames.every(side => Math.abs(region[side] - candidate[side]) <= 2)
  )).length
  return valid.toSorted((a, b) => weight(b) - weight(a)
    || sideNames.reduce((sum, side) => sum + a[side] - b[side], 0))[0]
}

function scaledGeometry(picture, width, height, ratio) {
  const mode = option(picture.sizeMode, ['source', 'fit', 'manual'], 'source', 'Tamaño')
  const policy = option(picture.scaling, Object.keys(sizes), 'down', 'Límite de escalado')
  const baseWidth = width * (picture.anamorphic === true ? 1 : ratio)
  const limit = sizes[policy]
  const targetWidth = number(picture.width, Math.min(maximumDimension, baseWidth), 64, maximumDimension, 'Ancho')
  const targetHeight = number(picture.height, Math.min(maximumDimension, height), 64, maximumDimension, 'Altura')
  if (mode !== 'source' && (!Number.isInteger(targetWidth) || !Number.isInteger(targetHeight) || targetWidth % 2 || targetHeight % 2)) {
    throw new Error('Usa dimensiones pares de 64 a 8192 píxeles.')
  }
  let factor = Math.min(limit, maximumDimension / baseWidth, maximumDimension / height)

  if (mode === 'manual') {
    return {
      width: Math.max(16, even(Math.min(targetWidth, baseWidth * limit))),
      height: Math.max(16, even(Math.min(targetHeight, height * limit))),
      targetWidth, targetHeight,
    }
  }

  if (mode === 'fit') factor = Math.min(factor, targetWidth / baseWidth, targetHeight / height)
  if (mode === 'source') factor = Math.min(1, factor)
  return {
    width: Math.max(16, even(baseWidth * factor)),
    height: Math.max(16, even(height * factor)),
    targetWidth, targetHeight,
  }
}

function paddingGeometry(picture, geo) {
  const mode = option(picture.paddingMode, ['none', 'fill', 'width', 'height', 'manual'], 'none', 'Relleno')
  if (mode === 'none') return null

  let { width, height } = geo
  let left
  let top
  if (mode === 'manual') {
    const sides = parseSides(picture.padding, 'Relleno')
    left = even(sides.left)
    top = even(sides.top)
    width += left + even(sides.right)
    height += top + even(sides.bottom)
  } else {
    if (mode === 'fill' || mode === 'width') width = Math.max(width, even(geo.targetWidth))
    if (mode === 'fill' || mode === 'height') height = Math.max(height, even(geo.targetHeight))
    left = even((width - geo.width) / 2)
    top = even((height - geo.height) / 2)
  }

  if (width > maximumDimension || height > maximumDimension) {
    throw new Error(`El tamaño con relleno supera ${maximumDimension} px.`)
  }
  if (width === geo.width && height === geo.height) return null
  return { width, height, left, top }
}

function estimatedPixels(video, picture = {}) {
  const geometry = sourceGeometry(video, picture.rotation || 0)
  const { width, height, ratio } = geometry
  if (!width || !height) return 1920 * 1080
  // Before crop detection, reserve room for the original decoder and for
  // the largest frame allowed by the same scaler and padding rules.
  const scaled = scaledGeometry(picture, width, height, ratio)
  const target = paddingGeometry(picture, scaled) || scaled
  return Math.max(width * height, target.width * target.height)
}

function paddingFilter(picture, padded) {
  if (!padded) return null
  const { width, height, left, top } = padded
  const color = picture.paddingColor ?? '#000000'
  if (typeof color !== 'string' || !/^#[0-9a-f]{6}$/i.test(color)) throw new Error('El color de relleno no es válido.')
  return `pad=${width}:${height}:${left}:${top}:color=0x${color.slice(1)}`
}

function cadenceFilters(filters) {
  const chain = []
  const detelecine = option(filters.detelecine, ['off', 'default', 'custom'], 'off', 'Detelecine')
  if (detelecine === 'default') chain.push('detelecine=pattern=23')
  if (detelecine === 'custom') {
    const pattern = filters.detelecinePattern
    if (typeof pattern !== 'string' || !/^[0-3]{1,24}$/.test(pattern) || !/[23]/.test(pattern)) {
      throw new Error('El patrón de detelecine admite de 1 a 24 dígitos del 0 al 3 e incluye un 2 o un 3.')
    }
    chain.push(`detelecine=pattern=${pattern}`)
  }
  const deinterlace = option(filters.deinterlace, ['off', 'yadif', 'bwdif', 'decomb'], 'off', 'Desentrelazado')
  if (deinterlace === 'decomb') chain.push('bwdif=mode=send_frame:deint=interlaced')
  else if (deinterlace !== 'off') chain.push(`${deinterlace}=mode=send_frame:deint=all`)
  return chain
}

function filterStrength(value, custom, label) {
  const preset = option(value, ['off', ...Object.keys(strengthPresets), 'custom'], 'off', label)
  if (preset === 'off') return 0
  return preset === 'custom' ? number(custom, 40, 0, 100, label) : strengthPresets[preset]
}

function cleanupFilters(filters) {
  const chain = []
  const deblock = filterStrength(filters.deblock, filters.deblockStrength, 'Reducción de bloques')
  if (deblock) {
    const edge = (deblock / 200).toFixed(3)
    const detail = (deblock / 400).toFixed(3)
    chain.push(`deblock=filter=${deblock <= 40 ? 'weak' : 'strong'}:alpha=${edge}:beta=${detail}:gamma=${detail}:delta=${detail}:planes=7`)
  }

  const denoise = option(filters.denoise, ['off', 'hqdn3d', 'nlmeans'], 'off', 'Reducción de ruido')
  if (denoise === 'hqdn3d') chain.push(`hqdn3d=luma_spatial=${number(filters.denoiseStrength, 4, 0, 30, 'Reducción de ruido')}`)
  if (denoise === 'nlmeans') chain.push(`nlmeans=s=${number(filters.denoiseStrength, 3, 1, 30, 'Reducción de ruido')}`)
  const chroma = filterStrength(filters.chroma, filters.chromaStrength, 'Reducción de ruido cromático')
  if (chroma) chain.push(`chromanr=thres=${Math.max(1, chroma * 2)}`)
  return chain
}

function enhancementFilters(video, filters) {
  const chain = []
  const sharpen = option(filters.sharpen, ['off', 'unsharp', 'lapsharp'], 'off', 'Nitidez')
  if (sharpen !== 'off') {
    const strength = number(filters.sharpenStrength, 40, 0, 100, 'Nitidez')
    if (strength && sharpen === 'unsharp') chain.push(`unsharp=luma_amount=${strength / 50}`)
    if (strength && sharpen === 'lapsharp') {
      const edge = Math.round(strength / 10)
      const center = 16 + 4 * edge
      chain.push(`convolution=0m='0 ${-edge} 0 ${-edge} ${center} ${-edge} 0 ${-edge} 0':0rdiv=0.0625`)
    }
  }

  let color = option(filters.color, ['off', ...colorPresets, 'custom'], 'off', 'Espacio de color')
  if (color === 'custom') color = option(filters.colorCustom, colorPresets, 'bt709', 'Espacio de color personalizado')
  if (color !== 'off') chain.push(colorFilter(video, color))
  if (filters.grayscale === true) chain.push('hue=s=0')
  return chain
}

function colorFilter(video, color) {
  if (['smpte2084', 'arib-std-b67'].includes(video.colorTransfer)) {
    throw new Error('La conversión de color de esta pestaña es para video SDR. Desactívala para conservar HDR.')
  }
  const inputSpace = (video.codedHeight ?? video.height) >= 720 ? 'bt709' : 'smpte170m'
  const source = `iall=${inputSpace}`
  const overrides = [
    ['ispace', video.colorSpace, [...colorPresets, 'bt2020nc', 'smpte240m', 'fcc', 'ycgco']],
    ['iprimaries', video.colorPrimaries, [...colorPresets, 'smpte240m', 'bt470m', 'film', 'smpte431', 'smpte432']],
    ['itrc', video.colorTransfer, ['bt709', 'smpte170m', 'smpte240m', 'gamma22', 'gamma28', 'bt2020-10', 'bt2020-12', 'linear', 'iec61966-2-1']],
  ].filter(([, value, allowed]) => allowed.includes(value))
    .map(([key, value]) => `${key}=${value === 'bt2020' && key === 'ispace' ? 'bt2020nc' : value}`)
  return `colorspace=${[source, ...overrides, `all=${color}`].join(':')}`
}

async function pictureFilters(video, picture = {}, filters = {}, { signal, previewCount, control, dimensions } = {}) {
  const rotation = option(picture.rotation, [0, 90, -90, 180], 0, 'Rotación')
  const geometry = sourceGeometry(video, rotation)
  const rotationChain = rotationFilters(rotation)
  if (picture.flipH === true) rotationChain.push('hflip')
  if (picture.flipV === true) rotationChain.push('vflip')
  const chain = [...cadenceFilters(filters), ...rotationChain]

  const cropMode = option(picture.cropMode, ['none', 'auto', 'conservative', 'manual'], 'none', 'Recorte')
  let { width, height } = geometry
  if (cropMode !== 'none') {
    const crop = cropMode === 'manual'
      ? parseSides(picture.crop, 'Recorte')
      : await detectCrop(video, geometry, rotationChain, cropMode === 'conservative', signal, previewCount, control)
    const { top, right, bottom, left } = crop
    width -= left + right
    height -= top + bottom
    if (width < 16 || height < 16) throw new Error('El recorte debe dejar una imagen de al menos 16 × 16 px.')
    if (top || right || bottom || left) chain.push(`crop=${width}:${height}:${left}:${top}:exact=1`)
  }

  chain.push(...cleanupFilters(filters))
  const scaled = scaledGeometry(picture, width, height, geometry.ratio)
  if (scaled.width !== width || scaled.height !== height) {
    chain.push(`scale=${scaled.width}:${scaled.height}:flags=lanczos`)
  }
  if (picture.anamorphic !== true && (scaled.width !== width || scaled.height !== height || geometry.ratio !== 1)) {
    chain.push('setsar=1')
  }
  chain.push(...enhancementFilters(video, filters))
  const padded = paddingGeometry(picture, scaled)
  const padding = paddingFilter(picture, padded)
  if (dimensions) {
    dimensions.width = (padded || scaled).width
    dimensions.height = (padded || scaled).height
    // scale preserves display ratio by adjusting the pixel aspect ratio.
    // pad adds pixels without changing their shape.
    dimensions.sar = picture.anamorphic === true
      ? geometry.ratio * width * scaled.height / (height * scaled.width) : 1
  }
  if (padding) chain.push(padding)
  // vflip can expose the same pixels through a negative row stride, which
  // SVT rejects. Materialize the final rows without scaling or changing SAR.
  if (rotationChain.includes('vflip') || Math.abs((video.rotation || 0) % 360) === 180) chain.push('copy')
  return chain
}

async function previewFrame(video, picture, filters, { signal, previewCount } = {}) {
  signal?.throwIfAborted()
  if (video.dvd) await verifyDvdTitle(video.dvd)
  const chain = await pictureFilters(video, picture, filters, { signal, previewCount })
  const duration = Number(video.duration)
  const seeksSafely = filters?.detelecine === undefined || filters.detelecine === 'off'
  const position = seeksSafely && Number.isFinite(duration) && duration > 0 ? (duration * 0.2).toFixed(3) : '0'
  chain.push("scale=w='max(2,2*trunc(min(880,500*dar)/2))':h='max(2,2*trunc(min(500,880/dar)/2))'", 'setsar=1')

  try {
    const { stdout } = await run(ffmpeg, [
      '-hide_banner', '-nostdin', '-loglevel', 'error',
      ...mediaInputArgs(video, ['-ss', position]), '-map', '0:V:0', '-vf', chain.join(','),
      '-frames:v', '1', '-an', '-c:v', 'mjpeg', '-q:v', '3', '-threads:v', '1', '-f', 'image2pipe', '-',
    ], { windowsHide: true, signal, timeout: 20_000, encoding: 'buffer', maxBuffer: 2 * 1024 * 1024 })
    if (!stdout.length) throw new Error('No hay un fotograma disponible.')
    return `data:image/jpeg;base64,${stdout.toString('base64')}`
  } catch (error) {
    if (signal?.aborted) throw error
    throw new Error('No se pudo generar la vista previa de este video.')
  }
}

const sampleRates = [8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000, 88200, 96000, 176400, 192000]
const surroundRates = [32000, 44100, 48000]
const ac3Rates = [32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384, 448, 512, 576, 640]
const mp3Rates = [8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320]
const encoders = {
  aac: { name: 'aac', rates: [7350, 64000, ...sampleRates.filter(rate => rate <= 96000)], maxBitrate: 768 },
  ac3: { name: 'ac3', channels: 6, rates: surroundRates, bitrates: ac3Rates, minPerChannel: 32 },
  eac3: { name: 'eac3', channels: 6, rates: surroundRates, minPerChannel: 32 },
  truehd: { name: 'truehd', channels: 6, rates: sampleRates.filter(rate => rate >= 44100), bits: 24, sampleFormat: 's32p', experimental: true },
  mp3: { name: 'libmp3lame', channels: 2, rates: sampleRates.filter(rate => rate <= 48000), bitrates: mp3Rates },
  opus: { name: 'libopus', rates: [8000, 12000, 16000, 24000, 48000], maxBitrate: 512 },
  vorbis: { name: 'libvorbis', rates: sampleRates.filter(rate => rate <= 48000), maxBitrate: 500 },
  flac16: { name: 'flac', bits: 16, sampleFormat: 's16' },
  flac24: { name: 'flac', bits: 24, sampleFormat: 's32' },
  alac16: { name: 'alac', bits: 16, sampleFormat: 's16p' },
  alac24: { name: 'alac', bits: 24, sampleFormat: 's32p' },
  pcm16: { name: 'pcm_s16le', bits: 16 },
  pcm24: { name: 'pcm_s24le', bits: 24 },
}
const encoderNames = Object.keys(encoders)
const { encodedFormats, copiedFormats } = require('../shared/audio-formats.json')
const { planFlags } = require('./track-policy.cjs')
const copyTypes = [...new Set(Object.values(copiedFormats).flat())]

function audioType(track) {
  if (track.codec === 'dts' && /(?:dts.hd|xll|xbr)/i.test(track.profile || '')) return 'dtshd'
  if (track.codec?.startsWith('pcm_')) return 'pcm'
  return track.codec
}

function matchesAudioTracks(tracks, source) {
  if (source === 'all') return tracks
  if (source === 'first') return tracks.slice(0, 1)
  if (Number.isInteger(source) && source >= 0) return tracks.slice(source, source + 1)
  throw new Error('La pista de origen no es válida.')
}

function nearest(value, allowed) {
  return allowed.reduce((best, candidate) => Math.abs(candidate - value) < Math.abs(best - value) ? candidate : best)
}

function chooseAudioCodec(selection, source, copyAllow, fallback, format) {
  const codec = option(selection.codec, ['copy', ...encoderNames], 'aac', 'Códec de audio')
  if (codec !== 'copy' && encodedFormats[format].includes(codec)) return codec
  if (codec === 'copy') {
    const request = option(selection.copyType, ['auto', ...copyTypes], 'auto', 'Tipo de copia de audio')
    const actual = audioType(source)
    const matches = request === 'auto' ? copyAllow.includes(actual) : request === actual
    if (matches && copiedFormats[format].includes(actual)) return 'copy'
  }
  return fallback
}

function audioBitrate(codec, encoder, requested, sampleRate, channels) {
  const minimum = (encoder.minPerChannel || 0) * channels
  let bitrate = Math.max(requested, minimum)
  let maximum = encoder.maxBitrate ?? Infinity
  if (codec === 'mp3') {
    maximum = sampleRate <= 12000 ? 64 : sampleRate <= 24000 ? 160 : 320
  }
  if (codec === 'vorbis') {
    const minPerChannel = sampleRate < 32000 ? 16 : 32
    const maxPerChannel = sampleRate <= 12000 ? 32 : sampleRate < 32000 ? 64 : 160
    bitrate = Math.max(bitrate, minPerChannel * channels)
    maximum = Math.min(maximum, maxPerChannel * channels)
  }
  if (encoder.bitrates) {
    return nearest(bitrate, encoder.bitrates.filter(value => value >= minimum && value <= maximum))
  }
  return Math.min(bitrate, maximum)
}

// Mapping family 1 accepts one canonical speaker layout per channel count.
// In particular, coercing 2.1 to 3.0 drops LFE. Preserve those three signals
// in 5.1 instead, leaving the other speakers silent. Never infer a matrix for
// an unknown layout and silently reroute a surround or commentary channel.
const opusLayouts = ['', 'mono', 'stereo', '3.0', 'quad', '5.0', '5.1', '6.1', '7.1']
const opusMaps = {
  '2.1': [6, 'pan=5.1|FL=FL|FR=FR|LFE=LFE'],
  '4.0': [5, 'pan=5.0|FL=FL|FR=FR|FC=FC|BL=0.70710678*BC|BR=0.70710678*BC'],
  'quad(side)': [4, 'pan=quad|FL=FL|FR=FR|BL=SL|BR=SR'],
  '5.0(side)': [5, 'pan=5.0|FL=FL|FR=FR|FC=FC|BL=SL|BR=SR'],
  '5.1(side)': [6, 'pan=5.1|FL=FL|FR=FR|FC=FC|LFE=LFE|BL=SL|BR=SR'],
}

function encodedAudioArgs(args, specifier, selection, source, codec) {
  const encoder = encoders[codec]
  const requestedChannels = option(selection.channels, [0, 1, 2, 6, 8], 0, 'Canales')
  const sourceChannels = source.channels || 2
  let channels = Math.min(requestedChannels || sourceChannels, encoder.channels ?? 8)
  const rate = option(selection.sampleRate, [0, ...sampleRates], 0, 'Frecuencia de muestreo')
  const inputRate = rate || source.sampleRate || 48000
  const outputRate = encoder.rates ? nearest(inputRate, encoder.rates) : inputRate
  const gain = number(selection.gain, 0, -20, 20, 'Ganancia')
  const drc = selection.drc ? number(selection.drc, 0, 1, 4, 'Compresión dinámica de audio') : 0
  const normalizeLufs = selection.normalizeLufs == null ? null
    : number(selection.normalizeLufs, null, -24, -12, 'Nivel objetivo de audio')
  const filters = []
  let layout
  if (codec === 'opus' && channels > 2) {
    if (sourceChannels === channels && source.layout && source.layout !== opusLayouts[channels]) {
      const mapping = opusMaps[source.layout]
      if (!mapping || requestedChannels && requestedChannels !== mapping[0]) {
        throw new Error('Opus no puede conservar esta distribución de canales. Elige otro códec o selecciona una mezcla compatible.')
      }
      channels = mapping[0]
      filters.push(mapping[1])
    }
    layout = opusLayouts[channels]
    args.push(`-channel_layout:${specifier}`, layout)
  }
  if (drc > 1) filters.push(`acompressor=threshold=0.125:ratio=${drc}:attack=20:release=250`)
  if (gain) filters.push(`volume=${gain}dB`)
  if (normalizeLufs !== null) {
    // Represent source discontinuities in the samples before loudnorm.
    // Its last partial 100 ms block can otherwise advance the clock by a
    // whole block. Retain the original offset and count actual samples.
    filters.push('aresample=async=1:min_hard_comp=0.005', `loudnorm=I=${normalizeLufs}:LRA=11:TP=-1.5`,
      'asetpts=STARTPTS+N/SR/TB')
  }

  args.push(`-c:${specifier}`, encoder.name)
  if (requestedChannels || channels !== sourceChannels) args.push(`-ac:${specifier}`, String(channels))
  if (rate || outputRate !== inputRate || normalizeLufs !== null) args.push(`-ar:${specifier}`, String(outputRate))
  if (filters.length) args.push(`-filter:${specifier}`, filters.join(','))
  if (encoder.sampleFormat) args.push(`-sample_fmt:${specifier}`, encoder.sampleFormat)
  if (encoder.bits === 24) args.push(`-bits_per_raw_sample:${specifier}`, '24')
  if (encoder.experimental) args.push(`-strict:${specifier}`, '-2')
  if (codec === 'opus' && channels > 2) args.push(`-mapping_family:${specifier}`, '1')
  const expected = {
    codec: { libmp3lame: 'mp3', libopus: 'opus', libvorbis: 'vorbis' }[encoder.name] || encoder.name,
    channels, layout, sampleRate: codec === 'opus' ? 48000 : outputRate,
  }
  if (encoder.bits) {
    const raw = outputRate * encoder.bits * channels / 1000
    return { ...expected, kbps: codec.startsWith('pcm') ? raw : Math.round(raw * 0.65) }
  }

  const requested = Math.round(number(selection.bitrate, 160, 8, 1024, 'Tasa de bits de audio'))
  const bitrate = audioBitrate(codec, encoder, requested, outputRate, channels)
  args.push(`-b:${specifier}`, `${bitrate}k`)
  return { ...expected, kbps: bitrate }
}

function copiedPacketFilter(source, endMs) {
  // Matroska adds Opus CodecDelay when writing timestamps. A packet whose
  // presentation begins outside the requested interval is entirely post-roll.
  const delayMs = source.codec === 'opus' ? Math.round((source.initialPadding || 0) * 1000 / 48000) : 0
  const stop = Math.max(1, endMs - delayMs)
  const duration = `min(DURATION\\,max(1\\,${stop}-PTS))`
  const dropPostRoll = delayMs ? `,noise=drop=gte(pts\\,${stop})` : ''
  return `setts=time_base=1/1000:prescale=1:duration=${duration}${dropPostRoll}`
}

function audioOutput(video, audio = {}, format = 'mkv', automatic = {}) {
  const container = option(format, Object.keys(encodedFormats), 'mkv', 'Contenedor')
  const requestedFallback = option(audio.fallback, ['none', ...encoderNames], 'aac', 'Códec de respaldo')
  const defaultFallback = container === 'webm' ? 'opus' : 'aac'
  const fallback = requestedFallback === 'none' || encodedFormats[container].includes(requestedFallback)
    ? requestedFallback : defaultFallback
  const copyAllow = audio.copyAllow ?? copyTypes
  if (!Array.isArray(copyAllow) || copyAllow.some(codec => !copyTypes.includes(codec))) {
    throw new Error('La lista de formatos de copia no es válida.')
  }
  let tracks = audio.tracks ?? [{ source: 'first', codec: defaultFallback }]
  if (!Array.isArray(tracks) || tracks.length > 32) throw new Error('Configura un máximo de 32 selecciones de audio.')
  if (automatic.indices) {
    const rules = tracks
    tracks = automatic.indices.flatMap(ordinal => {
      const source = ordinal - 1
      const exact = rules.filter(rule => rule?.source === source || source === 0 && rule?.source === 'first')
      const matching = exact.length ? exact : rules.filter(rule => rule?.source === 'all')
      return matching.length ? matching.map(rule => ({ codec: defaultFallback, ...rule, source }))
        : { source, codec: 'copy', copyType: 'auto' }
    })
  }

  const mapped = []
  const omitted = new Set()
  const unavailableIndices = new Set()
  const rows = []
  for (const selection of tracks) {
    if (!selection || typeof selection !== 'object') throw new Error('La configuración de audio no es válida.')
    const matches = matchesAudioTracks(video.audioTracks || [], selection.source ?? 'first')
    if (!matches.length && Number.isInteger(selection.source)) unavailableIndices.add(selection.source + 1)
    for (const source of matches) {
      const codec = chooseAudioCodec(selection, source, copyAllow, fallback, container)
      const ordinal = video.audioTracks.indexOf(source) + 1
      const row = { sourceIndex: ordinal, sourceCodec: source.codec, language: normalizeLanguage(source.language) || undefined,
        name: safeTrackName(selection.name || source.title) || undefined }
      rows.push(row)
      if (automatic.outside?.has(source.index)) {
        row.action = 'omit'
        row.reason = 'Esta pista de audio no contiene muestras dentro del intervalo seleccionado.'
        continue
      }
      if (codec === 'none') {
        omitted.add(ordinal)
        row.action = 'omit'
        row.reason = 'No hay un códec de respaldo compatible.'
        continue
      }
      if (mapped.length >= 64) throw new Error('El archivo puede tener un máximo de 64 pistas de audio.')
      mapped.push({ selection, source, codec, ordinal, row })
    }
  }

  const args = []
  const expected = []
  const indices = new Set()
  const sourceDefault = mapped.find(track => track.source.default)
  const keepMetadata = automatic.keepMetadata !== false
  const trimming = container === 'mkv' && Boolean(automatic.trim)
  const losslessFlacTrim = trimming && mapped.some(({ source, codec }) => codec === 'copy' && source.codec === 'flac')
  const hasFlac = losslessFlacTrim || mapped.some(({ codec }) => codec === 'flac16' || codec === 'flac24')
  const clipEndMs = trimming && hasFlac && automatic.trim.duration > 0
    ? Math.max(1, Math.round(automatic.trim.duration * 1000)) : 0
  let kbps = 0
  for (const [outputIndex, { selection, source, codec, ordinal, row }] of mapped.entries()) {
    const specifier = `a:${outputIndex}`
    const isDefault = sourceDefault ? source.default && !indices.has(ordinal) : outputIndex === 0
    const dispositions = planFlags(trackDispositions(source, isDefault), container, row)
    indices.add(ordinal)
    args.push('-map', `0:${source.index}`, `-disposition:${specifier}`, dispositions)
    if (keepMetadata) args.push(`-map_metadata:s:${specifier}`, `0:s:${source.index}`)
    const language = (container === 'mp4' || video.dvd || !keepMetadata) && normalizeLanguage(source.language)
    if (language) args.push(`-metadata:s:${specifier}`, `language=${language}`)
    const losslessTrim = codec === 'copy' && losslessFlacTrim && source.codec === 'flac'
    const packetFilter = codec === 'copy' && !losslessTrim && clipEndMs ? copiedPacketFilter(source, clipEndMs) : undefined
    let result = { codec: source.codec, channels: source.channels, sampleRate: source.sampleRate, kbps: source.bitrate || 0 }
    if (losslessTrim) {
      // Output-side -ss/-t can cut decoded samples, but stream copy can only
      // select whole FLAC blocks. Preserve the input rate, layout and depth.
      // Ignore gain, downmix or resampling left over from an older rule.
      args.push(`-c:${specifier}`, 'flac')
      if (source.bitsPerSample > 24) args.push(`-strict:${specifier}`, '-2', `-bits_per_raw_sample:${specifier}`, '32')
      result.bitsPerSample = source.bitsPerSample
    } else if (codec === 'copy') {
      args.push(`-c:${specifier}`, 'copy')
      if (packetFilter) args.push(`-bsf:${specifier}`, packetFilter)
    } else {
      result = encodedAudioArgs(args, specifier, selection, source, codec)
    }
    const title = writeTrackTitle(args, specifier, container, source, automatic.names?.[outputIndex] || selection.name, keepMetadata)
    kbps += result.kbps
    Object.assign(row, {
      action: codec === 'copy' && !losslessTrim ? 'copy' : 'encode', outputIndex: outputIndex + 1,
      targetCodec: result.codec, sourceChannels: source.channels, targetChannels: result.channels,
      sourceLayout: source.layout, targetLayout: codec === 'copy' ? source.layout : result.layout,
      sourceRate: source.sampleRate, targetRate: result.sampleRate,
    })
    row.name = safeTrackName(title) || undefined
    if (losslessTrim) row.reason = 'Recorte FLAC sin pérdida de muestras.'
    else if (selection.codec && selection.codec !== codec) row.reason = 'Se aplicará el códec de respaldo.'
    else if (codec === 'copy' && (selection.drc || selection.normalizeLufs != null)) {
      row.reason = 'La copia de audio no aplica compresión dinámica ni normalización.'
    }
    if (source.channels > result.channels || codec !== 'copy' && selection.channels > result.channels) {
      row.channelWarning = 'Se reducirán los canales de audio. Elige un códec compatible para conservarlos.'
    } else if (result.layout && source.layout && source.layout !== result.layout && !selection.channels) {
      row.reason = 'Se adaptará la distribución de los canales de audio para Opus.'
      if (result.channels !== source.channels) row.channelWarning = row.reason
    }
    expected.push({
      codec: result.codec, channels: result.channels, sampleRate: result.sampleRate, bitsPerSample: result.bitsPerSample, kbps: result.kbps,
      sourceIndex: source.index, timing: source.timing, losslessTrim, copied: codec === 'copy' && !losslessTrim, packetFilter,
      language: language || (keepMetadata ? source.language : undefined),
      title,
      flags: row.flags, layout: row.targetLayout,
    })
  }
  const omittedTracks = [...omitted]
    .map(ordinal => safeTrackName(video.audioTracks[ordinal - 1].title) || `#${ordinal}`)
  return {
    args: args.length ? args : ['-an'], kbps, indices: [...indices], omitted: omittedTracks, expected, rows,
    count: mapped.length, primaryIndex: sourceDefault?.ordinal ?? mapped[0]?.ordinal,
    losslessFlacTrim, clipEndMs, unavailableIndices: [...unavailableIndices],
  }
}

module.exports = { pictureFilters, audioOutput, previewFrame, estimatedPixels, prepareMedia }
