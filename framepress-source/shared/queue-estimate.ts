import type { Av1Settings } from './av1-settings'
import type { QueueProgressItem } from './queue-progress'

type VideoSize = {
  width: number; height: number; fps?: number; sampleAspectRatio?: string; rotation?: number
}
type Stage = 'verifying' | 'quality' | 'saving'
type Pass = 'single' | 'analysis' | 'final'
type Sample = { secondsPerMediaSecond?: number; secondsPerSave?: number; count: number; deviation?: number }
type Projection = 'central' | 'short' | 'long'

export type QueueLearningModel = Record<string, Sample>

export type QueueEstimateItem = Omit<QueueProgressItem, 'percent'> & {
  key: string | null
  drive?: string
  saving?: boolean
  report?: {
    phase: string
    percent: number
    pass: number
    etaSeconds: number | null
    elapsedSeconds: number
    etaAge?: number
    etaBasisSeconds?: number | null
    etaExactSeconds?: number | null
    paused?: boolean
    knownDuration?: boolean
    waitingFor?: string
    encodingComplete?: boolean
    stageElapsed?: number
    stageFrames?: number
    stageTotalFrames?: number
  }
  reportedAt?: number
}

const resolutionBands = [230_400, 518_400, 921_600, 2_073_600, 3_686_400, 8_294_400, 33_177_600]
// Version 1 mixed different frame rates in a single bucket. Its aggregates
// cannot tell us whether they refer to, e.g., 24 fps films or 120 fps clips.
const modelKeys = /^2:\d{1,2}:\d{1,2}:(8|10):\d{1,4}:\d{1,3}:[1-8]:\d{1,3}:(single|analysis|final|verifying|quality|saving)$/
const postStages = ['verifying', 'quality', 'saving'] as const
const maxGroups = 96
const minRate = 0.0001
const maxRate = 10_000
const liveSampleAge = 8

function isRate(value: number): boolean {
  return Number.isFinite(value) && value >= minRate && value <= maxRate
}

function pixelArea(source: VideoSize, picture: Av1Settings['picture']): number {
  const sideways = picture.rotation === 90 || picture.rotation === -90
  let width = sideways ? source.height : source.width
  let height = sideways ? source.width : source.height
  if (picture.cropMode === 'manual') {
    width -= picture.crop.left + picture.crop.right
    height -= picture.crop.top + picture.crop.bottom
  }
  if (!(width > 0 && height > 0)) return 0
  const [a = 1, b = 1] = (source.sampleAspectRatio || '1:1').split(/[:/]/).map(Number)
  const turns = Math.round(((source.rotation ?? 0) + picture.rotation) / 90)
  if (!picture.anamorphic && a > 0 && b > 0) width *= Math.abs(turns % 2) === 1 ? b / a : a / b
  const maxScale = Math.min(8192 / width, 8192 / height)
  if (picture.sizeMode !== 'source') {
    const limit = picture.scaling === 'down' ? 1 : picture.scaling === 'any' ? Infinity : Number.parseInt(picture.scaling, 10)
    if (picture.sizeMode === 'fit') {
      const scale = Math.min(picture.width / width, picture.height / height, limit, maxScale)
      width *= scale
      height *= scale
    } else {
      width = Math.min(picture.width, width * limit)
      height = Math.min(picture.height, height * limit)
    }
  } else if (maxScale < 1) {
    width *= maxScale
    height *= maxScale
  }
  const even = (n: number) => 2 * Math.floor(n / 2)
  width = Math.max(16, even(width))
  height = Math.max(16, even(height))
  if (picture.paddingMode === 'manual') {
    width += even(picture.padding.left) + even(picture.padding.right)
    height += even(picture.padding.top) + even(picture.padding.bottom)
  } else {
    if (picture.paddingMode === 'width' || picture.paddingMode === 'fill') width = Math.max(width, even(picture.width))
    if (picture.paddingMode === 'height' || picture.paddingMode === 'fill') height = Math.max(height, even(picture.height))
  }
  return width > 0 && height > 0 ? width * height : 0
}

