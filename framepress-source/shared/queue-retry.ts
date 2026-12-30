import type { CompressionProgress } from './progress'

// Only an explicit signal from the main process authorizes another attempt.
// File names, translated messages, and unknown failures are not signals.
export function classifyFailure(message: string) {
  const match = /^NC_(TRANSIENT|DISK|INTEGRITY):\s*/.exec(message)
  return { retryable: match?.[1] === 'TRANSIENT', message: message.slice(match?.[0].length ?? 0) }
}

export function retryDelay(attempt: number) {
  return Math.min(30, 2 ** Math.max(0, attempt - 1))
}

export function waitingProgress(passes: 1 | 2, attempt: number, waitingFor: 'disk' | 'retry'): CompressionProgress {
  return {
    phase: 'waiting', waitingFor, paused: waitingFor === 'disk', pass: 1, passes, attempt,
    percent: 0, frame: 0, encodingFps: null, speed: null, etaSeconds: null, elapsedSeconds: 0,
  }
}

export async function waitForRetry(seconds: number, cancelled: () => boolean, paused: () => boolean,
  report: (secondsLeft: number) => void, clock = () => performance.now(), wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))) {
  let remaining = seconds * 1000
  let lastReported = 0
  while (!cancelled() && (remaining > 0 || paused())) {
    const left = Math.ceil(remaining / 1000)
    if (left !== lastReported) {
      report(left)
      lastReported = left
    }
    const before = clock()
    const suspended = paused()
    await wait(suspended ? 200 : Math.min(200, remaining))
    if (!suspended && !paused()) remaining -= Math.max(0, clock() - before)
  }
  return !cancelled()
}
