export type WorkflowFolder = 'output' | 'logs' | 'previews' | 'watch'
export type ProcessPriority = 'high' | 'above' | 'normal' | 'below' | 'low'
export type TrackSelection = 'last' | 'none' | 'first' | 'index' | 'language' | 'all'
export type FileConflict = 'ask' | 'overwrite' | 'rename' | 'skip'
export type LanguagePreference = 'es' | 'en' | 'system'

export type WorkflowPreferences = {
  general: {
    theme: 'light' | 'dark' | 'system'
    language: LanguagePreference
    playerPath: string
    soundOnComplete: boolean
    soundPath: string
    minimize: 'taskbar' | 'tray'
    afterAction: 'none' | 'output' | 'notify'
  }
  process: {
    concurrency: number
    priority: ProcessPriority
    cpuPercent: number
    smartResources: boolean
    preventSleep: boolean
    learnTimings: boolean
    compareQuality: boolean
    pauseOnBattery: boolean
    pauseDiskGB: number
    pauseProcesses: string[]
  }
  hardware: { decoder: 'cpu' | 'auto' }
  advanced: {
    rememberSources: boolean
    localControl: boolean
    rememberAfterAction: boolean
    resumeQueue: boolean
    preserveDates: boolean
    keepPartial: boolean
    showProgressTitle: boolean
    runAfterFailure: boolean
    retries: number
    partialNaming: 'before' | 'after'
    logLevel: 'minimal' | 'normal' | 'verbose'
    logBeside: boolean
    logFolder: string
    previewFolder: string
  }
  ingest: {
    minDuration: number
    order: 'alphabetical' | 'selected'
    previewCount: number
    watchMode: 'off' | 'events' | 'poll'
    watchFolder: string
    watchCatchUp: boolean
  }
}

export type SelectionProfile = {
  destination: {
    folder: string
    sourceFolder: boolean
    keepTree: boolean
    template: string
    single: FileConflict
    batch: Exclude<FileConflict, 'ask'>
    separator: 'original' | 'space' | 'underscore' | 'dot' | 'hyphen'
    capitalization: 'original' | 'words' | 'sentence'
    uniformCase: boolean
    breaks: string[]
  }
  video: {
    extensions: string
    minimumMB: number
    minimumMinutes: number
    maximumMinutes: number
    width: number
    widthOp: 'gte' | 'lte'
    height: number
    heightOp: 'gte' | 'lte'
    range: 'all' | 'time' | 'chapters'
    start: number
    end: number
    firstChapter: number
    lastChapter: number
  }
  audio: {
    mode: TrackSelection | 'rules'
    languageMatches: 'all' | 'first'
    indices: string
    languages: string
    prioritize: string
    names: string
  }
  subtitles: {
    mode: TrackSelection
    languageMatches: 'all' | 'first'
    encoding: 'auto' | 'utf-8' | 'windows-1252' | 'iso-8859-1' | 'utf-16le' | 'utf-16be'
    offsetMs: number
    indices: string
    languages: string
    prioritize: string
    names: string
    forced: boolean
    default: boolean
    foreign: boolean
    burn: 'none' | 'first'
    external: boolean
  }
  metadata: boolean
  automation: {
    presetId: string
    autoQueue: boolean
    autoStart: boolean
    after: 'none' | 'open' | 'folder'
    sourceAction: 'keep' | 'trash'
  }
}

export type IngestOptions = WorkflowPreferences['ingest'] & { selection: SelectionProfile['video'] }

export type WorkflowStatus = {
  freeGB: number | null
  onBattery: boolean | null
  batteryPercent?: number | null
  pausedReason: string | null
  cpus: number
  platform: string
}

export type WorkflowInfo = {
  appVersion: string
  dvdAvailable: boolean
  systemLanguages: string[]
  hardwareAcceleration: boolean
}

export const trackSelectionModes = [
  { value: 'none', label: 'Ninguna pista' },
  { value: 'first', label: 'Primera pista' },
  { value: 'last', label: 'Última selección' },
  { value: 'all', label: 'Todas las pistas' },
  { value: 'index', label: 'Por número de pista' },
  { value: 'language', label: 'Por idioma' },
] as const