export function learningKey(source: VideoSize, settings: Av1Settings, concurrency: number, cpuPercent: number, effective?: VideoSize): string | null {
  const autoCrop = ['auto', 'conservative'].includes(settings.picture.cropMode)
  const area = !autoCrop && effective?.width && effective.height ? effective.width * effective.height : pixelArea(source, settings.picture)
  if (!Number.isFinite(area) || area <= 0) return null
  const band = resolutionBands.findIndex(limit => area <= limit)
  const { detelecine, deinterlace, denoise, chroma, sharpen, deblock, color, grayscale } = settings.filters
  const filterFlags = [detelecine, deinterlace, denoise, chroma, sharpen, deblock, color].reduce(
    (flags, filter, index) => flags + (filter === 'off' ? 0 : 1 << index), grayscale ? 128 : 0,
  )
  const cpuBand = Math.round(cpuPercent / 10) * 10
  const [num = 0, den = 1] = String(settings.video.fps ?? 'source').split('/').map(Number)
  const requested = num / den
  const sourceRate = source.fps ?? 0
  const target = requested > 0 && Number.isFinite(requested)
    ? settings.video.fpsMode === 'vfr' && sourceRate > 0 ? Math.min(sourceRate, requested) : requested
    : sourceRate
  const cadence = Number.isFinite(target) ? Math.min(999, Math.max(0, Math.round(target))) : 0
  return [2, band < 0 ? resolutionBands.length : band, settings.video.preset, settings.video.bitDepth, filterFlags, cpuBand, concurrency, cadence].join(':')
}

function passName(passes: 1 | 2, pass: number): Pass {
  return passes === 1 ? 'single' : pass === 1 ? 'analysis' : 'final'
}

function sampleKey(key: string | null, passes: 1 | 2, pass: number): string | null {
  return key ? key + ':' + passName(passes, pass) : null
}

export function restoreQueueLearning(raw: unknown): QueueLearningModel {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const valid = Object.entries(raw).flatMap(([key, value]) => modelsValid(key, value)
    ? [[key, { [unit(key)]: value[unit(key)], count: value.count, deviation: value.deviation }]] : [])
  return Object.fromEntries(valid.slice(-maxGroups))
}

// Publication on the destination volume is a rename plus integrity checks,
// not another pass over every second of the film.
function unit(bucket: string) {
  return bucket.endsWith(':saving') ? 'secondsPerSave' : 'secondsPerMediaSecond'
}

function modelsValid(key: string, value: unknown): value is Sample {
  if (!modelKeys.test(key) || !value || typeof value !== 'object') return false
  const { count, deviation } = value as Partial<Sample>
  const rate = (value as Partial<Sample>)[unit(key)]
  return typeof rate === 'number' && isRate(rate) &&
    typeof count === 'number' && Number.isInteger(count) && count > 0 && count <= 32 &&
    (deviation === undefined || typeof deviation === 'number' && Number.isFinite(deviation) && deviation >= 0 && deviation <= maxRate)
}

