export const containers = [
  { value: 'mkv', label: 'MKV' },
  { value: 'mp4', label: 'MP4' },
  { value: 'webm', label: 'WebM' },
] as const

export const passthroughTypes = [
  'aac', 'ac3', 'eac3', 'truehd', 'dts', 'dtshd', 'mp2', 'mp3', 'opus', 'vorbis', 'flac', 'alac', 'pcm',
] as const

export const audioEncoders = [
  'aac', 'ac3', 'eac3', 'truehd', 'mp3', 'opus', 'vorbis', 'flac16', 'flac24', 'alac16', 'alac24', 'pcm16', 'pcm24',
] as const

const strengthPresets = ['off', 'ultralight', 'light', 'medium', 'strong', 'stronger', 'verystrong', 'custom'] as const
const colors = ['off', 'bt709', 'bt2020', 'smpte170m', 'bt470bg', 'custom'] as const
const tunes = ['auto', 'vq', 'psnr', 'ssim', 'ms-ssim'] as const

type FrameEdges = { top: number; right: number; bottom: number; left: number }
type AudioEncoder = typeof audioEncoders[number]
type PassthroughType = typeof passthroughTypes[number]

export type AudioStream = {
  default?: boolean
  index: number
  codec: string
  profile?: string
  bitrate?: number
  sampleRate?: number
  channels?: number
  layout?: string
  language?: string
  title?: string
}

export type AudioTrack = {
  source: 'all' | 'first' | number
  codec: 'copy' | AudioEncoder
  copyType: 'auto' | PassthroughType
  name: string
  bitrate: number
  channels: 0 | 1 | 2 | 6 | 8
  sampleRate: number
  gain: number
  drc: number
  normalizeLufs: number | null
}

export type Av1Settings = {
  container: { format: typeof containers[number]['value']; chapters: boolean; fastStart: boolean; chapterNames: string[] }
  video: {
    mode: 'crf' | 'bitrate' | 'size'
    crf: number
    preset: number
    bitrate: number
    size: number
    bitDepth: 8 | 10
    tune: typeof tunes[number]
    profile: 'auto' | 'main'
    level: string
    fps: string
    fpsMode: 'vfr' | 'cfr'
    fastDecode: boolean
    params: string
    twoPass: boolean
  }
  picture: {
    rotation: 0 | 90 | -90 | 180
    flipH: boolean
    flipV: boolean
    cropMode: 'none' | 'auto' | 'conservative' | 'manual'
    crop: FrameEdges
    sizeMode: 'source' | 'fit' | 'manual'
    width: number
    height: number
    scaling: 'down' | 'any' | '2x' | '3x' | '4x'
    anamorphic: boolean
    paddingMode: 'none' | 'fill' | 'width' | 'height' | 'manual'
    padding: FrameEdges
    paddingColor: string
  }
  filters: {
    detelecine: 'off' | 'default' | 'custom'
    detelecinePattern: string
    deinterlace: 'off' | 'yadif' | 'bwdif' | 'decomb'
    denoise: 'off' | 'hqdn3d' | 'nlmeans'
    denoiseStrength: number
    chroma: typeof strengthPresets[number]
    chromaStrength: number
    sharpen: 'off' | 'unsharp' | 'lapsharp'
    sharpenStrength: number
    deblock: typeof strengthPresets[number]
    deblockStrength: number
    color: typeof colors[number]
    colorCustom: string
    grayscale: boolean
  }
  audio: {
    tracks: AudioTrack[]
    copyAllow: PassthroughType[]
    fallback: 'none' | AudioEncoder
  }
}

export type Av1Capabilities = {
  available: boolean
  tunes: Av1Settings['video']['tune'][]
  levels?: string[]
  twoPass: boolean
  reason?: 'installation' | 'access' | 'buffer' | 'timeout' | 'resources' | 'start' | 'ipc'
  code?: string
}

export function createAudioTrack(): AudioTrack {
  return {
    source: 'first', codec: 'aac', copyType: 'auto', name: '', bitrate: 160, channels: 0, sampleRate: 0,
    gain: 0, drc: 0, normalizeLufs: null,
  }
}