export type EncodingRuntime = Pick<WorkflowPreferences['process'], 'priority' | 'cpuPercent' | 'smartResources' | 'compareQuality'> &
  WorkflowPreferences['hardware'] &
  Pick<WorkflowPreferences['advanced'], 'keepPartial' | 'partialNaming' | 'preserveDates' | 'logLevel' | 'logBeside' | 'logFolder'> &
  Pick<WorkflowPreferences['ingest'], 'previewCount'>

export type NamedSelectionProfile = { id: string; name: string; settings: SelectionProfile }

export function createWorkflowPreferences(): WorkflowPreferences {
  return {
    general: { theme: 'dark', language: 'es', playerPath: '', soundOnComplete: false, soundPath: '', minimize: 'taskbar', afterAction: 'none' },
    process: {
      concurrency: 1, priority: 'normal', cpuPercent: 100, smartResources: true, learnTimings: true, compareQuality: false,
      preventSleep: true, pauseOnBattery: false, pauseDiskGB: 0, pauseProcesses: [],
    },
    hardware: { decoder: 'cpu' },
    advanced: {
      localControl: false, rememberSources: true, rememberAfterAction: false, resumeQueue: false, preserveDates: false,
      keepPartial: false, showProgressTitle: true, runAfterFailure: false, retries: 0, partialNaming: 'before',
      logLevel: 'normal', logBeside: false, logFolder: '', previewFolder: '',
    },
    ingest: { minDuration: 0, order: 'selected', previewCount: 10, watchMode: 'off', watchFolder: '', watchCatchUp: false },
  }
}

export function createSelectionProfile(): SelectionProfile {
  return {
    destination: {
      folder: '', sourceFolder: false, keepTree: false, template: '', single: 'rename', batch: 'rename',
      separator: 'original', capitalization: 'original', uniformCase: true, breaks: [' ', '_', '.'],
    },
    video: {
      extensions: 'avi, mkv, mp4, m4v, mpg, mpeg, mov, webm, wmv, mts, m2ts, ts, mxf, 3gp, flv, ogv',
      minimumMB: 0, minimumMinutes: 0, maximumMinutes: 0, width: 0, widthOp: 'gte', height: 0, heightOp: 'gte',
      range: 'all', start: 0, end: 0, firstChapter: 1, lastChapter: 0,
    },
    audio: { mode: 'all', languageMatches: 'all', indices: '', languages: '', prioritize: '', names: '' },
    subtitles: {
      languageMatches: 'all', encoding: 'auto', offsetMs: 0,
      mode: 'all', indices: '', languages: '', prioritize: '', names: '',
      forced: false, default: false, foreign: false, burn: 'none', external: false,
    },
    metadata: true,
    automation: { presetId: '', autoQueue: true, autoStart: false, after: 'none', sourceAction: 'keep' },
  }
}

export function copyWorkflow<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function restoreValue<T>(defaults: T, stored: unknown): T {
  if (Array.isArray(defaults)) {
    return (Array.isArray(stored) ? stored.filter(value => typeof value === 'string').slice(0, 100) : defaults) as T
  }
  if (defaults !== null && typeof defaults === 'object') {
    if (stored === null || typeof stored !== 'object' || Array.isArray(stored)) return defaults
    const source = stored as Record<string, unknown>
    return Object.fromEntries(Object.entries(defaults).map(([key, fallback]) => [key, restoreValue(fallback, source[key])])) as T
  }
  if (typeof defaults === 'number') return (typeof stored === 'number' && Number.isFinite(stored) ? stored : defaults) as T
  if (typeof defaults === 'string') return (typeof stored === 'string' ? stored.slice(0, 4096) : defaults) as T
  return typeof stored === typeof defaults ? stored as T : defaults
}

function choose<T extends string>(value: T, allowed: readonly T[], fallback: T) {
  return allowed.includes(value) ? value : fallback
}

function limit(value: number, min: number, max: number, integer = true) {
  const bounded = Math.min(max, Math.max(min, value))
  return integer ? Math.round(bounded) : bounded
}