export function rememberQueueSample(previous: QueueLearningModel, key: string | null, duration: number | null, passes: 1 | 2, seconds: readonly (number | null)[], stages?: Partial<Record<Stage, number>>): QueueLearningModel {
  if (!key || !duration || !Number.isFinite(duration) || seconds.length !== passes) return previous
  let next = previous
  const timings = seconds.map((elapsed, index) => ({ bucket: sampleKey(key, passes, index + 1), elapsed }))
  for (const phase of postStages) {
    const elapsed = stages?.[phase]
    if (elapsed) timings.push({ bucket: key + ':' + phase, elapsed })
  }
  for (const { elapsed, bucket } of timings) {
    if (!elapsed || !bucket || !modelKeys.test(bucket)) continue
    const field = unit(bucket)
    const rate = field === 'secondsPerSave' ? elapsed : elapsed / duration
    if (!isRate(rate)) continue
    const old = next[bucket]
    const count = Math.min(32, (old?.count ?? 0) + 1)
    const weight = Math.min(count, 8)
    const previousRate = old?.[field] ?? rate
    const average = previousRate + (rate - previousRate) / weight
    const oldDeviation = old?.deviation ?? 0
    const deviation = oldDeviation + (Math.abs(rate - previousRate) - oldDeviation) / weight
    if (next === previous) next = { ...previous }
    delete next[bucket]
    next[bucket] = { [field]: average, count, deviation }
  }
  const keys = Object.keys(next)
  for (const key of keys.slice(0, -maxGroups)) delete next[key]
  return next
}

function passFraction(item: QueueEstimateItem) {
  if (!item.report || !Number.isFinite(item.report.percent)) return 0
  return Math.max(0, Math.min(1, item.report.percent / 100 * item.passes - (item.report.pass - 1)))
}

function freshEta(item: QueueEstimateItem, now: number) {
  const estimate = item.report?.etaExactSeconds ?? item.report?.etaSeconds
  const age = item.reportedAt === undefined ? 0 : Math.max(0, (now - item.reportedAt) / 1000)
  if (!estimate || !Number.isFinite(estimate) || age + (item.report?.etaAge ?? 0) >= liveSampleAge || estimate <= age) return null
  return estimate - age
}

// Low-confidence starting point from the synthetic Phase 3 runs. The local
// rename took 9–19 ms. The full decoder has a fixed launch cost and then
// scales with decoded pixels. Local observations supersede both estimates.
function initialStageSeconds(item: QueueEstimateItem, stage: Stage) {
  if (!item.saving) return null
  if (stage === 'saving') return 0.012
  if (stage !== 'verifying' || !item.key || !item.duration) return null
  const parts = item.key.split(':')
  const pixels = resolutionBands[Number(parts[1])]
  const fps = Number(parts[7])
  if (!pixels || !(fps > 0) || !Number.isFinite(fps)) return null
  return 0.3 + item.duration * fps * pixels / 500_000_000
}

// Keep the raw pass ETA intact. Pending jobs and the second pass must never
// learn a video rate from an estimate that already includes other phases.
export function jobEtaSeconds(item: QueueEstimateItem, learned: QueueLearningModel, now: number): number | null {
  if (item.state !== 'encoding' || !item.report ||
      !['encoding', ...postStages].includes(item.report.phase)) return null
  const seconds = estimateQueueSeconds([item], 1, learned, now)
  return seconds && Number.isFinite(seconds) && seconds > 0 ? seconds : null
}

