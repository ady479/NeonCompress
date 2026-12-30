import { videoSegment, validVideoRange } from './video-segment.cjs'
import type { SelectionProfile } from './workflow-settings'

type VideoTiming = {
  duration: number
  chapters?: readonly { start: number; end: number }[]
}

export type QueueProgressItem = {
  duration: number | null
  passes: 1 | 2
  state: 'waiting' | 'encoding' | 'published' | 'unsuccessful'
  percent?: number
  verify?: boolean
  quality?: boolean
  blocked?: boolean
  attemptedWork?: number
}

export { validVideoRange }

export function selectedDuration(video: VideoTiming, selection: SelectionProfile['video']): number | null {
  if (!validVideoRange(selection)) return null
  try { return videoSegment(video, selection).duration || null }
  catch { return null }
}

export function queueProgressFraction(items: readonly QueueProgressItem[]): number | null {
  if (items.length && items.every(item => item.state === 'published')) return 1
  let totalWork = 0
  let completedWork = 0

  for (const item of items) {
    if (item.duration === null || !Number.isFinite(item.duration) || item.duration <= 0) return null
    const weight = item.duration * item.passes
    totalWork += weight
    if (item.state === 'published') {
      completedWork += weight
    } else if (item.state === 'encoding' && item.percent !== undefined && Number.isFinite(item.percent)) {
      // The encoder's percent already includes all passes for this file.
      completedWork += weight * Math.max(0, Math.min(1, item.percent / 100))
    }
  }

  if (!Number.isFinite(totalWork) || !totalWork) return null
  // Keep the displayed percent below 100 until every output is published.
  return Math.min(0.9999, completedWork / totalWork)
}

// Work spent and outputs delivered are deliberately separate. A failed
// attempt consumed its actual progress, but never publishes a file. Only
// charge a *new* full attempt to the queue when it is really scheduled.
export function queueWorkFraction(items: readonly QueueProgressItem[]): number | null {
  if (items.length && items.every(item => item.state === 'published')) return 1
  let total = 0, spent = 0
  for (const item of items) {
    const previous = Math.max(0, item.attemptedWork ?? 0)
    const fraction = item.state === 'published' ? 1 : Math.max(0, Math.min(1, (item.percent ?? 0) / 100))
    if (item.state === 'unsuccessful' && previous === 0 && fraction === 0) continue
    if (!item.duration || !Number.isFinite(item.duration) || item.duration < 0) return null
    const weight = item.duration * item.passes
    spent += weight * (previous + fraction)
    total += weight * (previous + (item.state === 'unsuccessful' ? fraction : 1))
  }
  return total && Number.isFinite(total + spent) ? Math.min(0.9999, spent / total) : null
}