const emptyEdges = (): FrameEdges => ({ top: 0, right: 0, bottom: 0, left: 0 })

export function createAv1Settings(): Av1Settings {
  return {
    container: { format: 'mkv', chapters: true, fastStart: true, chapterNames: [] },
    video: {
      mode: 'crf', crf: 28, preset: 7, bitrate: 2500, size: 100, bitDepth: 10,
      tune: 'auto', profile: 'auto', level: 'auto', fps: 'source', fpsMode: 'vfr',
      fastDecode: false, params: '', twoPass: false,
    },
    picture: {
      rotation: 0, flipH: false, flipV: false, cropMode: 'none', crop: emptyEdges(),
      sizeMode: 'source', width: 1920, height: 1080, scaling: 'down', anamorphic: false,
      paddingMode: 'none', padding: emptyEdges(), paddingColor: '#000000',
    },
    filters: {
      detelecine: 'off', detelecinePattern: '23', deinterlace: 'off', denoise: 'off', denoiseStrength: 3,
      chroma: 'off', chromaStrength: 40, sharpen: 'off', sharpenStrength: 40, deblock: 'off',
      deblockStrength: 40, color: 'off', colorCustom: 'bt709', grayscale: false,
    },
    audio: { tracks: [createAudioTrack()], copyAllow: [...passthroughTypes], fallback: 'opus' },
  }
}