export function estimateQueueSeconds(items: readonly QueueEstimateItem[], concurrency: number, learned: QueueLearningModel, now: number, projection: Projection = 'central'): number | null {
  const limit = Number.isFinite(concurrency) ? Math.min(8, Math.max(1, Math.floor(concurrency))) : 1
  const relevant = items.filter(item => item.state === 'waiting' || item.state === 'encoding')
  if (!relevant.length) return 0
  const observed = new Map<string, number[]>()
  for (const item of relevant) {
    if (item.state !== 'encoding' || item.report?.phase !== 'encoding' || !item.duration) continue
    const key = sampleKey(item.key, item.passes, item.report.pass)
    // Only the active task's countdown ages. Extrapolate pending work from
    // the original estimate paired with this exact media position.
    const eta = freshEta(item, now) === null ? null : item.report.etaBasisSeconds ?? item.report.etaExactSeconds ?? item.report.etaSeconds
    const remaining = item.duration * (1 - passFraction(item))
    if (!key || eta === null || !remaining || !isRate(eta / remaining)) continue
    observed.set(key, [...(observed.get(key) ?? []), eta / remaining])
  }
  const rateFor = (key: string | null, kind = projection) => {
    if (!key) return null
    const measurements = observed.get(key)
    if (measurements?.length && kind !== 'central' && measurements.length > 1) {
      return kind === 'short' ? Math.min(...measurements) : Math.max(...measurements)
    }
    const sample = learned[key]
    const average = measurements?.length
      ? measurements.reduce((total, value) => total + value, 0) / measurements.length
      : sample?.[unit(key)] ?? null
    if (average === null || kind === 'central' || !sample?.deviation || sample.count < 2) return average
    const spread = Math.min(average * 0.75, sample.deviation * 1.5)
    return kind === 'short' ? average - spread : average + spread
  }
  const active = []
  const busy = new Map<string, number>()
  const waiting = new Map<string, { jobs: { remaining: number; index: number }[]; next: number }>()
  let index = 0
  for (const item of relevant) {
    if (!item.duration || !Number.isFinite(item.duration)) return null
    const report = item.state === 'encoding' ? item.report : undefined
    if (report?.phase === 'done') continue
    const age = Math.max(0, now - (item.reportedAt ?? now)) / 1000
    const stale = report && (report.etaAge ?? 0) + age >= liveSampleAge
    if (report?.paused || report?.waitingFor || report?.knownDuration === false || item.blocked || stale) return null
    const stageIndex = postStages.findIndex(phase => phase === report?.phase)
    if (report && stageIndex < 0 && !['preparing', 'encoding'].includes(report.phase)) return null
    const currentPass = item.state === 'encoding' && item.report?.phase === 'encoding' ? item.report.pass : 1
    const liveEta = item.state === 'encoding' && item.report?.phase === 'encoding' ? freshEta(item, now) : null
    let remaining = 0
    for (let pass = currentPass; stageIndex < 0 && !report?.encodingComplete && pass <= item.passes; pass++) {
      if (pass === currentPass && liveEta !== null) {
        const key = sampleKey(item.key, item.passes, pass)
        const average = rateFor(key, 'central')
        const projected = rateFor(key)
        remaining += average !== null && projected !== null ? liveEta * projected / average : liveEta
        continue
      }
      const rate = rateFor(sampleKey(item.key, item.passes, pass))
      if (rate === null) return null
      const fraction = pass === currentPass && item.state === 'encoding' ? 1 - passFraction(item) : 1
      remaining += rate * item.duration * fraction
    }
    for (let i = Math.max(0, stageIndex); i < postStages.length; i++) {
      const stage = postStages[i]!
      const current = report?.phase === stage
      if (!current && !(stage === 'verifying' ? item.verify : item[stage])) continue
      const eta = current ? freshEta(item, now) : null
      if (eta !== null) { remaining += eta; continue }
      const rate = rateFor(item.key ? item.key + ':' + stage : null)
      // The initial pixel budget predicts video decoding only. Once the last
      // frame is checked it says nothing about the remaining audio, subtitle
      // and HDR checks. Only learned timings include this part of the stage.
      if (current && stage === 'verifying' && rate === null && report?.stageTotalFrames &&
          (report.stageFrames ?? 0) >= report.stageTotalFrames) return null
      const budget = rate === null ? initialStageSeconds(item, stage) :
        stage === 'saving' ? rate : rate * item.duration
      if (budget === null) return null
      const elapsed = current ? (report?.stageElapsed ?? 0) + age : 0
      if (elapsed >= budget) return null
      const fraction = current && report?.stageTotalFrames ? (report.stageFrames ?? 0) / report.stageTotalFrames : 0
      // At the last video frame the verifier can still be checking audio,
      // subtitles and HDR. Never claim completion until publication commits.
      remaining += fraction > 0 && fraction < 1 ? Math.min(budget - elapsed, budget * (1 - fraction)) : budget - elapsed
    }
    const drive = item.drive?.toUpperCase() ?? ''
    if (item.state === 'encoding') {
      active.push(remaining)
      if (drive) busy.set(drive, remaining)
    } else {
      if (!waiting.has(drive)) waiting.set(drive, { jobs: [], next: 0 })
      waiting.get(drive)!.jobs.push({ remaining, index: index++ })
    }
  }

  const lanes = active.sort((a, b) => a - b).slice(-limit)
  while (lanes.length < limit) lanes.push(0)
  // Mirror the scheduler: one title per physical drive. Keep the queue
  // order among eligible files and skip a busy reader for independent work.
  while (waiting.size) {
    const available = Math.min(...lanes)
    let start = Infinity, chosen = '', position = Infinity
    for (const [drive, group] of waiting) {
      const ready = Math.max(available, busy.get(drive) ?? 0)
      const order = group.jobs[group.next]!.index
      if (ready < start || (ready === start && order < position)) {
        start = ready
        chosen = drive
        position = order
      }
    }
    const group = waiting.get(chosen)!
    const end = start + group.jobs[group.next++]!.remaining
    lanes[lanes.indexOf(available)] = end
    if (chosen) busy.set(chosen, end)
    if (group.next === group.jobs.length) waiting.delete(chosen)
  }
  return Math.max(0, ...lanes)
}

