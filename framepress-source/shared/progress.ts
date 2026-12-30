export type CompressionProgress = {
  percent: number
  phase: 'waiting' | 'preparing' | 'encoding' | 'verifying' | 'quality' | 'saving' | 'done'
  paused?: boolean
  waitingFor?: 'disk' | 'memory' | 'drive' | 'retry' | 'conflict'
  attempt?: number
  retryInSeconds?: number
  lastError?: string
  lowHeadroom?: boolean
  quietSeconds?: number
  etaAge?: number
  etaBasisSeconds?: number | null
  etaExactSeconds?: number | null
  totalEtaSeconds?: number | null
  stageElapsed?: number
  encodingComplete?: boolean
  stageFrames?: number
  stageTotalFrames?: number
  estimatedBytes?: number | null
  memoryBytes?: number | null
  availableBytes?: number | null
  requiredBytes?: number
  cpuPercent?: number | null
  pass: number
  passes: number
  frame: number
  preparedFrames?: number
  encodingFps: number | null
  averageFps?: number | null
  speed: number | null
  etaSeconds: number | null
  elapsedSeconds: number
  knownDuration?: boolean
}

export function progressLabel(percent: number, locale: 'es' | 'en') {
  // Do not display 100% until the destination file is actually published.
  const value = percent >= 100 ? 100 : Math.min(99.99, Math.max(0, percent))
  const digits = value > 0 && value < 0.005 ? '<0.01' : value.toFixed(2)
  return (locale === 'es' ? digits.replace('.', ',') : digits) + '%'
}