export function restoreWorkflowPreferences(stored: unknown): WorkflowPreferences {
  const prefs = restoreValue(createWorkflowPreferences(), stored)
  const { general, process, hardware, advanced, ingest } = prefs
  general.theme = choose(general.theme, ['system', 'light', 'dark'], 'dark')
  general.language = choose(general.language, ['system', 'es', 'en'], 'es')
  general.minimize = choose(general.minimize, ['taskbar', 'tray'], 'taskbar')
  general.afterAction = choose(general.afterAction, ['none', 'output', 'notify'], 'none')
  process.concurrency = limit(process.concurrency, 1, 8)
  process.priority = choose(process.priority, ['high', 'above', 'normal', 'below', 'low'], 'normal')
  process.cpuPercent = limit(process.cpuPercent, 10, 100)
  process.pauseDiskGB = limit(process.pauseDiskGB, 0, 100000, false)
  process.pauseProcesses = [...new Set(process.pauseProcesses.map(name => name.trim()).filter(Boolean))]
  hardware.decoder = choose(hardware.decoder, ['cpu', 'auto'], 'cpu')
  advanced.retries = limit(advanced.retries, 0, 5)
  advanced.partialNaming = choose(advanced.partialNaming, ['before', 'after'], 'before')
  advanced.logLevel = choose(advanced.logLevel, ['minimal', 'normal', 'verbose'], 'normal')
  ingest.minDuration = limit(ingest.minDuration, 0, 3600, false)
  ingest.previewCount = limit(ingest.previewCount, 10, 60)
  ingest.order = choose(ingest.order, ['alphabetical', 'selected'], 'selected')
  ingest.watchMode = choose(ingest.watchMode, ['off', 'events', 'poll'], 'off')
  return prefs
}

export function restoreSelectionProfile(stored: unknown): SelectionProfile {
  const profile = restoreValue(createSelectionProfile(), stored)
  const { destination, video, audio, subtitles, automation } = profile
  destination.single = choose(destination.single, ['ask', 'overwrite', 'rename', 'skip'], 'rename')
  destination.batch = choose(destination.batch, ['overwrite', 'rename', 'skip'], 'rename')
  destination.separator = choose(destination.separator, ['original', 'space', 'underscore', 'dot', 'hyphen'], 'original')
  destination.capitalization = choose(destination.capitalization, ['original', 'words', 'sentence'], 'original')
  destination.breaks = [...new Set(destination.breaks.filter(value => [' ', '_', '.', '-'].includes(value)))]
  video.minimumMB = limit(video.minimumMB, 0, 1000000, false)
  video.minimumMinutes = limit(video.minimumMinutes, 0, 100000, false)
  video.maximumMinutes = limit(video.maximumMinutes, 0, 100000, false)
  video.width = limit(video.width, 0, 16384)
  video.height = limit(video.height, 0, 16384)
  video.widthOp = choose(video.widthOp, ['gte', 'lte'], 'gte')
  video.heightOp = choose(video.heightOp, ['gte', 'lte'], 'gte')
  video.range = choose(video.range, ['all', 'time', 'chapters'], 'all')
  video.start = limit(video.start, 0, 10000000, false)
  video.end = limit(video.end, 0, 10000000, false)
  video.firstChapter = limit(video.firstChapter, 1, 10000)
  video.lastChapter = limit(video.lastChapter, 0, 10000)
  const modes = ['last', 'none', 'first', 'index', 'language', 'all'] as const
  audio.mode = choose(audio.mode, ['rules', ...modes], 'all')
  for (const track of [audio, subtitles]) track.languageMatches = choose(track.languageMatches, ['all', 'first'], 'all')
  subtitles.encoding = choose(subtitles.encoding, ['auto', 'utf-8', 'windows-1252', 'iso-8859-1', 'utf-16le', 'utf-16be'], 'auto')
  subtitles.offsetMs = limit(subtitles.offsetMs, -600000, 600000)
  subtitles.mode = choose(subtitles.mode, modes, 'all')
  subtitles.burn = choose(subtitles.burn, ['none', 'first'], 'none')
  automation.after = choose(automation.after, ['none', 'open', 'folder'], 'none')
  automation.sourceAction = choose(automation.sourceAction, ['keep', 'trash'], 'keep')
  return profile
}