export function estimateQueueWindow(items: readonly QueueEstimateItem[], concurrency: number, learned: QueueLearningModel, now: number) {
  const seconds = estimateQueueSeconds(items, concurrency, learned, now)
  if (seconds === null) return null
  const low = estimateQueueSeconds(items, concurrency, learned, now, 'short')
  const high = estimateQueueSeconds(items, concurrency, learned, now, 'long')
  const range = low !== null && high !== null && high - low >= Math.max(15, seconds * 0.3)
    ? { low, high } : undefined
  return { seconds, range }
}

export function queueForecast(items: readonly QueueEstimateItem[], concurrency: number, learned: QueueLearningModel, now: number) {
  const remaining = items.filter(item => item.state === 'waiting' || item.state === 'encoding')
  if (!remaining.length) return null
  let estimate = estimateQueueWindow(remaining, concurrency, learned, now)
  const includesChecks = Boolean(estimate)
  if (!estimate && !remaining.some(item => postStages.some(phase => item.report?.phase === phase) || item.report?.encodingComplete)) {
    estimate = estimateQueueWindow(remaining.map(item => ({ ...item, verify: false, quality: false, saving: false })), concurrency, learned, now)
  }
  if (!estimate || !estimate.seconds) return null
  // Confidence describes sample depth and dispersion, not probability.
  const reliable = !estimate.range && remaining.every(item => {
    const stages = item.passes === 2 ? ['analysis', 'final'] : ['single']
    if (includesChecks && item.verify) stages.push('verifying')
    if (includesChecks && item.quality) stages.push('quality')
    if (includesChecks && item.saving) stages.push('saving')
    return stages.every(stage => {
      const bucket = item.key + ':' + stage
      const sample = learned[bucket]
      return sample && sample.count >= 3 && (sample.deviation ?? 0) <= 0.25 * (sample[unit(bucket)] ?? 0)
    })
  })
  const initial = remaining.some(item => item.saving &&
    (!learned[item.key + ':saving'] || (item.verify && !learned[item.key + ':verifying'])))
  const live = !initial && remaining.some(item => item.report && item.report.elapsedSeconds >= 15 && freshEta(item, now) !== null)
  return { ...estimate, includesChecks, confidence: reliable ? 'high' : !estimate.range && live ? 'medium' : 'early' }
}

export function formatRemainingTime(seconds: number): string {
  if (!Number.isFinite(seconds)) return '—'
  const whole = Math.max(0, Math.ceil(seconds))
  return [Math.floor(whole / 3600), Math.floor(whole / 60) % 60, whole % 60]
    .map(part => String(part).padStart(2, '0')).join(':')
}
