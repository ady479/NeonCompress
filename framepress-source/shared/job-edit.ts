import type { Av1Settings } from './av1-settings'
import { indexList } from './track-indices.cjs'
import type { SelectionProfile } from './workflow-settings'

export type JobEdit = Pick<SelectionProfile, 'audio' | 'subtitles' | 'video' | 'metadata'> & {
  settings: Av1Settings
  previousAudio?: number[]
  previousSubtitles?: number[]
}

export type PlannedTrack = {
  action: 'copy' | 'encode' | 'burn' | 'omit'
  sourceIndex?: number
  outputIndex?: number
  language?: string
  name?: string
  sourceCodec?: string
  targetCodec?: string
  external?: boolean
  reason?: string
  flags?: string[]
  droppedFlags?: string[]
  sourceChannels?: number
  targetChannels?: number
  sourceRate?: number
  targetRate?: number
  sourceLayout?: string
  targetLayout?: string
  channelWarning?: string
}
export type PlannedTracks = { video?: PlannedTrack[]; audio: PlannedTrack[]; subtitles: PlannedTrack[]; attachments?: PlannedTrack[] }
export type SavedJob = { path: string; dvdTitle?: number; queued: boolean; jobEdit?: JobEdit; manual?: boolean }
export type ScanProgress = { done: number; total: number; accepted: number }

export function formatChapters(names: string[]) {
  return '\uFEFF' + names.map((value, i) => `${i+1},"${value.replace(/[\r\n]/g,' ').replaceAll('"','""')}"`).join('\r\n')
}
export function parseChapters(text: string, count: number) {
  const values = Array<string>(count).fill('')
  const seen = new Set<number>()
  for (const line of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    if (!line.trim()) continue
    const row = /^\s*(\d+)\s*[,;]\s*(?:"((?:[^"]|"")*)"|([^",;]*))\s*$/u.exec(line)
    if (!row) return null
    const index = Number(row[1]) - 1
    const title = (row[2] ?? row[3] ?? '').replaceAll('""', '"').trim()
    if (seen.has(index) || index < 0 || index >= count || title.length > 200 || title.includes('\0')) return null
    seen.add(index)
    values[index] = title
  }
  return seen.size === count ? values : null
}
export function downloadText(filename: string, text: string, mime = 'application/json') {
  const url = URL.createObjectURL(new Blob([text], { type: mime }))
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  anchor.click()
  setTimeout(() => URL.revokeObjectURL(url), 3000)
}
export function selectedNumbers(indices: string, count: number) {
  // Keep the valid boxes visible while editing a token. Saving still requires
  // validateIndices and the native plan always uses the strict parser.
  try { return indexList(indices, true).filter(index => index <= count) }
  catch { return [] }
}
export function validateIndices(indices: string): boolean {
  try { return indexList(indices).length > 0 }
  catch { return false }
}