export function copySettings(settings: Av1Settings): Av1Settings {
  return JSON.parse(JSON.stringify(settings)) as Av1Settings
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function choice<T>(value: unknown, options: readonly T[], fallback: T): T {
  return options.find(option => option === value) ?? fallback
}

function number(value: unknown, fallback: number, min: number, max: number, integer = true) {
  return typeof value === 'number' && Number.isFinite(value) && (!integer || Number.isInteger(value)) && value >= min && value <= max
    ? value
    : fallback
}

function flag(value: unknown, fallback = false) {
  return typeof value === 'boolean' ? value : fallback
}

function string(value: unknown, fallback: string, maxLength: number) {
  return typeof value === 'string' && value.length <= maxLength ? value : fallback
}

function edges(value: unknown): FrameEdges {
  const { top, right, bottom, left } = record(value)
  return {
    top: number(top, 0, 0, 8192), right: number(right, 0, 0, 8192),
    bottom: number(bottom, 0, 0, 8192), left: number(left, 0, 0, 8192),
  }
}

function restoreTrack(value: unknown): AudioTrack {
  const track = record(value)
  return {
    source: typeof track.source === 'number'
      ? number(track.source, 0, 0, 1024)
      : choice(track.source, ['first', 'all'] as const, 'first'),
    codec: choice(track.codec, ['copy', ...audioEncoders] as const, 'aac'),
    copyType: choice(track.copyType, ['auto', ...passthroughTypes] as const, 'auto'),
    name: string(track.name, '', 100),
    bitrate: number(track.bitrate, 160, 8, 1024),
    channels: choice(track.channels, [0, 1, 2, 6, 8] as const, 0),
    sampleRate: number(track.sampleRate, 0, 0, 192000),
    gain: number(track.gain, 0, -20, 20, false),
    drc: number(track.drc, 0, 1, 4, false),
    normalizeLufs: typeof track.normalizeLufs === 'number' && track.normalizeLufs >= -24 && track.normalizeLufs <= -12
      ? track.normalizeLufs : null,
  }
}

export function restoreAv1Settings(value: unknown): Av1Settings {
  const saved = record(value)
  const container = record(saved.container)
  const video = record(saved.video)
  const picture = record(saved.picture)
  const filters = record(saved.filters)
  const audio = record(saved.audio)
  const mode = choice(video.mode, ['crf', 'bitrate', 'size'] as const, 'crf')
  const fps = typeof video.fps === 'string' && /^\d{1,6}(?:[./]\d{1,6})?$/.test(video.fps) ? video.fps : 'source'
  const level = typeof video.level === 'string' && /^(?:[2-4]\.[01]|[56]\.[0-3])$/.test(video.level) ? video.level : 'auto'
  const paddingColor = typeof picture.paddingColor === 'string' && /^#[\da-f]{6}$/i.test(picture.paddingColor) ? picture.paddingColor : '#000000'

  return {
    container: {
      format: choice(container.format, containers.map(item => item.value), 'mkv'),
      chapters: flag(container.chapters, true),
      fastStart: flag(container.fastStart, true),
      chapterNames: Array.isArray(container.chapterNames)
        ? container.chapterNames.slice(0, 10000).map(name => string(name, '', 200).replace(/[\r\n\x00]/g, ' ').trim()) : [],
    },
    video: {
      mode,
      crf: Math.round(number(video.crf, 28, 1, 63, false) * 4) / 4, preset: number(video.preset, 7, 0, 13),
      bitrate: number(video.bitrate, 2500, 1, 100000), size: number(video.size, 100, 0.1, 100000, false),
      bitDepth: choice(video.bitDepth, [8, 10] as const, 10), tune: choice(video.tune, tunes, 'auto'),
      profile: choice(video.profile, ['auto', 'main'] as const, 'auto'),
      level, fps, fpsMode: choice(video.fpsMode, ['vfr', 'cfr'] as const, 'vfr'),
      fastDecode: flag(video.fastDecode), params: string(video.params, '', 2000), twoPass: mode !== 'crf' && flag(video.twoPass),
    },
    picture: {
      rotation: choice(picture.rotation, [0, 90, -90, 180] as const, 0),
      flipH: flag(picture.flipH), flipV: flag(picture.flipV),
      cropMode: choice(picture.cropMode, ['none', 'auto', 'conservative', 'manual'] as const, 'none'),
      crop: edges(picture.crop),
      sizeMode: choice(picture.sizeMode, ['source', 'fit', 'manual'] as const, 'source'),
      width: number(picture.width, 1920, 64, 8192), height: number(picture.height, 1080, 64, 8192),
      scaling: choice(picture.scaling, ['down', 'any', '2x', '3x', '4x'] as const, 'down'),
      anamorphic: flag(picture.anamorphic),
      paddingMode: choice(picture.paddingMode, ['none', 'fill', 'width', 'height', 'manual'] as const, 'none'),
      padding: edges(picture.padding), paddingColor,
    },
    filters: {
      detelecine: choice(filters.detelecine, ['off', 'default', 'custom'] as const, 'off'),
      detelecinePattern: string(filters.detelecinePattern, '23', 24),
      deinterlace: choice(filters.deinterlace, ['off', 'yadif', 'bwdif', 'decomb'] as const, 'off'),
      denoise: choice(filters.denoise, ['off', 'hqdn3d', 'nlmeans'] as const, 'off'),
      denoiseStrength: number(filters.denoiseStrength, 3, 0, 30, false),
      chroma: choice(filters.chroma, strengthPresets, 'off'),
      chromaStrength: number(filters.chromaStrength, 40, 0, 100, false),
      sharpen: choice(filters.sharpen, ['off', 'unsharp', 'lapsharp'] as const, 'off'),
      sharpenStrength: number(filters.sharpenStrength, 40, 0, 100, false),
      deblock: choice(filters.deblock, strengthPresets, 'off'),
      deblockStrength: number(filters.deblockStrength, 40, 0, 100, false),
      color: choice(filters.color, colors, 'off'),
      colorCustom: string(filters.colorCustom, 'bt709', 128),
      grayscale: flag(filters.grayscale),
    },
    audio: {
      tracks: Array.isArray(audio.tracks) ? audio.tracks.slice(0, 32).map(restoreTrack) : [createAudioTrack()],
      copyAllow: Array.isArray(audio.copyAllow) ? passthroughTypes.filter(type => (audio.copyAllow as unknown[]).includes(type)) : [...passthroughTypes],
      fallback: choice(audio.fallback, ['none', ...audioEncoders] as const, 'opus'),
    },
  }
}
