<script setup lang="ts">
import {
  ArrowDownToLine, ArrowLeft, ArrowRight, Check, ChevronDown, CircleAlert, Clock3, FileText,
  Disc3, Download, Feather, FileVideo, Folder, FolderOpen, Gauge, History, ListFilter, ListPlus,
  Minus, Pause, Pencil, Play, Plus, Settings2, Sparkles, Square, Copy, RotateCcw, ListEnd,
  Trash2, Upload, X,
} from '@lucide/vue'
import Av1SettingsEditor from '~/components/Av1Settings.vue'
import WorkflowSettings from '~/components/WorkflowSettings.vue'
import JobEditor from '~/components/JobEditor.vue'
import TrackPlanDetails from '~/components/TrackPlanDetails.vue'
import { downloadText, type JobEdit, type PlannedTracks, type ScanProgress, type SavedJob } from '~/shared/job-edit'
import { indexList } from '~/shared/track-indices.cjs'
import EncodingProgress from '~/components/EncodingProgress.vue'
import CompressionResult from '~/components/CompressionResult.vue'
import OutputChecks from '~/components/OutputChecks.vue'
import MediaPreview, { type ClipRequest, type PreviewPair } from '~/components/MediaPreview.vue'
import { formatFileSize, formatSizeDifference, knownFileSize } from '~/shared/file-size'
import { progressLabel, type CompressionProgress } from '~/shared/progress'
import { queueWorkFraction, selectedDuration, validVideoRange, type QueueProgressItem } from '~/shared/queue-progress'
import { queueForecast, jobEtaSeconds, formatRemainingTime, learningKey, rememberQueueSample, restoreQueueLearning, type QueueLearningModel } from '~/shared/queue-estimate'
import { classifyFailure, retryDelay, waitForRetry, waitingProgress } from '~/shared/queue-retry'
import videoExtensions from '~/shared/video-extensions.json'
import type { OutputQuality, OutputVerification } from '~/shared/encoding-results'
import {
  containers, copySettings, createAv1Settings, restoreAv1Settings,
  type AudioStream, type Av1Capabilities, type Av1Settings,
} from '~/shared/av1-settings'
import {
  copyWorkflow, createSelectionProfile, createWorkflowPreferences, restoreSelectionProfile, restoreWorkflowPreferences,
  trackSelectionModes,
  type EncodingRuntime, type IngestOptions, type NamedSelectionProfile, type SelectionProfile,
  type WorkflowFolder, type WorkflowInfo, type WorkflowPreferences, type WorkflowStatus,
} from '~/shared/workflow-settings'

const { t, locale, setLanguage } = useFramepressLocale()

type VideoState = 'ready' | 'compressing' | 'done' | 'error' | 'cancelled' | 'skipped'
type Output = {
  path: string
  size: number
  resultId?: string
  format?: Av1Settings['container']['format']
  trimmed?: boolean
  skipped?: boolean
  audioIndices?: number[]
  subtitleIndices?: number[]
  warnings?: string[]
  logPath?: string
  verification?: OutputVerification
  quality?: OutputQuality
  passSeconds?: number[]
  stageSeconds?: Partial<Record<'verifying' | 'quality' | 'saving', number>>
  encodedWidth?: number
  encodedHeight?: number
}
type VideoFile = {
  jobEdit?: JobEdit
  failedEdit?: JobEdit
  heldSequence?: number
  manual?: boolean
  physicalDrive?: string
  id: string
  lastJobId?: string
  name: string
  path?: string
  sourceVersion?: string
  autoEligible?: boolean
  partialSource?: boolean
  sourceChanged?: boolean
  reviewBeforeAutomatic?: boolean
  size: number
  width: number
  height: number
  duration: number
  chapters?: { start: number; end: number; title?: string }[]
  codec?: string
  fps?: number
  audioTracks?: AudioStream[]
  subtitleTracks?: { index: number; codec: string; language?: string; title?: string; forced?: boolean }[]
  hasChapters?: boolean
  dvdTitle?: number
  dvdName?: string
  format: string
  thumbnail?: string
  progress?: CompressionProgress
  state?: VideoState
  queued?: boolean
  output?: Output
  error?: string
}
type BatchProgressEntry = Omit<QueueProgressItem, 'percent'> & {
  stopAfterActive?: boolean
  destinationPlanId?: string
  beforeWait?: VideoState
  video: VideoFile
  sequence: number
  key: string | null
  reportedAt?: number
  peakConcurrency: number
  attempt?: number
  expectedSourceVersion?: string
}
type Selection = { videos: VideoFile[]; errors: string[]; cancelled?: boolean; discarded?: Record<string, number>; filtered?: number }
type Compression = {
  destinationPlanId?: string
  id: string
  videoId: string
  folder: string
  settings: Av1Settings
  selection: SelectionProfile
  runtime: EncodingRuntime
  sequence: number
  batchSize: number
  profileName: string
  lastAudioIndices: number[]
  lastSubtitleIndices: number[]
  allowTrackOmissions: boolean
  automatic?: boolean
  expectedSourceVersion?: string
  reviewedPlan?: string
  approvedPlans?: Record<string, string>
}
type BatchOptions = Omit<Compression, 'id' | 'videoId' | 'sequence'>
type RecoveryItem = { videoId: string; sequence: number; jobEdit?: JobEdit; sourceVersion?: string }
type SourceReference = { path: string; dvdTitle?: number }
type RememberedJob = SavedJob & { sourceVersion?: string; sourceChanged?: boolean; reviewBeforeAutomatic?: boolean; failed?: boolean; heldSequence?: number }
type DestinationRow = { videoId: string; sequence: number; path: string; action: 'create' | 'rename' | 'skip' | 'overwrite'; reason: 'queue' | 'source' | 'disk' | null }
type RecoverySnapshot = {
  items: (SourceReference & { sourceVersion: string; sequence: number; jobEdit?: JobEdit })[]
  changed: number
  affected: SourceReference[]
  committed: SourceReference[]
  terminal?: SourceReference[]
}
type StoredRecovery = RecoverySnapshot & ({ invalid: true } | { invalid?: false; options: BatchOptions })
type PendingRecovery = { items: RecoveryItem[]; options: BatchOptions; changed: number; affected: Set<string>; requiresReview?: boolean }
type TrackPlanRequest = Pick<Compression, 'settings' | 'lastAudioIndices' | 'lastSubtitleIndices'> & {
  selection: Pick<SelectionProfile, 'video' | 'audio' | 'subtitles' | 'metadata'>
}
type TrackPlan = { audioCount: number; subtitleCount: number; burnedSubtitle: boolean; losslessFlacTrim?: boolean; omitsTracks: boolean; warnings: string[]; blocked?: boolean; errors?: string[]; tracks?: PlannedTracks; planId?: string }
type TrackReview = { video: VideoFile; plan: TrackPlan } | { video: VideoFile; error: string }
type DesktopApi = {
  planDestinations?(jobs: { videoId: string; sequence: number; batchSize: number; folder: string; profileName: string; settings: { container: Pick<Av1Settings['container'], 'format'> }; selection: Pick<SelectionProfile, 'destination'> }[]): Promise<{ id: string; rows: DestinationRow[] }>
  onCommand?(fn: (value: { id: string; action: string; video?: VideoFile }) => void): () => void
  commandReply?(id: string, value: { error?: string; value?: unknown }): Promise<void>
  thumbnail?(id: string): Promise<string | undefined>
  inspectInstaller?(): Promise<{ version: string; hash: string; matches: boolean | null } | undefined>
  onScan?(callback: (progress: ScanProgress) => void): () => void
  cancelScan?(): Promise<void>
  importQueue?(): Promise<(Selection & { items: SavedJob[] }) | null>
  selectFiles(ingest: IngestOptions): Promise<Selection>
  addDroppedFiles(files: File[], ingest: IngestOptions): Promise<Selection>
  selectDirectoryVideos(ingest: IngestOptions): Promise<Selection>
  selectDvd(ingest: IngestOptions): Promise<Selection>
  restoreSources(paths: string[], ingest: IngestOptions): Promise<Selection>
  selectFolder(): Promise<string | null>
  defaultFolder(): Promise<string>
  compress(options: Compression): Promise<Output>
  cancel(id: string): Promise<boolean>
  pauseQueue?(paused: boolean): Promise<void>
  pauseJob?(id: string, paused: boolean): Promise<void>
  saveRecovery?(items: RecoveryItem[], options: BatchOptions): Promise<void>
  flushLocalStorage?(): Promise<void>
  retireRecovery?(items: Pick<RecoveryItem, 'videoId' | 'sequence'>[]): Promise<void>
  clearRecovery?(): Promise<void>
  loadRecovery?(): Promise<StoredRecovery | null>
  showItem(path: string): Promise<void>
  onProgress(callback: (progress: CompressionProgress & { id: string }) => void): () => void
  queueProgress?(fraction: number | null): void
  windowExpanded(): Promise<boolean>
  onWindowExpanded(callback: (expanded: boolean) => void): () => void
  windowAction(action: 'minimize' | 'maximize' | 'close'): void
  encoderCapabilities(): Promise<Av1Capabilities>
  trackPlan(videoId: string, request: TrackPlanRequest): Promise<TrackPlan>
  preview(videoId: string, picture: Av1Settings['picture'], filters: Av1Settings['filters']): Promise<string | null>
  cancelPreview?(): Promise<void>
  encodedPreview?(videoId: string, request: TrackPlanRequest & { runtime: EncodingRuntime }, clip: ClipRequest): Promise<PreviewPair | null>
  onPreviewProgress?(callback: (progress: CompressionProgress) => void): () => void
  comparisonInfo?(resultId: string): Promise<{ duration: number; audioTracks: AudioStream[] }>
  compareOutput?(resultId: string, clip: ClipRequest): Promise<PreviewPair | null>
  openResultLog?(resultId: string): Promise<void>
  chooseWorkflowFolder(kind: WorkflowFolder): Promise<string | null>
  chooseWorkflowFile(kind: 'player' | 'sound'): Promise<string | null>
  restoreOutputFolder(path: string): Promise<string | null>
  playAlert(path?: string): Promise<string | null | void>
  openVideo(path: string, playerPath?: string): Promise<void>
  completeQueue(action: WorkflowPreferences['general']['afterAction'], folder: string): Promise<void>
  recycleSource(videoId: string): Promise<boolean>
  openLogs(): Promise<void>
  setRuntimePrefs(preferences: WorkflowPreferences): Promise<void>
  workflowStatus(folder: string, options: WorkflowPreferences['process'], sourceVideoId?: string): Promise<WorkflowStatus>
  workflowInfo(): Promise<WorkflowInfo>
  watchFolder(ingest: IngestOptions): Promise<boolean>
  onDiscovered(callback: (result: Selection) => void): () => void
  filenamePreview(videoId: string | undefined, destination: SelectionProfile['destination'], format: string, profileName: string): Promise<string>
}
type HistoryItem = Pick<VideoFile, 'name' | 'dvdTitle' | 'dvdName'> & {
  id?: string
  resultId?: string
  sourcePath?: string
  path?: string
  size?: number
  date: number
  outcome?: 'success' | 'failure'
  error?: string
  edit?: JobEdit
  sequence?: number
  format?: Av1Settings['container']['format']
  width?: number
  height?: number
  originalSize?: number
  trimmed?: boolean
  verification?: OutputVerification
  quality?: OutputQuality
}
type SavedPreset = { id: string; name: string; settings: Av1Settings }
type PlaybackSource = { name: string; duration: number; audioTracks: AudioStream[] } & (
  { mode: 'sample'; videoId: string; request: TrackPlanRequest & { runtime: EncodingRuntime } }
  | { mode: 'result'; resultId: string; ready: boolean }
)

const presets = [
  { value: 'fast', label: 'Rápido', icon: Feather, crf: 34, speed: 10 },
  { value: 'balanced', label: 'Equilibrado', icon: Gauge, crf: 28, speed: 7 },
  { value: 'high', label: 'Alta calidad', icon: Sparkles, crf: 22, speed: 4 },
] as const
type BuiltInPreset = typeof presets[number]['value']
const steps = [
  { id: 'source', label: 'Origen', heading: 'Elige el origen' },
  { id: 'selection', label: 'Selección', heading: 'Títulos y pistas' },
  { id: 'export', label: 'Exportación', heading: 'Configura la salida' },
] as const
type Step = typeof steps[number]['id']
const settingsStorage = 'framepress-av1-settings'
const presetsStorage = 'framepress-av1-presets'
const selectedPresetStorage = 'framepress-av1-selected-preset'
const preferencesStorage = 'framepress-preferences-v1'
const selectionStorage = 'framepress-selection-v1'
const selectionProfilesStorage = 'framepress-selection-profiles-v1'
const queuedSourcesStorage = 'framepress-queue-sources-v1'
const rememberedTracksStorage = 'framepress-selected-tracks-v1'
const queueLearningStorage = 'neoncompress-queue-rates-v1'

const numberFormatter = computed(() => new Intl.NumberFormat(locale.value, { maximumFractionDigits: 1 }))
const percentageFormatter = computed(() => new Intl.NumberFormat(locale.value, { minimumFractionDigits: 2, maximumFractionDigits: 2 }))
const dateFormatter = computed(() => new Intl.DateTimeFormat(locale.value, { dateStyle: 'medium', timeStyle: 'short' }))
const videos = ref<VideoFile[]>([])
const desktop = shallowRef<DesktopApi>()
const windowExpanded = ref(false)
const activeStep = ref<Step>('source')
const stepTitle = ref<HTMLHeadingElement>()
const workspace = ref<HTMLElement>()
const history = ref<HistoryItem[]>([])
const recentHistorySources = new Map<string, VideoFile>()
const selectedHistory = shallowRef<HistoryItem>()
const repeatingHistory = ref(false)
const historyQuery = ref('')
const historyFilter = ref<'all' | 'success' | 'failure'>('all')
const visibleHistory = computed(() => {
  const query = historyQuery.value.trim().toLocaleLowerCase(locale.value)
  return history.value.filter(item => {
    const outcome = item.outcome ?? 'success'
    return (historyFilter.value === 'all' || outcome === historyFilter.value) &&
      (!query || displayVideoName(item).toLocaleLowerCase(locale.value).includes(query))
  })
})
const fileInput = ref<HTMLInputElement>()
const dialog = ref<HTMLDialogElement>()
const dialogKind = ref<'history' | 'presets' | 'video' | 'result'>('history')
const selectedVideo = ref<VideoFile>()
const settings = ref(createAv1Settings())
const draft = ref(createAv1Settings())
const advancedDialog = ref<HTMLDialogElement>()
const previewSource = shallowRef<VideoFile>()
const previewImage = ref('')
const previewPending = ref(false)
const previewError = ref('')
let previewRequest = 0
const playbackDialog = ref<HTMLDialogElement>()
const playbackSource = shallowRef<PlaybackSource>()
const playbackPair = shallowRef<PreviewPair>()
const playbackPending = ref(false)
const playbackProgress = ref(0)
const playbackError = ref('')
let playbackRequest = 0
const encoder = shallowRef<Av1Capabilities>()
const checkingEncoder = ref(false)
const savedPresets = ref<SavedPreset[]>([])
const presetInput = ref<HTMLInputElement>()
const presetName = ref('')
const loadedPresetId = ref<string>()
const presetError = ref('')
const renamingPreset = ref<string>()
const deletingPreset = ref<string>()
const folder = ref('')
const baseFolder = ref('')
const preferences = ref(createWorkflowPreferences())
const selection = ref(createSelectionProfile())
const selectionProfiles = ref<NamedSelectionProfile[]>([])
const selectedProfile = ref('')
const editingProfile = ref('')
const workflowMode = ref<'preferences' | 'selection'>('preferences')
const workflowDialog = ref<HTMLDialogElement>()
const workflowSession = ref(0)
const workflowDraft = ref(createWorkflowPreferences())
const selectionDraft = ref(createSelectionProfile())
const workflowStatus = shallowRef<WorkflowStatus>()
const workflowInfo = shallowRef<WorkflowInfo>()
const workflowIssue = ref('')
const outputPreview = ref('')
const systemDark = ref(false)
const filtersReady = ref(false)
const lastAudioIndices = ref<number[]>([])
const lastSubtitleIndices = ref<number[]>([])
const trackReviews = shallowRef<TrackReview[]>([])
const checkingTracks = ref(false)
const allowOmittedTracks = ref(false)
const dragging = ref(false)
const choosing = ref(false)
const editingJob = ref<VideoFile>()
const scan = ref<ScanProgress>()
const scanSummary = ref<{ accepted: number; skipped: number; reasons: string[] }>()
let stopScanEvents: (() => void) | undefined
watch(choosing, () => { scan.value = undefined }, { flush: 'sync' })
const choosingFolder = ref(false)
const processing = ref(false)
const draining = ref(false)
const planning = ref(false)
const destinationChanges = shallowRef<DestinationRow[]>([])
const cancelling = ref(false)
const manuallyPaused = ref(false)
const changingPause = ref<'pause' | 'resume'>()
const recovery = shallowRef<PendingRecovery>()
const recoveryBusy = ref(false)
const recoveryIssue = ref('')
const learnedTimings = shallowRef<QueueLearningModel>({})
const hasLearnedTimings = computed(() => Object.keys(learnedTimings.value).length > 0)
const estimateClock = ref(0)
const pauseReason = ref('')
const activeJobs = reactive(new Map<string, string>())
const pendingSourceUpdates = new Map<string, VideoFile>()
const toast = ref<{ message: string; error: boolean }>()
const batchSize = ref(0)
const batchFinished = ref(0)
const batchProgressEntries = ref<BatchProgressEntry[]>([])
const batchConcurrency = ref(1)
const dragDepth = ref(0)
let unsubscribeProgress: (() => void) | undefined
let unsubscribeDiscovered: (() => void) | undefined
let unsubscribeWindowExpanded: (() => void) | undefined
let themeMedia: MediaQueryList | undefined
let toastTimer: ReturnType<typeof setTimeout> | undefined
let autoStartNext = false
let retryingFailed = false
let filenameRequest = 0
let estimateTicker: ReturnType<typeof setInterval> | undefined
let nativePauseRequest: Promise<void> | undefined
let storageFlushTimer: ReturnType<typeof setTimeout> | undefined
const nativePauseApplied = ref(false)

const totalSize = computed(() => videos.value.reduce((sum, video) => sum + video.size, 0))
const pending = computed(() => videos.value.filter(video => video.queued !== false && video.state !== 'done' && video.state !== 'skipped'))
const failedJobs = computed(() => pending.value.filter(video => video.state === 'error'))
const waitingForStart = computed(() => batchProgressEntries.value.some(entry => entry.state === 'waiting' || entry.video.progress?.waitingFor === 'retry'))
const completed = computed(() => videos.value.filter(video => video.state === 'done').length)
const batchProgress = computed(() => {
  if (!processing.value) return -1
  return queueWorkFraction(batchProgressEntries.value.filter(entry => !draining.value || entry.state !== 'waiting').map(({ video, duration, passes, state, attemptedWork }) => ({
    duration: state === 'encoding' && video.progress?.knownDuration === false ? null : duration,
    passes, state, attemptedWork,
    percent: state !== 'waiting' ? video.progress?.percent : undefined,
  })))
})
const batchEta = computed(() => {
  if (!processing.value || manuallyPaused.value || cancelling.value || pauseReason.value) return null
  return queueForecast(batchProgressEntries.value.filter(entry => !draining.value || entry.state !== 'waiting').map(({ state, video, duration, passes, key, reportedAt, verify, quality, blocked }) => ({
    state, duration: video.progress?.knownDuration === false && state === 'encoding' ? null : duration, passes, key, verify, quality, saving: true, blocked,
    report: state === 'encoding' ? video.progress : undefined, reportedAt, drive: video.physicalDrive,
  })), batchConcurrency.value, preferences.value.process.learnTimings ? learnedTimings.value : {}, estimateClock.value)
})
const batchEtaLabel = computed(() => {
  if (planning.value) return t('Comprobando los destinos de la cola…')
  const eta = batchEta.value
  if (eta) {
    const now = new Date()
    const end = new Date(now.getTime() + eta.seconds * 1000)
    const day = end.toDateString() === now.toDateString() ? {} : { day: 'numeric', month: 'short' } as const
    const time = new Intl.DateTimeFormat(locale.value === 'es' ? 'es-ES' : 'en-US', { ...day, hour: '2-digit', minute: '2-digit' }).format(end)
    const label = !eta.includesChecks ? t('Fin de codificación {time} sin comprobaciones', { time })
      : draining.value ? t('Fin previsto de los activos {time}', { time }) : t('Fin previsto de la cola {time}', { time })
    const duration = eta.range ? formatRemainingTime(eta.range.low) + ' – ' + formatRemainingTime(eta.range.high) : formatRemainingTime(eta.seconds)
    const reliability = eta.confidence === 'high' ? t('Confianza alta') : eta.confidence === 'medium' ? t('Confianza media') : t('Estimación inicial')
    return [label, duration, reliability].join(' · ')
  }
  if (batchProgressEntries.value.some(entry => entry.state === 'encoding' && entry.video.progress?.phase === 'saving')) return t('Guardando archivo…')
  if (batchProgressEntries.value.some(entry => !entry.stopAfterActive && entry.blocked || entry.state === 'encoding' && entry.video.progress?.waitingFor === 'disk')) {
    return t('Hay trabajos en espera por espacio en disco')
  }
  if (batchProgressEntries.value.some(entry => entry.state === 'encoding' && (entry.video.progress?.phase === 'verifying' || entry.video.progress?.phase === 'quality'))) {
    return t('Estimación en espera durante la comprobación')
  }
  return t('Estimando la codificación de la cola…')
})
const completedLabel = computed(() => completed.value === 1 ? t('1 video comprimido') : t('{count} videos comprimidos', { count: completed.value }))
const completedTotals = computed(() => {
  if (processing.value || !completed.value || pending.value.some(video => !video.state || video.state === 'ready' || video.state === 'compressing')) return
  const finished = videos.value.flatMap(video => video.state === 'done' && video.output ? [{ original: video.size, final: video.output.size }] : [])
  if (!finished.length) return

  const original = finished.every(item => knownFileSize(item.original)) ? finished.reduce((sum, item) => sum + item.original, 0) : undefined
  const final = finished.every(item => knownFileSize(item.final)) ? finished.reduce((sum, item) => sum + item.final, 0) : undefined
  let change
  if (finished.length > 1 && knownFileSize(original) && knownFileSize(final)) {
    const percent = formatSizeDifference(original, final, percentageFormatter.value)
    if (final < original) change = { kind: 'smaller', label: t('{percent}% menos en total', { percent }) }
    else if (final > original) change = { kind: 'larger', label: t('{percent}% más en total', { percent }) }
    else change = { kind: 'equal', label: t('Mismo tamaño total') }
  }
  return { original, final, change }
})
const staged = computed(() => videos.value.filter(video => video.queued === false))
const stepHeading = computed(() => steps.find(step => step.id === activeStep.value)?.heading ?? steps[0].heading)
const dvdOnly = computed(() => videos.value.length > 0 && videos.value.every(video => video.dvdTitle !== undefined))
const invalidRangeSource = computed(() => pending.value.find(source => !validVideoRange(source.jobEdit?.video ?? selection.value.video)))
const rangeIssue = computed(() => invalidRangeSource.value
  ? t('Revisa el inicio y el final del rango de {name}.', { name: displayVideoName(invalidRangeSource.value) }) : '')
const trackReviewInput = computed(() => {
  if (activeStep.value !== 'export' || processing.value || !desktop.value?.trackPlan) return undefined
  const sources = pending.value.filter(video => video.path)
  if (!sources.length) return undefined
  return {
    api: desktop.value,
    sources,
    language: locale.value,
    requests: sources.map(source => planRequest(source)),
  }
})
const trackOmissions = computed(() => trackReviews.value.some(review => 'plan' in review && review.plan.omitsTracks))
const trackReviewBlocked = computed(() => Boolean(trackReviewInput.value && (
  checkingTracks.value || trackReviews.value.some(review => 'error' in review || review.plan.blocked || review.plan.errors?.length) || trackOmissions.value && !allowOmittedTracks.value
)))
const usesSourceFolder = computed(() => selection.value.destination.sourceFolder && (!pending.value.length || pending.value.some(source => !source.manual && !source.dvdTitle)))
const usesOtherFolder = computed(() => !usesSourceFolder.value || pending.value.some(source => source.manual || source.dvdTitle))
const folderName = computed(() => {
  const output = folder.value.split(/[\\/]/).filter(Boolean).at(-1) || t('Videos')
  if (!usesSourceFolder.value) return output
  return usesOtherFolder.value ? t('Carpeta de origen · {folder}', { folder: output }) : t('Carpeta de origen')
})
const selectionName = computed(() => selectionProfiles.value.find(profile => profile.id === selectedProfile.value)?.name ?? t('Predeterminada'))
const currentTheme = computed(() => preferences.value.general.theme === 'dark' || preferences.value.general.theme === 'system' && systemDark.value ? 'dark' : 'light')
const ingestOptions = computed<IngestOptions>(() => ({ ...copyWorkflow(preferences.value.ingest), selection: copyWorkflow(selection.value.video) }))
const encoderPresetNames = computed(() => [
  ...presets.map(preset => ({ id: `builtin:${preset.value}`, name: t(preset.label) })),
  ...savedPresets.value.map(preset => ({ id: preset.id, name: preset.name })),
])
const effectiveSettings = computed(() => batchSettings(selection.value))
const formatLabel = computed(() => {
  const fallback = effectiveSettings.value.container.format
  const sources = pending.value.length ? pending.value : videos.value.filter(video => video.output)
  const formats = new Set(sources.map(video => video.output?.format ?? video.jobEdit?.settings.container.format ?? fallback))
  if (!formats.size) formats.add(fallback)
  return containers.filter(item => formats.has(item.value)).map(item => item.label).join(' / ')
})
const assignedPreset = computed(() => encoderPresetNames.value.find(preset => preset.id === selection.value.automation.presetId))
const currentSettings = computed(() => JSON.stringify(settings.value))
const activePreset = computed(() => presets.find(item => JSON.stringify(builtInSettings(item.value)) === currentSettings.value)?.value)
const activeSavedPreset = computed(() => {
  const matches = savedPresets.value.filter(item => JSON.stringify(item.settings) === currentSettings.value)
  return matches.find(item => item.id === loadedPresetId.value) ?? matches[0]
})
const loadedPreset = computed(() => savedPresets.value.find(item => item.id === loadedPresetId.value) ?? activeSavedPreset.value)
const audioTracks = computed(() => previewSource.value?.audioTracks ?? pending.value.find(video => video.audioTracks?.length)?.audioTracks ?? [])
const encoderUnavailable = computed(() => Boolean(desktop.value && encoder.value?.available === false))
const encoderIssue = computed(() => {
  const { reason, code } = encoder.value ?? {}
  let message: string
  switch (reason) {
    case 'installation': message = t('No se pudo cargar el motor AV1. Revisa la instalación de NeonCompress.'); break
    case 'access': message = t('Windows denegó el acceso al motor AV1. Revisa los permisos de la instalación.'); break
    case 'timeout': message = t('El motor AV1 tardó demasiado en responder. Vuelve a comprobarlo en unos segundos.'); break
    case 'resources': message = t('Faltan recursos para iniciar AV1. Cierra aplicaciones que no necesites y vuelve a comprobarlo.'); break
    case 'buffer': message = t('La respuesta del motor AV1 superó el límite de la comprobación.'); break
    case 'ipc': message = t('No se pudo consultar el estado del motor AV1.'); break
    default: message = t('La prueba de codificación AV1 falló al iniciar el motor.')
  }
  return code ? `${message} · ${code}` : message
})
const statusMessage = computed(() => {
  if (choosing.value) return t('Leyendo videos…')
  if (cancelling.value) return t('Cancelando compresión…')
  if (processing.value && changingPause.value) return changingPause.value === 'pause' ? t('Aplicando pausa…') : t('Reanudando…')
  if (processing.value && manuallyPaused.value) return desktop.value?.pauseQueue ? t('Compresión en pausa') : t('Cola en pausa')
  if (processing.value && pauseReason.value) return pauseReason.value
  if (processing.value && draining.value) return t('Finalizando trabajos activos…')
  if (processing.value) {
    const finished = batchFinished.value
    const total = batchSize.value
    return activeJobs.size
      ? t('{active} en curso · {finished} de {total} procesados', { active: activeJobs.size, finished, total })
      : t('{finished} de {total} procesados', { finished, total })
  }
  if (checkingEncoder.value) return t('Comprobando el motor AV1…')
  if (encoderUnavailable.value) return t('Codificación AV1 no disponible')
  if (completed.value) return completedLabel.value
  return t('Listo')
})
const compressLabel = computed(() => {
  if (cancelling.value) return t('Cancelando…')
  if (processing.value) return t('Cancelar compresión')
  if (pending.value.length === 1) return t('Comprimir 1 video')
  if (pending.value.length > 1) return t('Comprimir {count} videos', { count: pending.value.length })
  return t('Comprimir videos')
})

async function viewStep(step: Step) {
  if (step === activeStep.value) return
  activeStep.value = step
  await nextTick()
  workspace.value?.scrollTo({ top: 0 })
  stepTitle.value?.focus({ preventScroll: true })
}

function includeAllTracks() {
  selection.value.audio.mode = 'all'
  selection.value.subtitles.mode = 'all'
  selection.value.subtitles.forced = false
  selection.value.subtitles.burn = 'none'
}

watch(trackReviewInput, (input, _previous, onCleanup) => {
  trackReviews.value = []
  allowOmittedTracks.value = false
  checkingTracks.value = Boolean(input)
  if (!input) return

  let cancelled = false
  const timer = setTimeout(async () => {
    const reviews: TrackReview[] = []
    for (let index = 0; index < input.sources.length && !cancelled; index += 6) {
      const batch = input.sources.slice(index, index + 6)
      const results = await Promise.all(batch.map(async (video, i) => {
        try {
          const request = input.requests[index + i]!
          if (!validVideoRange(request.selection.video)) return { video, error: t('Revisa el inicio y el final del rango.') }
          return { video, plan: await input.api.trackPlan(video.id, request) }
        } catch (error) {
          return { video, error: errorText(error) }
        }
      }))
      reviews.push(...results)
    }
    if (cancelled) return
    trackReviews.value = reviews
    checkingTracks.value = false
  }, 140)
  onCleanup(() => { cancelled = true; clearTimeout(timer) })
}, { flush: 'sync' })

function bytes(size: number) {
  return formatFileSize(size, numberFormatter.value)
}

function displayVideoName(video: Pick<VideoFile, 'name' | 'dvdTitle' | 'dvdName'>) {
  if (video.dvdTitle && video.dvdName) return t('{name} · Título {title}', { name: video.dvdName, title: video.dvdTitle })
  return video.name
}

function sourceKey(source: { path?: string; dvdTitle?: number; id?: string }) {
  const path = source.path ?? source.id ?? ''
  return source.dvdTitle ? `${path}\u0000${source.dvdTitle}` : path
}

function time(seconds: number) {
  const rounded = Math.floor(seconds)
  const hours = Math.floor(rounded / 3600)
  const minutes = Math.floor(rounded % 3600 / 60)
  const remainder = rounded % 60
  const clock = [minutes, remainder].map(part => String(part).padStart(2, '0')).join(':')
  return hours ? `${hours}:${clock}` : clock
}

function errorText(error: unknown) {
  return error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : String(error)
}

function notify(message: string, error = false) {
  if (toastTimer) clearTimeout(toastTimer)
  toast.value = { message, error }
  toastTimer = setTimeout(() => { toast.value = undefined }, 5500)
}

function appendSelection({ videos: incoming, errors, cancelled, discarded, filtered }: Selection, { automate = true, queued = selection.value.automation.autoQueue } = {}) {
  let added = 0
  let updated = 0
  let autoAdded = false
  if (incoming.length) {
    const existing = [...videos.value]
    const known = new Map(existing.map((video, index) => [sourceKey(video), index]))
    for (const video of incoming) {
      const key = sourceKey(video)
      const position = known.get(key)
      if (position !== undefined) {
        const previous = existing[position]
        // Keep the old row intact until its job ends, then review the replacement separately.
        if (previous && previous.id !== video.id) {
          if (processing.value) pendingSourceUpdates.set(key, video)
          else existing[position] = replacedSource(previous, video)
          updated++
        }
        continue
      }
      known.set(key, existing.length)
      const manual = video.manual || video.partialSource || cancelled || undefined
      existing.push({ ...video, queued, manual, reviewBeforeAutomatic: video.reviewBeforeAutomatic || draining.value || retryingFailed })
      if (!manual && video.autoEligible) autoAdded = true
      added++
    }
    videos.value = existing
  }
  if (choosing.value) {
    const counts = { filters: filtered || 0, size: 0, format: 0, unavailable: 0, ...discarded, duplicates: incoming.length - added - updated }
    const labels = { filters: t('No cumple los filtros de duración o resolución'), size: t('Archivo demasiado pequeño'),
      format: t('Formato no seleccionado'), unavailable: t('Origen no disponible'), duplicates: t('Duplicados') }
    const skipped = Object.values(counts).reduce((a,b) => a+b,errors.length)
    const reasons = Object.entries(counts).filter(([,n]) => n > 0).map(([k,n]) => labels[k as keyof typeof labels] + ' · ' + n)
    scanSummary.value = skipped || incoming.length > 3 ? { accepted: added + updated, skipped, reasons: [...reasons, ...errors.slice(0, 25)] } : undefined
  }
  if (errors.length) notify(errors.slice(0, 2).join(' · '), true)
  if (cancelled) notify(t('Análisis detenido. Se han añadido {count} vídeos.', { count: added }))
  if (autoAdded && queued && automate && selection.value.automation.autoStart && !draining.value && !retryingFailed && !cancelling.value) {
    if (processing.value) autoStartNext = true
    else queueMicrotask(() => { void runCompression(true) })
  }
}

function replacedSource(previous: VideoFile, current: VideoFile): VideoFile {
  const interrupted = recovery.value
  if (interrupted?.items.some(item => item.videoId === previous.id)) {
    recovery.value = { ...interrupted, items: interrupted.items.filter(item => item.videoId !== previous.id), changed: interrupted.changed + 1 }
  }
  return { ...current, queued: previous.queued, manual: true, sourceChanged: true }
}

function applySourceUpdates() {
  if (!pendingSourceUpdates.size) return
  videos.value = videos.value.map(previous => {
    const current = pendingSourceUpdates.get(sourceKey(previous))
    return current && current.id !== previous.id ? replacedSource(previous, current) : previous
  })
  pendingSourceUpdates.clear()
}

async function chooseVideos(source: 'files' | 'directory' | 'dvd' = 'files') {
  if (processing.value || choosing.value) return
  if (!desktop.value) {
    fileInput.value?.click()
    return
  }
  choosing.value = true
  try {
    const { selectDvd, selectDirectoryVideos, selectFiles } = desktop.value
    const select = source === 'dvd' ? selectDvd : source === 'directory' ? selectDirectoryVideos : selectFiles
    if (select) appendSelection(await select(ingestOptions.value))
  } catch (error) {
    notify(errorText(error), true)
  } finally {
    choosing.value = false
  }
}

async function addBrowserFiles(files: File[]) {
  const selection: Selection = { videos: [], errors: [] }
  const { selection: filter, minDuration, order } = ingestOptions.value
  const tokens = filter.extensions.trim().toLowerCase().split(/[\s,;|]+/).filter(Boolean).map(extension => extension.replace(/^\*?\./, ''))
  const extensions = new Set(!tokens.length || tokens.includes('*') ? videoExtensions : tokens.filter(token => /^[a-z0-9]{1,12}$/.test(token)))
  const minimum = Math.max(minDuration, filter.minimumMinutes * 60)
  for (const file of files) {
    const extension = file.name.split('.').at(-1)?.toLowerCase() ?? ''
    if (!extensions.has(extension)) {
      selection.errors.push(t('Archivo incompatible: {name}', { name: file.name }))
      continue
    }
    const metadata = await browserMetadata(file)
    if (file.size < filter.minimumMB * 1_000_000 ||
      minimum && metadata.duration < minimum ||
      filter.maximumMinutes && (!metadata.duration || metadata.duration > filter.maximumMinutes * 60) ||
      filter.width && (filter.widthOp === 'gte' ? metadata.width < filter.width : metadata.width > filter.width) ||
      filter.height && (filter.heightOp === 'gte' ? metadata.height < filter.height : metadata.height > filter.height)) {
      selection.errors.push(t('Fuera de los filtros de selección: {name}', { name: file.name }))
      continue
    }
    selection.videos.push({
      id: `${file.name}-${file.size}-${file.lastModified}`,
      name: file.name,
      size: file.size,
      format: file.name.split('.').at(-1)?.toUpperCase() ?? 'VIDEO',
      ...metadata,
    })
  }
  if (order === 'alphabetical') selection.videos.sort((a, b) => a.name.localeCompare(b.name, locale.value, { numeric: true }))
  appendSelection(selection)
}

function browserMetadata(file: File): Promise<Pick<VideoFile, 'width' | 'height' | 'duration'>> {
  return new Promise(resolve => {
    const video = document.createElement('video')
    const url = URL.createObjectURL(file)
    const stop = window.setTimeout(complete, 2000)
    video.preload = 'metadata'
    video.onloadedmetadata = complete
    video.onerror = complete
    video.src = url

    function complete() {
      window.clearTimeout(stop)
      resolve({
        width: video.videoWidth,
        height: video.videoHeight,
        duration: Number.isFinite(video.duration) ? video.duration : 0,
      })
      video.onloadedmetadata = null
      video.onerror = null
      video.removeAttribute('src')
      URL.revokeObjectURL(url)
    }
  })
}

async function inputChanged(event: Event) {
  const input = event.target as HTMLInputElement
  const files = Array.from(input.files ?? [])
  input.value = ''
  choosing.value = true
  try {
    await addBrowserFiles(files)
  } catch (error) {
    notify(errorText(error), true)
  } finally {
    choosing.value = false
  }
}

function enterDrop(event: DragEvent) {
  if (!event.dataTransfer?.types.includes('Files') || processing.value || choosing.value) return
  dragDepth.value++
  dragging.value = true
}

function leaveDrop() {
  dragDepth.value = Math.max(0, dragDepth.value - 1)
  if (!dragDepth.value) dragging.value = false
}

function dragOver(event: DragEvent) {
  if (event.dataTransfer) event.dataTransfer.dropEffect = processing.value || choosing.value ? 'none' : 'copy'
}

async function dropVideos(event: DragEvent) {
  dragging.value = false
  dragDepth.value = 0
  if (processing.value || choosing.value) return
  const files = Array.from(event.dataTransfer?.files ?? [])
  if (!files.length) return
  choosing.value = true
  try {
    if (desktop.value) appendSelection(await desktop.value.addDroppedFiles(files, ingestOptions.value))
    else await addBrowserFiles(files)
  } catch (error) {
    notify(errorText(error), true)
  } finally {
    choosing.value = false
  }
}

function builtInSettings(value: BuiltInPreset) {
  const next = createAv1Settings()
  const selected = presets.find(item => item.value === value)
  if (selected) {
    next.video.crf = selected.crf
    next.video.preset = selected.speed
  }
  return next
}

function choosePreset(value: BuiltInPreset) {
  loadedPresetId.value = undefined
  settings.value = builtInSettings(value)
}

function clearPreview() {
  if (previewPending.value) void desktop.value?.cancelPreview?.().catch(() => undefined)
  previewRequest++
  previewImage.value = ''
  previewError.value = ''
  previewPending.value = false
}

function showPlayback(source: PlaybackSource) {
  clearPreview()
  playbackSource.value = source
  playbackPair.value = undefined
  playbackProgress.value = 0
  playbackError.value = ''
  if (!playbackDialog.value?.open) playbackDialog.value?.showModal()
}

function openEncodedSample(video = previewSource.value) {
  if (!video?.path || !desktop.value?.encodedPreview || processing.value) return
  const plan = planRequest(video)
  if (advancedDialog.value?.open) plan.settings = copySettings(draft.value)
  showPlayback({
    name: displayVideoName(video), mode: 'sample', videoId: video.id,
    duration: selectedDuration(video, plan.selection.video) ?? 0, audioTracks: video.audioTracks ?? [],
    request: { ...plan, runtime: encodingRuntime(preferences.value) },
  })
}

async function openComparison(resultId: string, name: string) {
  if (!desktop.value?.compareOutput || !desktop.value.comparisonInfo || processing.value) return
  const current = ++playbackRequest
  showPlayback({ name, mode: 'result', resultId, duration: 0, audioTracks: [], ready: false })
  playbackPending.value = true
  try {
    const info = await desktop.value.comparisonInfo(resultId)
    if (current === playbackRequest) playbackSource.value = { name, mode: 'result', resultId, ready: true, ...info }
  } catch (error) {
    if (current === playbackRequest) playbackError.value = errorText(error)
  } finally {
    if (current === playbackRequest) playbackPending.value = false
  }
}

async function generatePlayback(clip: ClipRequest) {
  const source = playbackSource.value
  const api = desktop.value
  if (!source || !api || playbackPending.value || source.mode === 'result' && !source.ready) return
  const current = ++playbackRequest
  playbackPending.value = true
  playbackError.value = ''
  playbackProgress.value = 0
  const unsubscribe = api.onPreviewProgress?.(report => {
    if (current === playbackRequest) playbackProgress.value = report.percent
  })
  try {
    const pair = source.mode === 'sample'
      ? await api.encodedPreview?.(source.videoId, copyWorkflow(source.request), clip)
      : await api.compareOutput?.(source.resultId, clip)
    if (current === playbackRequest && pair) playbackPair.value = pair
  } catch (error) {
    if (current === playbackRequest) playbackError.value = errorText(error)
  } finally {
    unsubscribe?.()
    if (current === playbackRequest) playbackPending.value = false
  }
}

function cancelPlayback() {
  playbackRequest++
  playbackPending.value = false
  void desktop.value?.cancelPreview?.().catch(() => undefined)
}

function closePlayback() {
  if (playbackPending.value) cancelPlayback()
  playbackSource.value = undefined
  playbackPair.value = undefined
}

function openAdvanced(video?: VideoFile) {
  if (processing.value) return
  previewSource.value = video?.path ? video : videos.value.find(item => item.path)
  clearPreview()
  draft.value = copySettings(settings.value)
  advancedDialog.value?.showModal()
}

function previewVideo(video: VideoFile) {
  dialog.value?.close()
  openAdvanced(video)
}

async function previewDraft() {
  const source = previewSource.value
  if (!source || !desktop.value?.preview || previewPending.value) return
  const current = ++previewRequest
  const { picture, filters } = copySettings(draft.value)
  previewPending.value = true
  previewError.value = ''
  try {
    const image = await desktop.value.preview(source.id, picture, filters)
    if (current === previewRequest && image) previewImage.value = image
  } catch (error) {
    if (current === previewRequest) previewError.value = errorText(error)
  } finally {
    if (current === previewRequest) previewPending.value = false
  }
}

function applyAdvanced() {
  settings.value = copySettings(draft.value)
  advancedDialog.value?.close()
}

function changeContainer(event: Event) {
  const value = (event.target as HTMLSelectElement).value
  const format = containers.find(container => container.value === value)?.value
  if (!format) return
  settings.value.container.format = format
  if (format !== 'webm') return

  const compatible = new Set(['copy', 'opus', 'vorbis'])
  for (const track of settings.value.audio.tracks) {
    if (!compatible.has(track.codec)) track.codec = 'opus'
  }
  const fallback = settings.value.audio.fallback
  if (fallback !== 'none' && fallback !== 'opus' && fallback !== 'vorbis') settings.value.audio.fallback = 'opus'
}

function writeStorage(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value))
    if (desktop.value?.flushLocalStorage && storageFlushTimer === undefined) {
      storageFlushTimer = setTimeout(() => { void flushLocalStorage().catch(error => notify(errorText(error), true)) }, 40)
    }
  } catch {
    // Keep settings available for this session if storage is disabled.
  }
}

async function flushLocalStorage() {
  await nextTick()
  if (storageFlushTimer !== undefined) clearTimeout(storageFlushTimer)
  storageFlushTimer = undefined
  await desktop.value?.flushLocalStorage?.()
}

function savePreset() {
  const name = presetName.value.trim()
  if (!name) return
  const conflicting = savedPresets.value.some(preset => preset.id !== renamingPreset.value && preset.name.toLocaleLowerCase() === name.toLocaleLowerCase())
  if (conflicting) {
    presetError.value = t('Ya existe un preajuste con ese nombre.')
    return
  }
  if (renamingPreset.value) {
    const preset = savedPresets.value.find(item => item.id === renamingPreset.value)
    if (preset) preset.name = name
    renamingPreset.value = undefined
  } else {
    const preset = { id: crypto.randomUUID(), name, settings: copySettings(settings.value) }
    savedPresets.value.push(preset)
    loadedPresetId.value = preset.id
  }
  presetName.value = ''
  presetError.value = ''
}

function usePreset(preset: SavedPreset) {
  loadedPresetId.value = preset.id
  settings.value = copySettings(preset.settings)
  dialog.value?.close()
}

function renamePreset(preset: SavedPreset) {
  presetError.value = ''
  renamingPreset.value = preset.id
  presetName.value = preset.name
  presetInput.value?.focus()
  presetInput.value?.select()
}

function deletePreset(id: string) {
  if (deletingPreset.value !== id) {
    deletingPreset.value = id
    return
  }
  savedPresets.value = savedPresets.value.filter(preset => preset.id !== id)
  if (loadedPresetId.value === id) loadedPresetId.value = undefined
  deletingPreset.value = undefined
  if (renamingPreset.value === id) {
    renamingPreset.value = undefined
    presetName.value = ''
  }
}

function updatePreset() {
  if (!loadedPreset.value) return
  loadedPreset.value.settings = copySettings(settings.value)
}

function exportPreset(preset?: SavedPreset) {
  const name = preset?.name ?? activeSavedPreset.value?.name ?? t('Ajustes AV1')
  const content = JSON.stringify({ type: 'neoncompress-av1-preset', version: 1, name, settings: preset?.settings ?? settings.value }, null, 2)
  downloadText(`${name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')}.neoncompress.json`, content)
}

async function importPreset(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file) return
  try {
    if (file.size > 200_000) throw new Error(t('El archivo del preajuste es demasiado grande.'))
    const raw = JSON.parse(await file.text())
    const compatibleType = raw?.type === 'neoncompress-av1-preset' || raw?.type === 'framepress-av1-preset'
    if (!compatibleType || raw.version !== 1 || typeof raw.name !== 'string' || !raw.name.trim() || !raw.settings?.video || !raw.settings?.container) {
      throw new Error(t('Elige un preajuste JSON de NeonCompress.'))
    }
    const baseName = raw.name.trim().slice(0, 64)
    let name = baseName
    let suffix = 2
    while (savedPresets.value.some(preset => preset.name.toLocaleLowerCase() === name.toLocaleLowerCase())) {
      name = `${baseName.slice(0, 58)} (${suffix++})`
    }
    const preset = { id: crypto.randomUUID(), name, settings: restoreAv1Settings(raw.settings) }
    savedPresets.value.push(preset)
    loadedPresetId.value = preset.id
    settings.value = copySettings(preset.settings)
    presetError.value = ''
  } catch (error) {
    presetError.value = errorText(error)
  }
}

function updateSystemTheme() {
  systemDark.value = themeMedia?.matches ?? false
}

function openWorkflow(mode: typeof workflowMode.value, keepDraft = false) {
  if (processing.value) return
  backupIssue.value = ''
  if (!keepDraft) {
    workflowDraft.value = copyWorkflow(preferences.value)
    selectionDraft.value = copyWorkflow(selection.value)
    editingProfile.value = selectedProfile.value
  }
  workflowMode.value = mode
  workflowIssue.value = ''
  if (!workflowDialog.value?.open) {
    workflowSession.value++
    outputPreview.value = ''
    workflowDialog.value?.showModal()
  }
  void updateFilenamePreview()
}

function openEncoderFromWorkflow() {
  workflowDialog.value?.close()
  openAdvanced()
}

function resetWorkflow() {
  workflowIssue.value = ''
  if (workflowMode.value === 'preferences') workflowDraft.value = createWorkflowPreferences()
  else {
    selectionDraft.value = createSelectionProfile()
    editingProfile.value = ''
  }
}

async function updateFilenamePreview() {
  if (!workflowDialog.value?.open || workflowMode.value !== 'selection') return
  const token = ++filenameRequest
  const { source, destination, format, profile } = filenamePreviewInput.value
  try {
    const preview = await desktop.value?.filenamePreview?.(source, destination, format, profile)
    if (token === filenameRequest) outputPreview.value = preview || ''
  } catch {
    if (token === filenameRequest) outputPreview.value = ''
  }
}

const filenamePreviewInput = computed(() => {
  const source = videos.value.find(video => video.path)
  return {
    source: source?.id,
    destination: copyWorkflow(selectionDraft.value.destination),
    format: source?.jobEdit?.settings.container.format ?? batchSettings(selectionDraft.value).container.format,
    profile: selectionProfiles.value.find(profile => profile.id === editingProfile.value)?.name ?? t('Predeterminada'),
  }
})

async function selectWorkflowFolder(kind: WorkflowFolder) {
  if (!desktop.value) {
    workflowIssue.value = t('Abre NeonCompress en el escritorio para elegir una carpeta.')
    return
  }
  try {
    const path = await desktop.value.chooseWorkflowFolder(kind)
    if (!path) return
    if (kind === 'output') selectionDraft.value.destination.folder = path
    if (kind === 'logs') workflowDraft.value.advanced.logFolder = path
    if (kind === 'previews') workflowDraft.value.advanced.previewFolder = path
    if (kind === 'watch') workflowDraft.value.ingest.watchFolder = path
    workflowIssue.value = ''
  } catch (error) {
    workflowIssue.value = errorText(error)
  }
}

async function chooseWorkflowFile(kind: 'player' | 'sound') {
  if (!desktop.value) return
  try {
    const path = await desktop.value.chooseWorkflowFile(kind)
    if (path && kind === 'player') workflowDraft.value.general.playerPath = path
    if (path && kind === 'sound') workflowDraft.value.general.soundPath = path
  } catch (error) {
    workflowIssue.value = errorText(error)
  }
}

async function openLogs() {
  try {
    await desktop.value?.openLogs()
  } catch (error) {
    workflowIssue.value = errorText(error)
  }
}

function saveSelectionProfile(value: string) {
  const name = value.trim().slice(0, 64)
  if (!name) return
  const collision = selectionProfiles.value.find(profile => profile.name.toLocaleLowerCase() === name.toLocaleLowerCase())
  if (collision && collision.id !== editingProfile.value) {
    workflowIssue.value = t('Ya existe un perfil de selección con ese nombre.')
    return
  }
  const profile = { id: collision?.id ?? crypto.randomUUID(), name, settings: restoreSelectionProfile(selectionDraft.value) }
  if (collision) selectionProfiles.value = selectionProfiles.value.map(item => item.id === profile.id ? profile : item)
  else selectionProfiles.value.push(profile)
  editingProfile.value = profile.id
  workflowIssue.value = ''
}

function loadSelectionProfile(id: string) {
  selectionDraft.value = copyWorkflow(selectionProfiles.value.find(profile => profile.id === id)?.settings ?? createSelectionProfile())
  editingProfile.value = id
  workflowIssue.value = ''
}

function renameSelectionProfile({ id, name }: { id: string; name: string }) {
  const cleaned = name.trim().slice(0, 64)
  if (!cleaned) return
  if (selectionProfiles.value.some(profile => profile.id !== id && profile.name.toLocaleLowerCase() === cleaned.toLocaleLowerCase())) {
    workflowIssue.value = t('Ya existe un perfil de selección con ese nombre.')
    return
  }
  const profile = selectionProfiles.value.find(item => item.id === id)
  if (profile) profile.name = cleaned
  workflowIssue.value = ''
}

function deleteSelectionProfile(id: string) {
  selectionProfiles.value = selectionProfiles.value.filter(profile => profile.id !== id)
  if (editingProfile.value === id) loadSelectionProfile('')
  if (selectedProfile.value === id) selectedProfile.value = ''
}

async function refreshDestination() {
  const preferred = selection.value.destination.folder
  if (desktop.value && preferred && preferred !== folder.value) {
    const restored = await desktop.value.restoreOutputFolder?.(preferred)
    if (!restored) {
      selection.value.destination.folder = ''
      notify(t('La carpeta guardada ya no está disponible. Se usará la carpeta predeterminada.'), true)
    }
    folder.value = restored || baseFolder.value
  } else {
    folder.value = preferred || baseFolder.value
  }
}

async function applyWorkflow() {
  workflowIssue.value = ''
  try {
    const next = restoreWorkflowPreferences(workflowDraft.value)
    const profile = workflowMode.value === 'selection' ? restoreSelectionProfile(selectionDraft.value) : undefined
    if (profile && (profile.video.maximumMinutes && profile.video.maximumMinutes < profile.video.minimumMinutes || !validVideoRange(profile.video))) {
      workflowIssue.value = t('Revisa que el final del intervalo sea posterior al inicio.')
      return
    }
    if (next.ingest.watchMode !== 'off' && !next.ingest.watchFolder) {
      workflowIssue.value = t('Elige una carpeta para activar la vigilancia.')
      return
    }
    if (desktop.value) {
      await desktop.value.setRuntimePrefs?.(next)
      if (!next.advanced.rememberSources && !next.advanced.resumeQueue) {
        await desktop.value.clearRecovery?.()
        recovery.value = undefined
      }
    }
    preferences.value = next
    if (profile) {
      selection.value = profile
      selectedProfile.value = editingProfile.value
    }
    await refreshDestination()
    await desktop.value?.watchFolder?.(ingestOptions.value)
    await flushLocalStorage()
    workflowDialog.value?.close()
  } catch (error) {
    workflowIssue.value = errorText(error)
  }
}

async function chooseFolder() {
  if (!desktop.value) {
    notify(t('Abre NeonCompress en el escritorio para cambiar la carpeta de destino.'))
    return
  }
  choosingFolder.value = true
  try {
    const chosen = await desktop.value.selectFolder()
    if (chosen) {
      folder.value = chosen
      selection.value.destination.folder = chosen
      selection.value.destination.sourceFolder = false
    }
  } catch (error) {
    notify(errorText(error), true)
  } finally {
    choosingFolder.value = false
  }
}

function removeVideo(id: string) {
  videos.value = videos.value.filter(video => video.id !== id)
}

function enqueueVideos() {
  for (const video of staged.value) video.queued = true
  if (selection.value.automation.autoStart) void runCompression(true)
}

function saveHistoryEntry(video: VideoFile, job: BatchOptions, sequence: number, entry: Partial<HistoryItem>) {
  const { name, dvdTitle, dvdName } = video
  const id = crypto.randomUUID()
  const remember = preferences.value.advanced.rememberSources || preferences.value.advanced.resumeQueue
  const result: HistoryItem = {
    id, name, dvdTitle, dvdName, date: Date.now(), sequence, edit: editFromOptions(job),
    sourcePath: remember ? video.path : undefined,
    originalSize: knownFileSize(video.size) ? video.size : undefined,
    ...entry,
  }
  recentHistorySources.set(id, video)
  history.value = [result, ...history.value].slice(0, 100)
  const oldest = recentHistorySources.keys().next()
  if (recentHistorySources.size > 100 && !oldest.done) recentHistorySources.delete(oldest.value)
  writeStorage('framepress-history', history.value)
}

function recordOutput(video: VideoFile, output: Output, job: BatchOptions, sequence: number) {
  saveHistoryEntry(video, job, sequence, {
    outcome: 'success',
    path: output.path,
    size: output.size,
    resultId: output.resultId,
    format: job.settings.container.format,
    width: output.encodedWidth,
    height: output.encodedHeight,
    trimmed: output.trimmed,
    verification: output.verification,
    quality: output.quality,
  })
}

function recordFailedOutput(video: VideoFile, error: string, job: BatchOptions, sequence: number) {
  saveHistoryEntry(video, job, sequence, {
    outcome: 'failure', error, resultId: video.lastJobId,
  })
}

async function openOutput(path: string) {
  try {
    await desktop.value?.showItem(path)
  } catch (error) {
    notify(errorText(error), true)
  }
}

function showHistoryResult(item: HistoryItem) {
  selectedHistory.value = item
  dialogKind.value = 'result'
}

async function openResultLog(resultId: string) {
  try {
    await desktop.value?.openResultLog?.(resultId)
  } catch (error) {
    notify(errorText(error), true)
  }
}

async function playHistoryOutput(file: string) {
  try {
    await desktop.value?.openVideo?.(file, preferences.value.general.playerPath)
  } catch (error) {
    notify(errorText(error), true)
  }
}

async function repeatHistory(item: HistoryItem) {
  if (processing.value || repeatingHistory.value || recovery.value) return
  const edit = restoreJob(item.edit)
  if (!edit) return
  repeatingHistory.value = true
  try {
    const previous = item.id ? recentHistorySources.get(item.id) : undefined
    let source = previous && videos.value.find(video => video.id === previous.id)
    if (!source && item.sourcePath && desktop.value?.restoreSources) {
      const restored = await desktop.value.restoreSources([item.sourcePath], ingestOptions.value)
      source = restored.videos.find(video => sourceKey(video) === sourceKey({ path: item.sourcePath, dvdTitle: item.dvdTitle }))
    }
    source ??= previous
    if (!source?.path) {
      notify(t('Vuelve a añadir el archivo original para repetir este trabajo.'), true)
      return
    }
    const ready: VideoFile = {
      ...source, queued: true, manual: true, state: 'ready', jobEdit: edit,
      output: undefined, error: undefined, progress: undefined, lastJobId: undefined,
    }
    const index = videos.value.findIndex(video => sourceKey(video) === sourceKey(ready))
    if (index < 0) videos.value.push(ready)
    else videos.value.splice(index, 1, ready)
    dialog.value?.close()
    await viewStep('selection')
    notify(t('El trabajo se añadió a la cola con sus ajustes anteriores.'))
  } catch (error) {
    notify(errorText(error), true)
  } finally {
    repeatingHistory.value = false
  }
}

function outputDimensions(width?: number, height?: number) {
  return width && height ? `${width} × ${height}` : '—'
}

function displayedResolution(video: VideoFile) {
  if (video.output) return outputDimensions(video.output.encodedWidth, video.output.encodedHeight)
  const { sizeMode, width, height } = editFor(video).settings.picture
  if (sizeMode === 'source') return t('Original')
  const dimensions = outputDimensions(width, height)
  return sizeMode === 'fit' ? t('Hasta {dimensions}', { dimensions }) : dimensions
}

function batchSettings(profile: SelectionProfile) {
  const presetId = profile.automation.presetId
  const builtIn = presets.find(preset => `builtin:${preset.value}` === presetId)
  if (builtIn) return builtInSettings(builtIn.value)
  const saved = savedPresets.value.find(preset => preset.id === presetId)
  return copySettings(saved?.settings ?? settings.value)
}

function editFromOptions(job: BatchOptions): JobEdit {
  const { audio, subtitles, video, metadata } = job.selection
  return copyWorkflow({ settings: job.settings, audio, subtitles, video, metadata,
    previousAudio: audio.mode === 'last' ? job.lastAudioIndices : undefined,
    previousSubtitles: subtitles.mode === 'last' ? job.lastSubtitleIndices : undefined })
}
let stopCommands: (() => void) | undefined
async function localCommand({ id, action, video }: { id: string; action: string; video?: VideoFile }) {
  const reply = desktop.value?.commandReply
  if (!reply) return
  try {
    let value: unknown
    if (action === 'plan' && video) value = planRequest(videos.value.find(item => item.id === video.id) ?? video)
    else if (action === 'add' && video) {
      if (!canEditQueue.value) throw new Error('BUSY')
      value = !videos.value.some(item => sourceKey(item) === sourceKey(video))
      if (value) appendSelection({ videos: [{ ...video, manual: true }], errors: [] }, { automate: false, queued: true })
    } else {
      if (action !== 'status' && processing.value && (action === 'pause') !== manuallyPaused.value) await toggleQueuePause()
      value = { running: processing.value, paused: manuallyPaused.value || Boolean(pauseReason.value),
        pending: pending.value.length, completed: completed.value, fraction: batchProgress.value,
        tasks: videos.value.filter(video => video.state === 'compressing').map(video => ({ name: video.name, progress: video.progress })) }
    }
    await reply(id, { value: copyWorkflow(value) })
  } catch (error) { await reply(id, { error: errorText(error) }) }
}
function restoreJob(value: unknown): JobEdit | undefined {
  if (!value || typeof value !== 'object' || !('settings' in value)) return
  const { audio, subtitles, video, metadata } = restoreSelectionProfile(value)
  const previousAudio = audio.mode === 'last' && 'previousAudio' in value && Array.isArray(value.previousAudio) ? indexList(value.previousAudio) : undefined
  const previousSubtitles = subtitles.mode === 'last' && 'previousSubtitles' in value && Array.isArray(value.previousSubtitles) ? indexList(value.previousSubtitles) : undefined
  return { settings: restoreAv1Settings(value.settings), audio, subtitles, video, metadata, previousAudio, previousSubtitles }
}
function editFor(source: VideoFile): JobEdit {
  const { audio, subtitles, video, metadata } = selection.value
  return copyWorkflow(source.jobEdit ?? { settings: effectiveSettings.value, audio, subtitles, video, metadata })
}
function planRequest(source: VideoFile): TrackPlanRequest {
  const { settings, previousAudio, previousSubtitles, ...profile } = editFor(source)
  return { settings, selection: profile, lastAudioIndices: previousAudio ?? [...lastAudioIndices.value],
    lastSubtitleIndices: previousSubtitles ?? [...lastSubtitleIndices.value] }
}
function jobOptions(source: VideoFile, options: BatchOptions): BatchOptions {
  const result = { ...options }
  result.reviewedPlan = options.approvedPlans?.[source.id]
  result.allowTrackOmissions = Boolean(result.allowTrackOmissions && result.reviewedPlan)
  delete result.approvedPlans
  if (source.jobEdit) {
    const { settings, previousAudio, previousSubtitles, ...profile } = copyWorkflow(source.jobEdit)
    result.lastAudioIndices = previousAudio ?? options.lastAudioIndices
    result.lastSubtitleIndices = previousSubtitles ?? options.lastSubtitleIndices
    result.settings = settings
    result.selection = { ...options.selection, ...profile }
  }
  if (source.manual) {
    result.selection = copyWorkflow(result.selection)
    Object.assign(result.selection.automation, { after: 'none', sourceAction: 'keep' })
    Object.assign(result.selection.destination, { single: 'rename', batch: 'rename', sourceFolder: false })
  }
  return result
}
function saveJob(value?: JobEdit) {
  if (editingJob.value && !processing.value && !recovery.value) {
    editingJob.value.jobEdit = restoreJob(value)
    editingJob.value.failedEdit = undefined
    editingJob.value.error = undefined
    editingJob.value.state = 'ready'
  }
  editingJob.value = undefined
}
function chooseAudioFor(source: VideoFile, choice: 'none' | 'default' | 'first') {
  const edit = editFor(source)
  const preferred = source.audioTracks?.findIndex(track => track.default) ?? -1
  edit.audio.mode = choice === 'default' ? 'index' : choice
  edit.audio.indices = choice === 'default' ? String(Math.max(0, preferred) + 1) : ''
  edit.audio.names = ''
  source.jobEdit = edit
  source.failedEdit = undefined
}
function moveJob(i: number, delta: number) {
  if (processing.value || recovery.value || !videos.value[i + delta]) return
  const list = [...videos.value]
  list.splice(i + delta, 0, ...list.splice(i, 1))
  videos.value = list
}
function encodingRuntime(prefs: WorkflowPreferences): EncodingRuntime {
  return {
    priority: prefs.process.priority, cpuPercent: prefs.process.cpuPercent, decoder: prefs.hardware.decoder,
    smartResources: prefs.process.smartResources, compareQuality: prefs.process.compareQuality,
    keepPartial: prefs.advanced.keepPartial, partialNaming: prefs.advanced.partialNaming,
    preserveDates: prefs.advanced.preserveDates, logLevel: prefs.advanced.logLevel,
    logBeside: prefs.advanced.logBeside, logFolder: prefs.advanced.logFolder, previewCount: prefs.ingest.previewCount,
  }
}

function clearLearnedTimings() {
  learnedTimings.value = {}
  writeStorage(queueLearningStorage, learnedTimings.value)
  notify(t('Se borraron los tiempos aprendidos de la cola.'))
}

function learnFromOutput(progress: BatchProgressEntry, output: Output, options: BatchOptions) {
  if (!preferences.value.process.learnTimings || !output.passSeconds?.length) return
  const effective = output.encodedWidth && output.encodedHeight ? { width: output.encodedWidth, height: output.encodedHeight } : undefined
  const key = learningKey(progress.video, options.settings, progress.peakConcurrency, options.runtime.cpuPercent, effective)
  const stages = { ...output.stageSeconds }
  if (!output.quality?.frames) delete stages.quality
  const next = rememberQueueSample(learnedTimings.value, key, progress.duration, progress.passes, output.passSeconds, stages)
  if (next === learnedTimings.value) return
  learnedTimings.value = next
  writeStorage(queueLearningStorage, next)
}

async function toggleQueuePause() {
  if (!processing.value || changingPause.value || cancelling.value) return
  const target = !manuallyPaused.value
  if (target) manuallyPaused.value = true
  changingPause.value = target ? 'pause' : 'resume'
  try {
    await synchronizeNativePause(target || Boolean(pauseReason.value))
    if (!target) manuallyPaused.value = false
  } catch (error) {
    if (target) manuallyPaused.value = false
    notify(errorText(error), true)
  } finally {
    changingPause.value = undefined
  }
}

function synchronizeNativePause(paused: boolean) {
  const request = (nativePauseRequest ?? Promise.resolve()).catch(() => undefined).then(async () => {
    if (!desktop.value?.pauseQueue || nativePauseApplied.value === paused) return
    await desktop.value.pauseQueue(paused)
    nativePauseApplied.value = paused
  })
  nativePauseRequest = request
  return request
}

function monitorsResources(prefs: WorkflowPreferences) {
  const { pauseOnBattery, pauseDiskGB, pauseProcesses } = prefs.process
  return Boolean(pauseOnBattery || pauseDiskGB || pauseProcesses.length)
}

async function applyAutomaticPause(status: WorkflowStatus | undefined) {
  const previous = pauseReason.value
  if (status) workflowStatus.value = status
  pauseReason.value = status?.pausedReason || ''
  const manual = changingPause.value === 'resume' ? false : manuallyPaused.value
  try {
    await synchronizeNativePause(manual || Boolean(pauseReason.value))
  } catch (error) {
    if (previous !== pauseReason.value) notify(errorText(error), true)
  }
}

function monitorAutomaticPause(prefs: WorkflowPreferences, options: BatchOptions, entries: BatchProgressEntry[]) {
  const api = desktop.value
  if (!api || !monitorsResources(prefs)) return () => {}
  let stopped = false
  let checking = false
  const diskPaused = new Set<string>()
  const canPauseOne = typeof api.pauseJob === 'function'
  async function check() {
    if (!api || checking || stopped || cancelling.value) return
    checking = true
    try {
      // Only battery and watched processes affect every destination.
      const global = prefs.process.pauseOnBattery || prefs.process.pauseProcesses.length
        ? await api.workflowStatus(options.folder, { ...prefs.process, pauseDiskGB: 0 }).catch(() => undefined)
        : undefined
      if (stopped || cancelling.value) return
      if (global) await applyAutomaticPause(global)
      if (!prefs.process.pauseDiskGB) return
      const diskRules = { ...prefs.process, pauseOnBattery: false, pauseProcesses: [] }
      const checks = new Map<string | undefined, Promise<WorkflowStatus | undefined>>()
      for (const id of diskPaused) if (!activeJobs.has(id)) diskPaused.delete(id)
      let fallback: WorkflowStatus | undefined
      for (const [id, videoId] of [...activeJobs]) {
        const video = entries.find(entry => entry.video.id === videoId)?.video
        if (video?.progress?.encodingComplete || ['verifying', 'quality', 'saving', 'done'].includes(video?.progress?.phase ?? '')) {
          if (canPauseOne && video?.progress?.waitingFor === 'disk') {
            try { await api.pauseJob!(id, false) }
            catch (error) { if (!stopped && activeJobs.has(id)) notify(errorText(error), true) }
          }
          continue
        }
        const destination = video && jobOptions(video, options).selection.destination
        const source = destination?.sourceFolder && !video?.dvdTitle ? videoId : undefined
        const target = destination?.folder || options.folder
        const key = source ?? target
        const pending = checks.get(key) ?? api.workflowStatus(target, diskRules, source).catch(() => undefined)
        checks.set(key, pending)
        const status = await pending
        if (stopped || cancelling.value) return
        if (!status || !activeJobs.has(id) || status.freeGB === null && !status.pausedReason) continue
        if (!canPauseOne) {
          if (!fallback?.pausedReason) fallback = status
          continue
        }
        const pause = Boolean(status.pausedReason)
        if (pause === diskPaused.has(id)) continue
        try {
          await api.pauseJob!(id, pause)
          if (pause) diskPaused.add(id)
          else diskPaused.delete(id)
        } catch (error) {
          if (!stopped && activeJobs.has(id)) notify(errorText(error), true)
        }
      }
      if (!canPauseOne && fallback && !global?.pausedReason && !stopped && !cancelling.value) await applyAutomaticPause(fallback)
    } finally {
      checking = false
    }
  }
  const timer = setInterval(() => { void check() }, 3500)
  return () => {
    stopped = true
    clearInterval(timer)
  }
}

async function waitForQueueSlot(prefs: WorkflowPreferences, destination: string, sourceVideoId?: string, progress?: BatchProgressEntry) {
  while (!cancelling.value && !progress?.stopAfterActive) {
    if (!manuallyPaused.value && !pauseReason.value) {
      const api = desktop.value
      if (api && monitorsResources(prefs)) {
        const status = await api.workflowStatus(destination, prefs.process, sourceVideoId).catch(() => undefined)
        if (cancelling.value || progress?.stopAfterActive) return 'cancel'
        if (status) {
          workflowStatus.value = status
          if (prefs.process.pauseDiskGB && status.freeGB !== null && status.freeGB < prefs.process.pauseDiskGB) return 'disk'
          if (status.pausedReason) await applyAutomaticPause(status)
        }
      }
      if (!pauseReason.value && !manuallyPaused.value) return 'ready'
    }
    await new Promise(resolve => setTimeout(resolve, 200))
  }
  return 'cancel'
}

async function encodeVideo(progress: BatchProgressEntry, options: Omit<Compression, 'id' | 'videoId'>, prefs: WorkflowPreferences) {
  const api = desktop.value
  if (!api) return
  const { video } = progress
  const retries = prefs.advanced.retries
  for (let attempt = progress.attempt ?? 1; attempt <= retries + 1 && !cancelling.value; attempt++) {
    const id = crypto.randomUUID()
    progress.attempt = attempt
    activeJobs.set(id, video.id)
    video.lastJobId = id
    video.progress = undefined
    let failure: ReturnType<typeof classifyFailure>
    try {
      return await api.compress({ id, videoId: video.id, ...options })
    } catch (error) {
      failure = classifyFailure(errorText(error))
      if (!failure.retryable || attempt > retries || cancelling.value || progress.stopAfterActive) throw new Error(failure.message)
    } finally {
      activeJobs.delete(id)
    }
    progress.attemptedWork = (progress.attemptedWork ?? 0) + (progress.video.progress?.percent ?? 0) / 100
    recordFailedOutput(video, t('Intento {count}', { count: attempt }) + ' · ' + failure.message, options, progress.sequence)
    const next = waitingProgress(progress.passes, attempt + 1, 'retry')
    const retry = await waitForRetry(retryDelay(attempt), () => cancelling.value || Boolean(progress.stopAfterActive),
      () => manuallyPaused.value || Boolean(pauseReason.value), retryInSeconds => {
        video.progress = { ...next, retryInSeconds, lastError: failure.message }
      })
    if (progress.stopAfterActive && !cancelling.value) throw new Error(failure.message)
    if (!retry) return
    const source = options.selection.destination.sourceFolder && !video.dvdTitle ? video.id : undefined
    const slot = await waitForQueueSlot(prefs, options.selection.destination.folder || options.folder, source, progress)
    if (progress.stopAfterActive && !cancelling.value) throw new Error(failure.message)
    if (slot === 'cancel') return
    if (slot === 'disk') {
      progress.blocked = true
      progress.attempt = attempt + 1
      video.progress = waitingProgress(progress.passes, attempt + 1, 'disk')
      return
    }
  }
}

async function finishOutput(video: VideoFile, output: Output, profile: SelectionProfile, prefs: WorkflowPreferences, job: BatchOptions, sequence: number) {
  output.format = job.settings.container.format
  video.output = output
  recordOutput(video, output, job, sequence)
  if (output.audioIndices) lastAudioIndices.value = output.audioIndices
  if (output.subtitleIndices) lastSubtitleIndices.value = output.subtitleIndices
  if (desktop.value?.flushLocalStorage) await flushLocalStorage().catch(error => notify(errorText(error), true))
  if (output.warnings?.length) notify(output.warnings.join(' '), true)
  // Publication may have already passed its atomic commit point when the
  // user cancels. Retain the verified result but suppress follow-up actions.
  if (cancelling.value) return
  try {
    if (profile.automation.after === 'open') await desktop.value?.openVideo?.(output.path, prefs.general.playerPath)
    if (profile.automation.after === 'folder') await desktop.value?.showItem(output.path)
    if (!cancelling.value && profile.automation.sourceAction === 'trash' && !video.dvdTitle) {
      if (output.verification?.safeToRecycle === true) await desktop.value?.recycleSource?.(video.id)
      else notify(t('Se conservó el original porque la verificación no permite enviarlo a la papelera.'), true)
    }
  } catch (error) {
    notify(errorText(error), true)
  }
}

async function playCompletionSound(path: string) {
  const result = await desktop.value?.playAlert?.(path)
  if (!result?.startsWith('data:audio/')) return
  const data = atob(result.slice(result.indexOf(',') + 1))
  const url = URL.createObjectURL(new Blob([Uint8Array.from(data, char => char.charCodeAt(0))], { type: 'audio/wav' }))
  const sound = new Audio(url)
  const release = () => URL.revokeObjectURL(url)
  sound.addEventListener('ended', release, { once: true })
  sound.addEventListener('error', release, { once: true })
  try { await sound.play() } catch (error) { release(); throw error }
}

function finishActiveJobs() {
  if (!processing.value || cancelling.value || draining.value || planning.value) return
  draining.value = true
  autoStartNext = false
  for (const entry of batchProgressEntries.value) {
    entry.stopAfterActive = true
    if (entry.state === 'waiting') {
      entry.video.heldSequence = entry.sequence
      entry.video.reviewBeforeAutomatic = true
    }
  }
  writeStorage(queuedSourcesStorage, rememberedQueue.value)
  notify(t('Los trabajos activos terminarán y los demás quedarán pendientes.'))
}

function retryFailedJobs() {
  if (!canEditQueue.value || choosingFolder.value || !failedJobs.value.length) return
  // The retry uses the failed encode settings. Destination and resource limits
  // are read again so a full disk or unavailable folder can be corrected.
  for (const video of failedJobs.value) {
    if (video.failedEdit) video.jobEdit = copyWorkflow(video.failedEdit)
  }
  return runCompression(false, undefined, undefined, true)
}

let encoderCheck: Promise<void> | undefined
function checkEncoder() {
  if (encoderCheck || !desktop.value?.encoderCapabilities || processing.value) return
  checkingEncoder.value = true
  encoderCheck = desktop.value.encoderCapabilities().then(capabilities => {
    encoder.value = capabilities
  }).catch(() => {
    encoder.value = { available: false, tunes: ['auto'], twoPass: false, reason: 'ipc' }
  }).finally(() => {
    checkingEncoder.value = false
    encoderCheck = undefined
  })
}

async function runCompression(automatic = false, restored?: PendingRecovery, restoredSourceIds?: ReadonlySet<string>, failedOnly = false) {
  if (processing.value) {
    if (!automatic) await cancelCompression()
    return
  }
  if (encoderCheck) {
    await encoderCheck
    if (processing.value || (restored && restored !== recovery.value)) return
  }
  if ((!restored && (!pending.value.length || recovery.value)) || choosing.value || choosingFolder.value) return
  if (!restored && !automatic && !failedOnly && trackReviewBlocked.value) return
  if (encoderUnavailable.value) {
    notify(encoderIssue.value, true)
    return
  }
  if (!desktop.value) {
    notify(t('Abre NeonCompress en el escritorio para comprimir tus videos.'))
    return
  }
  if (!restored && !folder.value && !selection.value.destination.sourceFolder) {
    await chooseFolder()
    if (!folder.value) return
  }
  if (!restored && !automatic && !failedOnly && trackReviewBlocked.value) return
  const sources = new Map(videos.value.map(video => [video.id, video]))
  const batch = restored
    ? restored.items.flatMap(({ videoId, sequence, sourceVersion }) => {
      const video = sources.get(videoId)
      return video ? [{ video, sequence, expectedSourceVersion: sourceVersion }] : []
    })
    : (failedOnly ? failedJobs.value : pending.value).filter(video => (!restoredSourceIds || restoredSourceIds.has(video.id)) &&
      (!automatic || !video.manual && !video.reviewBeforeAutomatic && video.autoEligible && Boolean(video.sourceVersion) && (!video.state || video.state === 'ready')))
      .map((video, index) => ({ video, sequence: video.heldSequence ?? index + 1, expectedSourceVersion: automatic || failedOnly ? video.sourceVersion : undefined }))
  if (!batch.length) return
  if (!restored) {
    const invalid = batch.find(({ video }) => !validVideoRange(video.jobEdit?.video ?? selection.value.video))
    if (invalid) {
      notify(t('Revisa el inicio y el final del rango de {name}.', { name: displayVideoName(invalid.video) }), true)
      return
    }
  }
  if (!restored) {
    // Keep {index} stable after a drain, including when a new source is added.
    const kept = new Set<number>()
    let highest = 0
    for (const { video } of batch) highest = Math.max(highest, video.heldSequence ?? 0)
    for (const item of batch) {
      if (!item.video.heldSequence || kept.has(item.sequence)) item.sequence = ++highest
      kept.add(item.sequence)
    }
  }
  const prefs = copyWorkflow(preferences.value)
  const profile = copyWorkflow(restored?.options.selection ?? selection.value)
  if (restored || failedOnly) {
    profile.destination.single = profile.destination.batch = 'rename'
    profile.automation.after = 'none'
    profile.automation.sourceAction = 'keep'
  }
  const options: BatchOptions = restored ? { ...copyWorkflow(restored.options), selection: profile, allowTrackOmissions: false } : {
    folder: folder.value,
    settings: batchSettings(profile),
    selection: profile,
    runtime: encodingRuntime(prefs),
    batchSize: batch.length,
    profileName: selectionName.value,
    lastAudioIndices: [...lastAudioIndices.value],
    lastSubtitleIndices: [...lastSubtitleIndices.value],
    allowTrackOmissions: !automatic && trackOmissions.value && allowOmittedTracks.value,
    approvedPlans: Object.fromEntries(trackReviews.value.flatMap(review =>
      'plan' in review && review.plan.omitsTracks && review.plan.planId ? [[review.video.id, review.plan.planId]] : [])),
  }
  options.automatic = automatic
  batchSize.value = batch.length
  batchFinished.value = 0
  const lanes = new Set(batch.map(({ video }) => video.physicalDrive?.toUpperCase() ?? video.id))
  batchConcurrency.value = Math.min(prefs.process.concurrency, lanes.size)
  batchProgressEntries.value = batch.map<BatchProgressEntry>(({ video, sequence, expectedSourceVersion }) => {
    const job = jobOptions(video, options)
    return {
      video, sequence, duration: selectedDuration(video, job.selection.video), passes: job.settings.video.twoPass ? 2 : 1,
      state: 'waiting', peakConcurrency: 1, verify: true, quality: job.runtime.compareQuality === true,
      expectedSourceVersion, beforeWait: video.state,
      key: learningKey(video, job.settings, batchConcurrency.value, job.runtime.cpuPercent),
    }
  })
  const progressEntries = batchProgressEntries.value
  retryingFailed = failedOnly
  processing.value = true
  destinationChanges.value = []
  planning.value = true
  try {
    if (desktop.value.planDestinations) {
      const request = batch.map(({ video, sequence }) => {
        const job = jobOptions(video, options)
        return { videoId: video.id, sequence, batchSize: job.batchSize, folder: job.folder, profileName: job.profileName,
          settings: { container: { format: job.settings.container.format } }, selection: { destination: copyWorkflow(job.selection.destination) } }
      })
      const plan = await desktop.value.planDestinations(request)
      if (!plan.id || plan.rows.length !== batch.length || plan.rows.some((row, i) => row.videoId !== batch[i]?.video.id || row.sequence !== batch[i]?.sequence)) {
        throw new Error(t('No se pudieron comprobar todos los destinos de la cola.'))
      }
      for (const progress of progressEntries) progress.destinationPlanId = plan.id
      destinationChanges.value = plan.rows.filter(row => row.action !== 'create')
    }
    if (cancelling.value) throw new Error(t('Compresión cancelada.'))
  } catch (error) {
    autoStartNext = false
    retryingFailed = false
    processing.value = false
    batchProgressEntries.value = []
    notify(errorText(error), !cancelling.value)
    cancelling.value = false
    return
  } finally { planning.value = false }
  if (!automatic) for (const { video } of batch) video.reviewBeforeAutomatic = false
  const stopAutomaticPause = monitorAutomaticPause(prefs, options, progressEntries)
  if (restored) recovery.value = undefined
  let successful = 0
  let failures = 0
  const pendingEntries = [...progressEntries]
  const claimedDrives = new Set<string>()
  const processBatch = async () => {
    while (pendingEntries.length && !cancelling.value) {
      // Take ownership before the first await. Requeue a full destination at
      // the back so other volumes can run even with a single queue slot.
      const index = pendingEntries.findIndex(entry => !entry.stopAfterActive && (!entry.video.physicalDrive || !claimedDrives.has(entry.video.physicalDrive.toUpperCase())))
      // Another lane owns every remaining drive and will pick up its next
      // title. Keep this lane free for an independent job when available.
      if (index < 0) return
      const [progress] = pendingEntries.splice(index, 1)
      if (!progress) return
      const { video } = progress
      const drive = video.physicalDrive?.toUpperCase()
      if (drive) claimedDrives.add(drive)
      const job = jobOptions(progress.video, options)
      const sourceVideoId = job.selection.destination.sourceFolder && !video.dvdTitle ? video.id : undefined
      const slot = await waitForQueueSlot(prefs, job.selection.destination.folder || job.folder, sourceVideoId, progress)
      if (slot === 'cancel' || cancelling.value || progress.stopAfterActive) return
      progress.blocked = slot === 'disk'
      if (progress.blocked) {
        if (drive) claimedDrives.delete(drive)
        video.state = 'compressing'
        video.progress = waitingProgress(progress.passes, progress.attempt ?? 1, 'disk')
        pendingEntries.push(progress)
        if (pendingEntries.every(entry => entry.blocked || (entry.video.physicalDrive && claimedDrives.has(entry.video.physicalDrive.toUpperCase())))) {
          await waitForRetry(2, () => cancelling.value || Boolean(progress.stopAfterActive), () => false, () => {})
        }
        continue
      }
      video.state = 'compressing'
      progress.state = 'encoding'
      video.error = undefined
      video.lastJobId = undefined
      try {
        const output = await encodeVideo(progress, { ...job, sequence: progress.sequence, expectedSourceVersion: progress.expectedSourceVersion, destinationPlanId: progress.destinationPlanId }, prefs)
        if (progress.blocked) {
          progress.state = 'waiting'
          pendingEntries.push(progress)
          continue
        }
        if (output?.skipped) {
          video.state = 'skipped'
          progress.state = 'unsuccessful'
        } else if (output) {
          video.state = 'done'
          progress.state = 'published'
          successful++
          await finishOutput(video, output, job.selection, prefs, job, progress.sequence)
          learnFromOutput(progress, output, job)
        } else {
          video.state = 'cancelled'
          progress.state = 'unsuccessful'
        }
      } catch (error) {
        video.state = cancelling.value ? 'cancelled' : 'error'
        progress.state = 'unsuccessful'
        if (!cancelling.value) {
          video.error = errorText(error)
          video.reviewBeforeAutomatic = true
          video.failedEdit = editFromOptions(job)
          video.heldSequence = progress.sequence
          recordFailedOutput(video, video.error, job, progress.sequence)
          failures++
          notify(video.error, true)
          if (desktop.value?.flushLocalStorage) await flushLocalStorage().catch(error => notify(errorText(error), true))
          await desktop.value?.retireRecovery?.([{ videoId: video.id, sequence: progress.sequence }]).catch(error => notify(errorText(error), true))
        }
      } finally {
        if (drive) claimedDrives.delete(drive)
        if (!progress.blocked) batchFinished.value++
      }
    }
  }

  try {
    if (prefs.advanced.rememberSources || prefs.advanced.resumeQueue) {
      try {
        await flushLocalStorage()
        await desktop.value.saveRecovery?.(batch.map(({ video, sequence }) => ({ videoId: video.id, sequence, jobEdit: video.jobEdit && copyWorkflow(video.jobEdit) })), options)
      } catch {
        notify(t('No se pudo guardar la recuperación de esta cola.'), true)
      }
    }
    await Promise.all(Array.from({ length: batchConcurrency.value }, processBatch))
    if (cancelling.value) notify(t('Compresión cancelada.'))
    else if (draining.value) notify(t('Cola detenida. Los pendientes se conservan.'))
    else {
      if (successful && !failures) notify(t('Videos guardados en la carpeta de destino.'))
      if (!restored && (!failedOnly || !pending.value.some(video => !progressEntries.some(item => item.video === video))) &&
          (successful || failures) && (!failures || prefs.advanced.runAfterFailure)) {
        if (prefs.general.soundOnComplete) await playCompletionSound(prefs.general.soundPath)
        await desktop.value?.completeQueue?.(prefs.general.afterAction, options.folder)
      }
    }
  } catch (error) {
    notify(errorText(error), true)
  } finally {
    if (cancelling.value) {
      autoStartNext = false
      const unfinished = progressEntries.filter(entry => entry.state !== 'published' && entry.video.state !== 'skipped')
      if (unfinished.length) await desktop.value?.retireRecovery?.(unfinished.map(({ video, sequence }) => ({ videoId: video.id, sequence }))).catch(error => notify(errorText(error), true))
    }
    stopAutomaticPause()
    for (const entry of progressEntries) {
      if (entry.blocked && entry.video.state === 'compressing') {
        entry.video.state = draining.value && !cancelling.value ? entry.beforeWait ?? 'ready' : 'cancelled'
        entry.video.progress = undefined
      }
      if (entry.video.state === 'done' || entry.video.state === 'skipped') {
        entry.video.failedEdit = undefined
        entry.video.heldSequence = undefined
      }
    }
    await nativePauseRequest?.catch(() => undefined)
    if (nativePauseApplied.value || manuallyPaused.value || pauseReason.value) await synchronizeNativePause(false).catch(() => undefined)
    nativePauseRequest = undefined
    if (draining.value) {
      autoStartNext = false
      for (const video of pending.value) video.reviewBeforeAutomatic = true
    }
    if (prefs.advanced.rememberSources || prefs.advanced.resumeQueue || restored) {
      try {
        await flushLocalStorage()
        await desktop.value?.clearRecovery?.()
      } catch (error) { notify(errorText(error), true) }
    }
    retryingFailed = false
    processing.value = false
    draining.value = false
    applySourceUpdates()
    batchProgressEntries.value = []
    cancelling.value = false
    manuallyPaused.value = false
    pauseReason.value = ''
    if (autoStartNext) {
      autoStartNext = false
      void runCompression(true)
    }
  }
}

async function cancelCompression() {
  if (cancelling.value) return
  cancelling.value = true
  if (planning.value) return
  const unfinished = batchProgressEntries.value.filter(entry => entry.state !== 'published' && entry.video.state !== 'skipped')
  for (const { video } of unfinished) video.reviewBeforeAutomatic = true
  writeStorage(queuedSourcesStorage, rememberedQueue.value)
  if (unfinished.length) await desktop.value?.retireRecovery?.(unfinished.map(({ video, sequence }) => ({ videoId: video.id, sequence }))).catch(error => notify(errorText(error), true))
  if (desktop.value && activeJobs.size) {
    try {
      await Promise.all([...activeJobs.keys()].map(id => desktop.value!.cancel(id)))
    } catch (error) {
      cancelling.value = false
      notify(errorText(error), true)
    }
  }
}

function details(video: VideoFile) {
  selectedVideo.value = video
  openDialog('video')
}

async function playVideo(video: VideoFile) {
  const path = video.output?.path ?? video.path
  if (!path) return
  try { await desktop.value?.openVideo?.(path, preferences.value.general.playerPath) }
  catch (error) { notify(errorText(error), true) }
}

function openDialog(kind: typeof dialogKind.value) {
  if (kind === 'presets' && processing.value) return
  if (kind === 'presets') {
    renamingPreset.value = undefined
    deletingPreset.value = undefined
    presetName.value = ''
    presetError.value = ''
  }
  dialogKind.value = kind
  if (!dialog.value?.open) dialog.value?.showModal()
}

function onShortcut(event: KeyboardEvent) {
  if (event.defaultPrevented || document.querySelector('dialog:modal')) return
  if ((event.ctrlKey || event.metaKey) && event.shiftKey && !event.altKey && !event.repeat) {
    if (event.key.toLowerCase() === 'h') {
      event.preventDefault()
      openDialog('history')
      return
    }
    if (event.key.toLowerCase() === 'p' && !processing.value) {
      const source = videos.value.find(video => video.path && video.queued !== false)
      if (source && desktop.value?.encodedPreview) {
        event.preventDefault()
        openEncodedSample(source)
      }
      return
    }
  }
  if ((event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey && !event.repeat && event.key.toLowerCase() === 'o') {
    event.preventDefault()
    if (processing.value || choosing.value) return
    void viewStep('source')
    void chooseVideos()
  }
}

function stored<T>(key: string, fallback: T): T {
  try { return JSON.parse(localStorage.getItem(key) ?? 'null') ?? fallback } catch { return fallback }
}

const backupInput = ref<HTMLInputElement>()
const backupKey = 'neoncompress-before-1.2'
const restoreKey = 'neoncompress-before-import'
const canUndoImport = ref(false)
const installerCheck = ref('')
const backupIssue = ref('')
const canEditQueue = computed(() => !processing.value && !choosing.value && !recovery.value)

async function checkInstaller() {
  installerCheck.value = t('Comprobando…')
  try {
    const result = await desktop.value?.inspectInstaller?.()
    installerCheck.value = result ? [result.version, result.matches === null ? t('Sin archivo de suma de comprobación') :
      result.matches ? t('La suma coincide') : t('La suma no coincide. No instales este archivo.'), 'SHA-256', result.hash].join(' · ') : ''
  } catch (error) { installerCheck.value = errorText(error) }
}
function appendSavedQueue(restored: Selection, items: RememberedJob[]) {
  const found = new Map(restored.videos.map(video => [sourceKey(video), video]))
  const previous = new Set(videos.value.map(sourceKey))
  const ordered = items.flatMap(item => {
    const video = found.get(sourceKey(item))
    if (!video || previous.has(sourceKey(item))) return []
    const sameVersion = Boolean(video.sourceVersion && item.sourceVersion === video.sourceVersion)
    const failed = sameVersion && item.failed === true
    const jobEdit = restoreJob(item.jobEdit)
    return [{ ...video, jobEdit, queued: item.queued !== false, manual: item.manual === true,
      heldSequence: sameVersion && Number.isSafeInteger(item.heldSequence) && item.heldSequence! > 0 && item.heldSequence! <= Number.MAX_SAFE_INTEGER - 1000 ? item.heldSequence : undefined,
      ...(failed ? { state: 'error' as const, failedEdit: jobEdit, error: t('Falló en el lote anterior.') } : {}),
      sourceChanged: item.sourceChanged === true, reviewBeforeAutomatic: failed || item.reviewBeforeAutomatic === true }]
  })
  if (ordered.length) videos.value = [...videos.value, ...ordered]
  if (restored.errors.length) notify(restored.errors.slice(0, 3).join(' · '), true)
  else if (items.length !== ordered.length) notify(t('Se omitieron {count} vídeos repetidos o no disponibles.', { count: items.length - ordered.length }), true)
  return ordered.length
}
async function loadPortableQueue() {
  if (!canEditQueue.value) return
  choosing.value = true
  try {
    const data = await desktop.value?.importQueue?.()
    if (!data) return
    if (appendSavedQueue(data, data.items)) await viewStep('selection')
  } catch (error) { notify(errorText(error), true) }
  finally { choosing.value = false }
}
function exportQueue() {
  const items = videos.value.filter(video => video.path && video.state !== 'done' && video.state !== 'skipped')
    .map(video => ({ path: video.path, dvdTitle: video.dvdTitle, queued: video.queued !== false, jobEdit: editFor(video) }))
  const text = JSON.stringify({ kind: 'NeonCompress.Queue', version: 1, items })
  if (items.length > 1000 || new Blob([text]).size > 8 * 1024 * 1024) return notify(t('Divide la cola en partes de hasta 1000 vídeos y 8 MB.'), true)
  if (items.length) downloadText('NeonCompress-cola.json', text)
}
function backupData() {
  return copyWorkflow({ kind: 'NeonCompress.Settings', version: 1, preferences: preferences.value, settings: settings.value,
    selection: selection.value, presets: savedPresets.value, profiles: selectionProfiles.value })
}
function makeProfilePortable(profile: SelectionProfile) {
  Object.assign(profile.destination, { folder: '', sourceFolder: false, single: 'rename', batch: 'rename' })
  Object.assign(profile.automation, { after: 'none', autoStart: false, sourceAction: 'keep' })
  return profile
}
function portableSettings() {
  const data = backupData()
  Object.assign(data.preferences.general, { playerPath: '', soundPath: '', afterAction: 'none' })
  Object.assign(data.preferences.ingest, { watchMode: 'off', watchFolder: '', watchCatchUp: false })
  Object.assign(data.preferences.advanced, { logFolder: '', previewFolder: '', localControl: false, resumeQueue: false })
  for (const profile of [data.selection, ...data.profiles.map(entry => entry.settings)]) {
    makeProfilePortable(profile)
  }
  return data
}
async function importSettings(event?: Event) {
  if (!canEditQueue.value) return
  backupIssue.value = ''
  const input = event?.target as HTMLInputElement | undefined
  const file = input?.files?.[0]
  if (input) input.value = ''
  if (event && !file) return
  try {
    let raw
    try { raw = file ? file.size <= 8 * 1024 * 1024 && JSON.parse(await file.text()) : stored(restoreKey, null) }
    catch { throw new Error(t('Copia de ajustes incompatible.')) }
    if (raw?.kind !== 'NeonCompress.Settings' || raw.version !== 1 || !raw.preferences || !raw.settings || !raw.selection ||
        ![raw.presets, raw.profiles].every(list => Array.isArray(list) && list.length <= 1000 &&
          list.every(row => typeof row?.id === 'string' && typeof row.name === 'string' && row.settings))) throw new Error(t('Copia de ajustes incompatible.'))
    const prefs = restoreWorkflowPreferences(raw.preferences)
    if (file) {
      const current = preferences.value
      Object.assign(prefs.general, { playerPath: current.general.playerPath, soundPath: current.general.soundPath, afterAction: 'none' })
      Object.assign(prefs.advanced, { logFolder: '', previewFolder: '', localControl: false, resumeQueue: false,
        rememberSources: current.advanced.rememberSources })
      Object.assign(prefs.ingest, { watchMode: 'off', watchFolder: '', watchCatchUp: false })
    }
    const restoreProfile = (data: unknown) => {
      const profile = restoreSelectionProfile(data)
      return file ? makeProfilePortable(profile) : profile
    }
    if (!window.confirm(t('¿Restaurar las preferencias, los perfiles y los preajustes? Se guardará una copia de los ajustes actuales.'))) return
    localStorage.setItem(restoreKey, JSON.stringify({ ...backupData(), active: { profileId: selectedProfile.value, presetId: loadedPresetId.value } }))
    canUndoImport.value = true
    await desktop.value?.setRuntimePrefs?.(prefs)
    preferences.value = prefs
    selection.value = restoreProfile(raw.selection)
    settings.value = restoreAv1Settings(raw.settings)
    selectionProfiles.value = raw.profiles.map((row: NamedSelectionProfile) => ({ id: row.id, name: row.name.slice(0, 100), settings: restoreProfile(row.settings) }))
    savedPresets.value = raw.presets.map((row: SavedPreset) => ({ id: row.id, name: row.name.slice(0, 100), settings: restoreAv1Settings(row.settings) }))
    const active = file ? undefined : raw.active
    selectedProfile.value = selectionProfiles.value.find(profile => profile.id === active?.profileId)?.id ?? ''
    loadedPresetId.value = savedPresets.value.find(preset => preset.id === active?.presetId)?.id
    await refreshDestination()
    await desktop.value?.watchFolder?.(ingestOptions.value)
    await flushLocalStorage()
    workflowDialog.value?.close()
    notify(t('Ajustes restaurados. Revisa las carpetas antes de comprimir.'))
  } catch (error) { backupIssue.value = errorText(error) }
}
function restoreWorkflow() {
  try {
    canUndoImport.value = Boolean(localStorage.getItem(restoreKey))
    const keys = [preferencesStorage, selectionStorage, settingsStorage, presetsStorage, selectionProfilesStorage, selectedPresetStorage]
    if (!localStorage.getItem(backupKey) && keys.some(key => localStorage.getItem(key))) {
      localStorage.setItem(backupKey, JSON.stringify(keys.map(key => [key, localStorage.getItem(key)])))
    }
  } catch { notify(t('No se pudo guardar la copia local de preferencias.'), true) }
  const saved = restoreWorkflowPreferences(stored(preferencesStorage, null))
  if (!saved.advanced.rememberAfterAction) saved.general.afterAction = 'none'
  preferences.value = saved
  const active = stored<{ profile?: SelectionProfile; id?: string }>(selectionStorage, {})
  selection.value = restoreSelectionProfile(active.profile)
  const profiles = stored<NamedSelectionProfile[]>(selectionProfilesStorage, [])
  if (Array.isArray(profiles)) {
    selectionProfiles.value = profiles.filter(profile => typeof profile?.id === 'string' && typeof profile.name === 'string')
      .map(profile => ({ ...profile, settings: restoreSelectionProfile(profile.settings) }))
  }
  selectedProfile.value = selectionProfiles.value.some(profile => profile.id === active.id) ? active.id ?? '' : ''
  const remembered = stored<{ audio?: number[]; subtitles?: number[] }>(rememberedTracksStorage, {})
  lastAudioIndices.value = Array.isArray(remembered.audio) ? remembered.audio : []
  lastSubtitleIndices.value = Array.isArray(remembered.subtitles) ? remembered.subtitles : []
}

const rememberedQueue = computed(() => {
  if (!preferences.value.advanced.rememberSources && !preferences.value.advanced.resumeQueue) return []
  return videos.value.flatMap(video => video.path && video.state !== 'done' && video.state !== 'skipped'
    ? [{ path: video.path, dvdTitle: video.dvdTitle, queued: video.queued !== false,
      jobEdit: video.state === 'error' ? video.failedEdit ?? video.jobEdit : video.jobEdit, manual: video.manual,
      heldSequence: video.heldSequence, failed: video.state === 'error' || undefined,
      sourceVersion: video.sourceVersion, sourceChanged: video.sourceChanged, reviewBeforeAutomatic: video.reviewBeforeAutomatic }]
    : []).slice(0, 1000)
})

function savedQueue() {
  const saved = stored<RememberedJob[]>(queuedSourcesStorage, [])
  return Array.isArray(saved) ? saved.filter(item => typeof item?.path === 'string') : []
}

async function restoreQueue(excluded: ReadonlySet<string>, manualOnly: boolean, terminal: ReadonlySet<string>) {
  if (!desktop.value?.restoreSources || !preferences.value.advanced.rememberSources && !preferences.value.advanced.resumeQueue) return
  const sources = savedQueue().filter(item => !excluded.has(sourceKey(item)))
  if (!sources.length) return
  const restored = await desktop.value.restoreSources([...new Set(sources.map(item => item.path))], ingestOptions.value)
  const current = new Map(restored.videos.map(video => [sourceKey(video), video]))
  const permitted = new Map<string, string>()
  const entries = sources.map(item => {
    const key = sourceKey(item)
    const video = current.get(key)
    const approved = !manualOnly && !item.manual && video?.autoEligible === true && item.sourceVersion === video.sourceVersion && Boolean(item.sourceVersion)
    const reviewBeforeAutomatic = item.failed || item.reviewBeforeAutomatic || terminal.has(key)
    if (approved && item.sourceVersion && item.queued !== false && !reviewBeforeAutomatic) permitted.set(key, item.sourceVersion)
    return { ...item, manual: !approved, reviewBeforeAutomatic }
  })
  if (!manualOnly && preferences.value.advanced.resumeQueue && entries.some((item, index) => item.manual && !sources[index]?.manual && current.has(sourceKey(item)))) {
    recoveryIssue.value = t('Algunos archivos guardados requieren revisión antes de reanudar la cola.')
  }
  appendSavedQueue(restored, entries)
  return new Set(videos.value.filter(video => !video.manual && video.sourceVersion && permitted.get(sourceKey(video)) === video.sourceVersion).map(video => video.id))
}

async function restoreRecovery(saved: RecoverySnapshot & { options: BatchOptions }, affected: Set<string>) {
  const api = desktop.value
  if (!api || !saved.items.length && !saved.changed) return
  const paths = [...new Set(saved.items.map(item => item.path))]
  const restored = paths.length ? await api.restoreSources(paths, ingestOptions.value) : { videos: [], errors: [] }
  const bySource = new Map(restored.videos.map(video => [sourceKey(video), video]))
  const blocked = new Set(savedQueue().filter(item => item.reviewBeforeAutomatic).map(sourceKey))
  const recovered = saved.items.flatMap(item => {
    const video = bySource.get(sourceKey(item))
    if (!video || !item.sourceVersion || item.sourceVersion !== video.sourceVersion) return []
    video.jobEdit = restoreJob(item.jobEdit)
    return [{ video, sequence: item.sequence, sourceVersion: item.sourceVersion }]
  })
  appendSelection({ videos: recovered.map(item => item.video), errors: [] }, { automate: false, queued: true })
  recovery.value = {
    items: recovered.map(item => ({ videoId: item.video.id, sequence: item.sequence, sourceVersion: item.sourceVersion })),
    options: saved.options,
    changed: saved.changed + saved.items.length - recovered.length,
    affected,
    requiresReview: recovered.some(item => item.video.autoEligible !== true || blocked.has(sourceKey(item.video))),
  }
}

async function resumeRecovery(automatic = false) {
  if (!recovery.value?.items.length || recoveryBusy.value || processing.value) return
  recoveryBusy.value = true
  try {
    await viewStep('export')
    await runCompression(automatic, recovery.value)
  } finally {
    recoveryBusy.value = false
  }
}

async function discardRecovery() {
  const discarded = recovery.value
  if (!discarded || recoveryBusy.value || processing.value) return
  recoveryBusy.value = true
  try {
    // Keep the journal as a guard if writing the remembered queue fails.
    localStorage.setItem(queuedSourcesStorage, JSON.stringify(savedQueue().filter(item => !discarded.affected.has(sourceKey(item)))))
    await flushLocalStorage()
    await desktop.value?.clearRecovery?.()
    videos.value = videos.value.filter(video => !discarded.affected.has(sourceKey(video)))
    recovery.value = undefined
  } catch (error) {
    notify(errorText(error), true)
  } finally {
    recoveryBusy.value = false
  }
}

async function restoreStartupQueue() {
  const api = desktop.value
  if (!api || !preferences.value.advanced.rememberSources && !preferences.value.advanced.resumeQueue) return
  let saved: StoredRecovery | null | undefined
  let manualOnly = false
  const affected = new Set<string>()
  const terminal = new Set<string>()
  const reportFailure = () => {
    manualOnly = true
    recoveryIssue.value = t('No se pudo leer la recuperación. Revisa la cola antes de comprimir.')
  }
  try {
    saved = await api.loadRecovery?.()
    if (saved?.invalid) reportFailure()
  } catch {
    reportFailure()
  }
  if (saved && !saved.invalid) {
    for (const source of [...saved.items, ...saved.affected, ...saved.committed]) affected.add(sourceKey(source))
    for (const source of saved.terminal ?? []) terminal.add(sourceKey(source))
    try { await restoreRecovery(saved, affected) }
    catch {
      reportFailure()
      recovery.value = { items: [], options: saved.options, changed: saved.changed + saved.items.length, affected }
    }
  }
  const excluded = new Set([...affected].filter(key => !terminal.has(key)))
  const restored = await restoreQueue(excluded, manualOnly, terminal)
  // Persist filtered or manual queue entries before acknowledging a completed or damaged journal.
  localStorage.setItem(queuedSourcesStorage, JSON.stringify(rememberedQueue.value))
  if (saved?.invalid || saved && !recovery.value) {
    await flushLocalStorage()
    await api.clearRecovery?.()
  }
  return manualOnly || recovery.value ? undefined : restored
}

onMounted(async () => {
  desktop.value = (window as Window & { framepress?: DesktopApi }).framepress
  window.addEventListener('keydown', onShortcut)
  themeMedia = window.matchMedia('(prefers-color-scheme: dark)')
  themeMedia.addEventListener('change', updateSystemTheme)
  updateSystemTheme()
  restoreWorkflow()
  learnedTimings.value = restoreQueueLearning(stored(queueLearningStorage, null))
  try {
    const savedHistory = JSON.parse(localStorage.getItem('framepress-history') ?? '[]')
    if (Array.isArray(savedHistory)) history.value = savedHistory.filter(item =>
      typeof item?.name === 'string' && Number.isFinite(item.date) && (item.outcome === 'failure' || typeof item.path === 'string'),
    ).slice(0, 100)
  } catch {
    history.value = []
  }
  try {
    const savedSettings = localStorage.getItem(settingsStorage)
    if (savedSettings) settings.value = restoreAv1Settings(JSON.parse(savedSettings))
    const loadedPresets = JSON.parse(localStorage.getItem(presetsStorage) ?? '[]')
    if (Array.isArray(loadedPresets)) {
      savedPresets.value = loadedPresets
        .filter(item => typeof item?.id === 'string' && typeof item?.name === 'string' && item.settings)
        .map(item => ({ id: item.id, name: item.name, settings: restoreAv1Settings(item.settings) }))
    }
    const savedSelection = JSON.parse(localStorage.getItem(selectedPresetStorage) ?? 'null')
    if (typeof savedSelection === 'string' && savedPresets.value.some(preset => preset.id === savedSelection)) {
      loadedPresetId.value = savedSelection
    }
  } catch {
    savedPresets.value = []
  }
  if (!desktop.value) {
    filtersReady.value = true
    return
  }
  unsubscribeProgress = desktop.value.onProgress(({ id, ...report }) => {
    const videoId = activeJobs.get(id)
    if (!videoId || !Number.isFinite(report.percent)) return
    const job = batchProgressEntries.value.find(item => item.video.id === videoId)
    if (!job || job.state !== 'encoding') return
    job.reportedAt = performance.now()
    const totalEtaSeconds = jobEtaSeconds({ ...job, saving: true, report }, preferences.value.process.learnTimings ? learnedTimings.value : {}, job.reportedAt)
    job.video.progress = { ...report, attempt: job.attempt, totalEtaSeconds }
    if (report.phase === 'encoding') {
      const active = batchProgressEntries.value.filter(entry => entry.state === 'encoding' && entry.video.progress?.phase === 'encoding')
      for (const entry of active) entry.peakConcurrency = Math.max(entry.peakConcurrency, active.length)
    }
  })
  unsubscribeDiscovered = desktop.value.onDiscovered?.(appendSelection)
  stopCommands = desktop.value.onCommand?.(localCommand)
  stopScanEvents = desktop.value.onScan?.(progress => { if (choosing.value) scan.value = progress })
  let windowStateReceived = false
  unsubscribeWindowExpanded = desktop.value.onWindowExpanded?.(expanded => {
    windowStateReceived = true
    windowExpanded.value = expanded
  })
  void desktop.value.windowExpanded?.().then(expanded => {
    if (!windowStateReceived) windowExpanded.value = expanded
  }).catch(() => {})
  checkEncoder()
  void desktop.value.workflowInfo?.().then(info => { workflowInfo.value = info }).catch(() => {})
  let nativePreferencesReady = false
  let startupReady = false
  let restoredSourceIds: Set<string> | undefined
  try {
    baseFolder.value = await desktop.value.defaultFolder()
    await desktop.value.setRuntimePrefs?.(copyWorkflow(preferences.value))
    await refreshDestination()
    nativePreferencesReady = true
    void desktop.value.workflowStatus?.(folder.value, createWorkflowPreferences().process).then(status => {
      workflowStatus.value = status
    }).catch(() => {})
  } catch (error) {
    notify(errorText(error), true)
  }
  try {
    restoredSourceIds = await restoreStartupQueue()
    startupReady = true
  } catch (error) {
    notify(errorText(error), true)
  }
  try {
    await desktop.value.watchFolder?.(ingestOptions.value)
  } catch (error) {
    notify(errorText(error), true)
  } finally {
    filtersReady.value = true
  }
  if (startupReady) writeStorage(queuedSourcesStorage, rememberedQueue.value)
  if (nativePreferencesReady && startupReady && preferences.value.advanced.resumeQueue) {
    if (recovery.value?.items.length && !recovery.value.changed && !recovery.value.requiresReview) void resumeRecovery(true)
    else if (!recovery.value && restoredSourceIds?.size) void runCompression(true, undefined, restoredSourceIds)
  }
})

// Pull only a couple of thumbnails at a time, after metadata and review become available.
const requestedImages = new WeakSet<VideoFile>()
let thumbnailWorkers = 0
function fillThumbnails() {
  const api = desktop.value
  if (!api?.thumbnail || choosing.value || processing.value) return
  for (const video of videos.value) {
    if (thumbnailWorkers >= 2) break
    if (!video.path || video.thumbnail || requestedImages.has(video)) continue
    requestedImages.add(video)
    thumbnailWorkers++
    void api.thumbnail(video.id).then(value => {
      if (value) video.thumbnail = value
      else if (processing.value) requestedImages.delete(video)
    }).catch(() => {}).finally(() => { thumbnailWorkers--; fillThumbnails() })
  }
}
watch([videos, choosing, processing], fillThumbnails, { flush: 'post' })
watch(settings, value => writeStorage(settingsStorage, value), { deep: true })
watch(savedPresets, value => writeStorage(presetsStorage, value), { deep: true })
watch(loadedPresetId, value => writeStorage(selectedPresetStorage, value ?? null))
watch(draft, clearPreview, { deep: true, flush: 'sync' })
watch(filenamePreviewInput, updateFilenamePreview)
watch(preferences, value => { if (filtersReady.value) writeStorage(preferencesStorage, value) }, { deep: true })
watch([selection, selectedProfile], () => { if (filtersReady.value) writeStorage(selectionStorage, { profile: selection.value, id: selectedProfile.value }) }, { deep: true })
watch(selectionProfiles, value => { if (filtersReady.value) writeStorage(selectionProfilesStorage, value) }, { deep: true })
watch(rememberedQueue, value => { if (filtersReady.value) writeStorage(queuedSourcesStorage, value) })
watch([lastAudioIndices, lastSubtitleIndices], ([audio, subtitles]) => writeStorage(rememberedTracksStorage, { audio, subtitles }))
watch(() => [preferences.value.general.language, workflowInfo.value?.systemLanguages] as const, ([language, systemLanguages]) => {
  setLanguage(language, systemLanguages)
}, { immediate: true, flush: 'sync' })
watch([desktop, batchProgress], ([api, fraction]) => api?.queueProgress?.(fraction), { immediate: true })
watch(processing, running => {
  if (estimateTicker) clearInterval(estimateTicker)
  estimateTicker = undefined
  if (running) {
    estimateClock.value = performance.now()
    estimateTicker = setInterval(() => { estimateClock.value = performance.now() }, 1000)
  }
})
useHead(() => {
  const fraction = batchProgress.value
  const progress = fraction === null ? '—' : progressLabel(fraction * 100, locale.value)
  return {
    title: fraction !== -1 && preferences.value.advanced.showProgressTitle ? `${progress} · NeonCompress` : 'NeonCompress',
    htmlAttrs: { lang: locale.value, 'data-framepress-theme': currentTheme.value },
    meta: [
      { name: 'description', content: t('Compresor de video local para escritorio.') },
      { name: 'theme-color', content: currentTheme.value === 'dark' ? '#151a22' : '#f0efe9' },
    ],
  }
})

onUnmounted(() => {
  stopScanEvents?.()
  stopCommands?.()
  window.removeEventListener('keydown', onShortcut)
  unsubscribeProgress?.()
  unsubscribeDiscovered?.()
  unsubscribeWindowExpanded?.()
  themeMedia?.removeEventListener('change', updateSystemTheme)
  if (toastTimer) clearTimeout(toastTimer)
  if (estimateTicker) clearInterval(estimateTicker)
  if (storageFlushTimer !== undefined) clearTimeout(storageFlushTimer)
})
</script>

<template>
  <div class="app-shell nc-shell" :class="{ 'nc-window-expanded': windowExpanded }">
    <header class="titlebar">
      <div class="titlebar-brand">
        <img class="nc-mark" src="/favicon.svg" alt="" width="29" height="29">
        <span class="titlebar-name">NeonCompress</span>
      </div>
      <div class="nc-title-tools">
        <button type="button" class="nc-tool" :title="t('Perfiles de selección')" :aria-label="t('Perfiles de selección')" :disabled="processing" @click="openWorkflow('selection')"><ListFilter :size="17" /></button>
        <button type="button" class="nc-tool" :title="t('Historial')" :aria-label="t('Historial')" aria-keyshortcuts="Control+Shift+H Meta+Shift+H" @click="openDialog('history')"><History :size="17" /></button>
        <button type="button" class="nc-tool" :title="t('Preferencias')" :aria-label="t('Preferencias')" :disabled="processing" @click="openWorkflow('preferences')"><Settings2 :size="17" /></button>
      </div>
      <div class="window-actions" :class="{ 'window-actions-preview': !desktop }">
        <button type="button" class="window-button" :title="t('Minimizar')" :aria-label="t('Minimizar')" :disabled="!desktop" @click="desktop?.windowAction('minimize')"><Minus :size="15" /></button>
        <button type="button" class="window-button" :title="t('Maximizar o restaurar')" :aria-label="windowExpanded ? t('Restaurar ventana') : t('Maximizar ventana')" :disabled="!desktop" @click="desktop?.windowAction('maximize')">
          <Copy v-if="windowExpanded" :size="12" /><Square v-else :size="11" />
        </button>
        <button type="button" class="window-button window-close" :title="t('Cerrar')" :aria-label="t('Cerrar')" :disabled="!desktop" @click="desktop?.windowAction('close')"><X :size="16" /></button>
      </div>
    </header>

    <main ref="workspace" class="nc-workspace">
      <div class="nc-window">
        <nav class="nc-steps" :aria-label="t('Pasos para preparar la exportación')">
          <button v-for="(step, index) in steps" :key="step.id" type="button" class="nc-step" :aria-current="activeStep === step.id ? 'step' : undefined" @click="viewStep(step.id)">
            <span class="nc-step-number">{{ index + 1 }}</span>{{ t(step.label) }}
          </button>
        </nav>
        <div class="nc-layout">
          <div class="nc-step-body">
            <h1 id="nc-step-title" ref="stepTitle" tabindex="-1">{{ t(stepHeading) }}</h1>
            <p v-if="recoveryIssue" class="encoder-alert" role="alert"><CircleAlert :size="15" /> {{ recoveryIssue }}</p>
            <section v-if="recovery" class="nc-recovery" aria-labelledby="nc-recovery-title">
              <div>
                <h2 id="nc-recovery-title">{{ t('Compresión interrumpida') }}</h2>
                <p v-if="recovery.items.length">{{ recovery.items.length === 1 ? t('Se reiniciará 1 trabajo pendiente.') : t('Se reiniciarán {count} trabajos pendientes.', { count: recovery.items.length }) }}</p>
                <p v-if="recovery.changed" class="nc-review-warning">{{ t('Archivos modificados o no disponibles ({count})', { count: recovery.changed }) }}</p>
                <p v-if="recovery.requiresReview" class="nc-review-warning">{{ t('Algunos archivos guardados requieren revisión antes de reanudar la cola.') }}</p>
              </div>
              <div class="nc-recovery-actions">
                <button v-if="recovery.items.length" type="button" class="button button-primary nc-resume-recovery" :disabled="recoveryBusy" @click="resumeRecovery()"><Play :size="15" /> {{ t('Reanudar pendientes') }}</button>
                <button class="button button-secondary nc-discard-recovery" type="button" :disabled="recoveryBusy" @click="discardRecovery">{{ t('Descartar recuperación') }}</button>
              </div>
            </section>
            <section
              v-show="activeStep === 'source'"
              class="nc-origin"
              :class="{ 'is-dragging': dragging }"
              aria-labelledby="dropzone-title"
              @dragenter.prevent="enterDrop"
              @dragover.prevent="dragOver"
              @dragleave.prevent="leaveDrop"
              @drop.prevent="dropVideos"
            >
              <p id="dropzone-title" class="nc-source-intro">{{ dragging ? t('Suelta tus videos aquí') : t('Arrastra tus videos aquí') }}</p>
              <div class="nc-origin-actions">
                <button type="button" class="nc-origin-choice" aria-keyshortcuts="Control+O Meta+O" :disabled="processing || choosing" @click="chooseVideos()">
                  <FileVideo :size="18" /><span>{{ choosing ? t('Leyendo archivos…') : t('Añadir videos') }}</span><ArrowRight :size="15" />
                </button>
                <button v-if="desktop" type="button" class="nc-origin-choice" :disabled="processing || choosing" @click="chooseVideos('directory')">
                  <FolderOpen :size="18" /><span>{{ t('Añadir carpeta') }}</span><ArrowRight :size="15" />
                </button>
                <button v-if="desktop?.selectDvd" type="button" class="nc-origin-choice" :disabled="processing || choosing || workflowInfo?.dvdAvailable === false" :title="t('Abrir DVD-Video sin cifrar')" @click="chooseVideos('dvd')">
                  <Disc3 :size="18" /><span>{{ t('Abrir DVD') }}</span><ArrowRight :size="15" />
                </button>
              </div>
              <input ref="fileInput" type="file" accept="video/*,.mkv,.mov,.avi,.wmv,.m4v,.mts,.m2ts,.flv" multiple hidden @change="inputChanged">
              <div v-if="desktop?.importQueue" class="nc-job-tools">
                <button type="button" :disabled="!canEditQueue" @click="loadPortableQueue"><Upload :size="14" />{{ t('Importar cola') }}</button>
                <button v-if="pending.length || staged.length" type="button" :disabled="!canEditQueue" @click="exportQueue"><Download :size="14" />{{ t('Exportar cola') }}</button>
                <template v-if="choosing && scan">
                  <span role="status">{{ scan.total ? t('{done} de {total} analizados · {count} aceptados', { ...scan, count: scan.accepted }) : t('Buscando vídeos…') }}</span>
                  <button type="button" @click="desktop?.cancelScan?.()">{{ t('Detener análisis') }}</button>
                </template>
              </div>
              <details v-if="scanSummary && !choosing" class="nc-scan-result">
                <summary>{{ t('Resumen del análisis') }} · {{ t('{count} aceptados · {skipped} descartados', { count: scanSummary.accepted, skipped: scanSummary.skipped }) }}</summary>
                <p v-for="(reason,i) in scanSummary.reasons" :key="i">{{ reason }}</p>
              </details>
            </section>

            <section v-show="activeStep !== 'export' || batchSize > 0 || failedJobs.length" class="queue-section" :class="{ 'nc-selection-queue': activeStep === 'selection' }" aria-labelledby="queue-title">
              <div class="section-heading">
                <div class="section-heading-main">
                  <h2 id="queue-title">{{ t('Cola de archivos') }}</h2>
                  <span class="queue-count">{{ videos.length }}</span>
                </div>
                <div class="queue-tools">
                  <button v-if="!processing && failedJobs.length" type="button" class="queue-clear nc-retry-failed" :disabled="!canEditQueue || choosingFolder || encoderUnavailable"
                    :title="t('Repite solo los fallidos marcados con sus ajustes de codificación. Se conservarán los originales.')" @click="retryFailedJobs">
                    <RotateCcw :size="14" /> {{ t('Reintentar fallidos ({count})', { count: failedJobs.length }) }}
                  </button>
                  <button v-if="staged.length" type="button" class="queue-clear" :disabled="processing || choosing || Boolean(recovery)" @click="enqueueVideos">
                    <ListPlus :size="15" /> {{ t('Añadir a la cola') }}
                  </button>
                  <button v-if="processing && !planning && (waitingForStart || draining || selection.automation.autoStart)" type="button" class="queue-clear nc-finish-active"
                    :disabled="cancelling || draining" :title="t('Termina los trabajos en curso sin iniciar los pendientes.')" @click="finishActiveJobs">
                    <ListEnd :size="15" /> {{ draining ? t('Finalizando activos…') : t('Finalizar activos') }}
                  </button>
                  <button v-if="processing" type="button" class="queue-clear" :disabled="planning || cancelling || Boolean(changingPause)" @click="toggleQueuePause">
                    <Play v-if="manuallyPaused" :size="15" /><Pause v-else :size="15" />
                    {{ desktop?.pauseQueue
                      ? (manuallyPaused ? t('Reanudar compresión') : t('Pausar compresión'))
                      : (manuallyPaused ? t('Reanudar cola') : t('Pausar cola')) }}
                  </button>
                  <button v-else-if="videos.length" type="button" class="queue-clear" :disabled="choosing || Boolean(recovery)" @click="videos = []">
                    <Trash2 :size="15" :stroke-width="1.9" /> {{ t('Limpiar cola') }}
                  </button>
                </div>
              </div>
              <details v-if="destinationChanges.length && videos.length" class="nc-destination-review">
                <summary>{{ t('Destinos ajustados en el último lote ({count})', { count: destinationChanges.length }) }}</summary>
                <div v-for="row in destinationChanges" :key="row.videoId">
                  <strong>#{{ row.sequence }} · {{ row.action === 'skip' ? t('Omitir') : row.action === 'rename' ? t('Renombrar') : t('Sobrescribir') }}</strong>
                  {{ row.path }}
                </div>
              </details>
              <div v-if="processing && !manuallyPaused && !pauseReason && !cancelling" class="nc-batch-eta" :class="{ 'has-estimate': Boolean(batchEta) }">
                <Clock3 :size="15" aria-hidden="true" />
                <span>{{ batchEtaLabel }}</span>
              </div>
              <div v-if="videos.length" class="queue-card">
                <div
                  v-for="(video, position) in videos"
                  :key="video.id"
                  class="queue-row"
                  :class="{ 'nc-encoding': video.state === 'compressing', 'nc-completed': Boolean(video.output) }"
                >
                  <input
                    v-if="activeStep === 'selection'"
                    class="nc-track-check"
                    type="checkbox"
                    :checked="video.queued !== false"
                    :disabled="processing || choosing || Boolean(recovery) || video.state === 'done' || video.state === 'skipped'"
                    :aria-label="t('Incluir {name} en la cola', { name: displayVideoName(video) })"
                    @change="video.queued = ($event.target as HTMLInputElement).checked"
                  >
                  <button type="button" class="video-thumb" :aria-label="t('Detalles de {name}', { name: displayVideoName(video) })" @click="details(video)">
                    <img v-if="video.thumbnail" :src="video.thumbnail" alt="" loading="lazy">
                    <FileVideo v-else :size="22" :stroke-width="1.6" />
                  </button>
                  <div class="video-info">
                    <button type="button" class="video-name" :title="displayVideoName(video)" @click="details(video)">{{ displayVideoName(video) }}</button>
                    <div v-if="activeStep==='selection' && canEditQueue && video.state!=='done' && video.state!=='skipped'" class="nc-job-tools">
                      <button type="button" class="nc-edit-job" @click="editingJob=video"><Pencil :size="12" /> {{ video.jobEdit ? t('Personalizado') + ' · ' + video.jobEdit.settings.container.format.toUpperCase() : t('Editar este vídeo') }}</button>
                      <button type="button" :disabled="!position" :aria-label="t('Subir {name}', {name:displayVideoName(video)})" @click="moveJob(position,-1)">↑ {{ t('Subir') }}</button>
                      <button type="button" :disabled="position===videos.length-1" :aria-label="t('Bajar {name}', {name:displayVideoName(video)})" @click="moveJob(position,1)">↓ {{ t('Bajar') }}</button>
                    </div>
                    <div class="video-meta">
                      <template v-if="video.width && video.height">
                        <span>{{ video.width }} × {{ video.height }}</span><span class="video-detail">·</span>
                      </template>
                      <template v-if="video.duration">
                        <span>{{ time(video.duration) }}</span><span class="video-detail">·</span>
                      </template>
                      <span>{{ video.format }}</span>
                      <span v-if="video.state === 'done'" class="video-result done">{{ t('Comprimido') }} · {{ progressLabel(100, locale) }}</span>
                      <span v-else-if="video.state === 'error'" class="video-result failed">{{ t('Error') }}</span>
                      <span v-else-if="video.state === 'cancelled'" class="video-result">{{ t('Cancelado') }}</span>
                      <span v-else-if="video.state === 'skipped'" class="video-result">{{ t('Omitido') }}</span>
                      <span v-else-if="video.queued === false" class="video-result">{{ t('Sin añadir a la cola') }}</span>
                      <span v-if="video.partialSource && !video.output" class="video-result">{{ t('Archivo parcial · requiere revisión') }}</span>
                      <span v-else-if="video.sourceChanged && !video.output" class="video-result">{{ t('Origen actualizado · requiere revisión') }}</span>
                    </div>
                    <div v-if="video.state === 'error' && video.error" class="nc-job-tools nc-job-failure">
                      <span role="alert">{{ video.error }}</span>
                      <button v-if="video.lastJobId && desktop?.openResultLog" type="button" :title="t('Abrir registro')" @click="openResultLog(video.lastJobId)">
                        <FileText :size="14" /> {{ t('Abrir registro') }}
                      </button>
                    </div>
                  </div>
                  <template v-if="video.state === 'compressing'">
                    <span class="video-size">{{ video.progress?.knownDuration === false ? '—' : progressLabel(video.progress?.percent ?? 0, locale) }}</span>
                    <EncodingProgress :report="video.progress" :name="displayVideoName(video)" :cancelling="cancelling" :paused="nativePauseApplied" />
                  </template>
                  <span v-else-if="!video.output" class="video-size">{{ bytes(video.size) }}</span>
                  <div v-if="video.state !== 'compressing'" class="row-actions">
                    <button v-if="video.output" type="button" class="row-action" :aria-label="t('Mostrar salida de {name}', { name: displayVideoName(video) })" :title="t('Mostrar archivo')" @click="openOutput(video.output.path)">
                      <FolderOpen :size="17" :stroke-width="1.85" />
                    </button>
                    <button type="button" class="row-action row-remove" :aria-label="t('Quitar {name}', { name: displayVideoName(video) })" :title="t('Quitar de la cola')" :disabled="processing || Boolean(recovery)" @click="removeVideo(video.id)">
                      <X :size="17" :stroke-width="1.85" />
                    </button>
                  </div>
                  <CompressionResult
                    v-if="video.output"
                    class="nc-result-in-queue"
                    :original-size="video.size"
                    :final-size="video.output.size"
                    :trimmed="video.output.trimmed"
                  />
                  <OutputChecks v-if="video.output" class="nc-checks-in-queue" :verification="video.output.verification" :quality="video.output.quality" />
                </div>
              </div>
              <div v-else class="queue-card queue-empty">
                <FileVideo :size="24" :stroke-width="1.7" />
                <span>{{ t('La cola está vacía') }}</span>
                <button type="button" class="queue-empty-action" :disabled="choosing" @click="chooseVideos()">{{ t('Añadir videos') }} <ArrowRight :size="14" /></button>
              </div>
              <div v-if="videos.length" class="queue-footer">
                <template v-if="completedTotals">
                  <span>{{ completedLabel }}</span>
                  <span class="nc-total-original">{{ t('Original {size}', { size: completedTotals.original ? bytes(completedTotals.original) : '—' }) }}</span>
                  <span class="nc-total-final">{{ t('Final {size}', { size: completedTotals.final ? bytes(completedTotals.final) : '—' }) }}</span>
                  <span v-if="completedTotals.change" class="nc-total-change" :data-change="completedTotals.change.kind">{{ completedTotals.change.label }}</span>
                </template>
                <span v-else>{{ videos.length === 1 ? t('1 video') : t('{count} videos', { count: videos.length }) }} · {{ bytes(totalSize) }} {{ t('en total') }}</span>
              </div>
            </section>

            <section v-if="activeStep === 'selection'" class="nc-selection-fields" :aria-label="t('Pistas y rango')">
              <div class="nc-field-grid">
                <label class="nc-field">
                  <span>{{ t('Audio') }}</span>
                  <select v-model="selection.audio.mode" class="select-control" :disabled="processing">
                    <option value="rules">{{ t('Según los ajustes de codificación') }}</option>
                    <option v-for="mode in trackSelectionModes" :key="mode.value" :value="mode.value">{{ t(mode.label) }}</option>
                  </select>
                </label>
                <label class="nc-field">
                  <span>{{ t('Subtítulos') }}</span>
                  <select v-model="selection.subtitles.mode" class="select-control" :disabled="processing">
                    <option v-for="mode in trackSelectionModes" :key="mode.value" :value="mode.value">{{ t(mode.label) }}</option>
                  </select>
                </label>
                <label v-if="selection.audio.mode === 'index' || selection.audio.mode === 'language'" class="nc-field">
                  <span>{{ selection.audio.mode === 'index' ? t('Números de pista de audio') : t('Idiomas de audio') }}</span>
                  <input v-if="selection.audio.mode === 'index'" v-model.trim="selection.audio.indices" class="select-control" placeholder="1, 2" :disabled="processing">
                  <input v-else v-model.trim="selection.audio.languages" class="select-control" placeholder="spa, eng" :disabled="processing">
                </label>
                <label v-if="selection.subtitles.mode === 'index' || selection.subtitles.mode === 'language'" class="nc-field">
                  <span>{{ selection.subtitles.mode === 'index' ? t('Números de pista de subtítulos') : t('Idiomas de subtítulos') }}</span>
                  <input v-if="selection.subtitles.mode === 'index'" v-model.trim="selection.subtitles.indices" class="select-control" placeholder="1, 2" :disabled="processing">
                  <input v-else v-model.trim="selection.subtitles.languages" class="select-control" placeholder="spa, eng" :disabled="processing">
                </label>
                <label class="nc-field">
                  <span>{{ t('Rango de video') }}</span>
                  <select v-model="selection.video.range" class="select-control" :disabled="processing">
                    <option value="all">{{ t('Completo') }}</option>
                    <option value="time">{{ t('Intervalo de tiempo') }}</option>
                    <option value="chapters">{{ t('Capítulos') }}</option>
                  </select>
                </label>
                <div v-if="selection.video.range === 'time'" class="nc-field-grid nc-range">
                  <label class="nc-field"><span>{{ t('Inicio (s)') }}</span><input v-model.number="selection.video.start" class="select-control" type="number" min="0" step="any" :disabled="processing"></label>
                  <label class="nc-field"><span>{{ t('Final (s)') }}</span><input v-model.number="selection.video.end" class="select-control" type="number" min="0" step="any" :disabled="processing"></label>
                </div>
                <div v-if="selection.video.range === 'chapters'" class="nc-field-grid nc-range">
                  <label class="nc-field"><span>{{ t('Capítulo inicial') }}</span><input v-model.number="selection.video.firstChapter" class="select-control" type="number" min="1" :disabled="processing"></label>
                  <label class="nc-field"><span>{{ t('Capítulo final') }}</span><input v-model.number="selection.video.lastChapter" class="select-control" type="number" min="0" :disabled="processing"></label>
                </div>
              </div>
              <p v-if="rangeIssue && !trackReviewInput" class="encoder-alert" role="status"><CircleAlert :size="15" /> {{ rangeIssue }}</p>
              <div class="nc-selection-actions">
                <button type="button" class="button button-secondary" :disabled="processing" @click="includeAllTracks"><ListPlus :size="15" /> {{ t('Incluir todas las pistas') }}</button>
                <button type="button" class="settings-link" :disabled="processing" @click="openWorkflow('selection')"><ListFilter :size="15" /> {{ t('Perfiles de selección') }}</button>
              </div>
            </section>

            <section v-show="activeStep === 'export'" class="nc-export" aria-labelledby="nc-step-title">
              <p v-if="assignedPreset" class="nc-preset-note">{{ t('El perfil de selección aplicará el preajuste {name}.', { name: assignedPreset.name }) }}</p>
              <div class="settings-body">
                <div class="setting-group">
                  <div class="settings-label-row">
                    <span id="presets-label" class="setting-label">{{ t('Preajuste') }}</span>
                    <button type="button" class="settings-link" :disabled="processing" @click="openDialog('presets')">
                      <ListPlus :size="14" /> {{ t('Preajustes') }}
                    </button>
                  </div>
                  <div class="preset-list" role="group" aria-labelledby="presets-label">
                    <button
                      v-for="option in presets"
                      :key="option.value"
                      type="button"
                      class="preset-button"
                      :aria-pressed="activePreset === option.value"
                      :disabled="processing"
                      @click="choosePreset(option.value)"
                    >
                      <component :is="option.icon" :size="19" :stroke-width="1.85" />
                      <span>{{ t(option.label) }}</span>
                    </button>
                  </div>
                  <p v-if="activeSavedPreset" class="active-preset-name">{{ activeSavedPreset.name }}</p>
                </div>
                <div class="setting-group setting-grid">
                  <label class="setting-field">
                    <span class="setting-label">{{ t('Contenedor') }}</span>
                    <span class="select-wrap">
                      <select :value="settings.container.format" class="select-control" :disabled="processing" @change="changeContainer">
                        <option v-for="option in containers" :key="option.value" :value="option.value">{{ option.label }}</option>
                      </select>
                      <ChevronDown :size="15" :stroke-width="2" aria-hidden="true" />
                    </span>
                  </label>
                  <label class="setting-field">
                    <span class="setting-label">{{ t('Profundidad') }}</span>
                    <span class="select-wrap">
                      <select v-model.number="settings.video.bitDepth" class="select-control" :disabled="processing">
                        <option :value="8">{{ t('8 bits') }}</option>
                        <option :value="10">{{ t('10 bits') }}</option>
                      </select>
                      <ChevronDown :size="15" :stroke-width="2" aria-hidden="true" />
                    </span>
                  </label>
                </div>
                <div v-if="settings.video.mode === 'crf'" class="setting-group quality-group">
                  <div class="quality-header">
                    <label class="setting-label" for="video-quality">{{ t('Calidad constante (CRF)') }}</label>
                    <output for="video-quality" class="quality-value">{{ settings.video.crf }}</output>
                  </div>
                  <input id="video-quality" v-model.number="settings.video.crf" class="quality-control" type="range" min="1" max="63" step="0.25" :style="{ '--quality': (settings.video.crf - 1) / 62 * 100 + '%' }" :disabled="processing">
                  <div class="quality-scale"><span>{{ t('Más calidad') }}</span><span>{{ t('Menor tamaño') }}</span></div>
                </div>
                <div v-else class="setting-group quality-header">
                  <span class="setting-label">{{ settings.video.mode === 'size' ? t('Tamaño objetivo por video') : t('Bitrate de video') }}</span>
                  <output class="quality-value">{{ settings.video.mode === 'size' ? numberFormatter.format(settings.video.size) + ' MB' : numberFormatter.format(settings.video.bitrate) + ' kbps' }}</output>
                </div>
                <button type="button" class="button button-secondary advanced-button" :disabled="processing" @click="openAdvanced()">
                  <Settings2 :size="17" /> {{ t('Ajustes avanzados') }} <ArrowRight :size="15" class="advanced-arrow" />
                </button>
              </div>
              <section v-if="trackReviewInput" class="nc-track-review" aria-labelledby="nc-review-title" :aria-busy="checkingTracks">
                <div class="nc-review-heading">
                  <h2 id="nc-review-title">{{ t('Pistas de salida') }}</h2>
                  <span>{{ t('Origen → salida') }}</span>
                </div>
                <p v-if="checkingTracks" class="nc-review-muted" role="status">{{ t('Revisando pistas…') }}</p>
                <ul v-else class="nc-review-list">
                  <li v-for="review of trackReviews" :key="review.video.id" class="nc-review-row">
                    <strong>{{ displayVideoName(review.video) }}</strong>
                    <div class="nc-job-tools" v-if="canEditQueue">
                      <span>{{ (review.video.jobEdit?.settings ?? effectiveSettings).container.format.toUpperCase() }} · AV1</span>
                      <button type="button" @click="editingJob=review.video"><Pencil :size="12"/>{{ t('Editar este vídeo') }}</button>
                      <template v-if="'plan' in review && !review.plan.audioCount && review.plan.omitsTracks && review.video.audioTracks?.length">
                        <button v-if="review.video.audioTracks.some(track => track.default)" type="button" @click="chooseAudioFor(review.video,'default')">{{ t('Usar pista predeterminada') }}</button>
                        <button type="button" @click="chooseAudioFor(review.video,'first')">{{ t('Usar primera pista') }}</button>
                        <button type="button" @click="chooseAudioFor(review.video,'none')">{{ t('Continuar sin audio') }}</button>
                      </template>
                      <button v-if="'error' in review || review.plan.blocked || review.plan.omitsTracks" type="button" @click="review.video.queued=false">{{ t('Excluir de esta cola') }}</button>
                    </div>
                    <p v-if="'error' in review" class="nc-review-warning">{{ review.error }}</p>
                    <template v-else>
                      <div class="nc-review-counts">
                        <span>{{ t('Audio {source} → {output}', { source: review.video.audioTracks?.length ?? 0, output: review.plan.audioCount }) }}</span>
                        <span>{{ t('Subtítulos {source} → {output}', { source: review.video.subtitleTracks?.length ?? 0, output: review.plan.subtitleCount }) }}</span>
                        <span v-if="review.plan.burnedSubtitle">{{ t('Se incrustará un subtítulo en la imagen.') }}</span>
                      </div>
                      <p v-if="review.plan.losslessFlacTrim" class="nc-review-muted">{{ t('Para recortar con precisión, las pistas FLAC en modo copia se recodificarán sin pérdida.') }}</p>
                      <p v-for="error in review.plan.errors" :key="error" class="nc-review-warning" role="alert">{{ error }}</p>
                      <TrackPlanDetails v-if="review.plan.tracks" :tracks="review.plan.tracks" />
                      <ul v-if="review.plan.warnings.length" class="nc-review-warning nc-review-warnings">
                        <li v-for="warning in review.plan.warnings" :key="warning">{{ warning }}</li>
                      </ul>
                    </template>
                  </li>
                </ul>
                <label v-if="trackOmissions" class="nc-review-approval">
                  <input v-model="allowOmittedTracks" type="checkbox">
                  <span>{{ t('Acepto omitir las pistas incompatibles indicadas.') }}</span>
                </label>
              </section>
              <p v-if="rangeIssue" class="encoder-alert" role="status"><CircleAlert :size="15" /> {{ rangeIssue }}</p>
              <div v-if="encoderUnavailable" class="encoder-alert nc-encoder-check" role="status">
                <CircleAlert :size="15" />
                <span>{{ checkingEncoder ? t('Comprobando el motor AV1…') : encoderIssue }}</span>
                <button type="button" class="queue-clear nc-check-av1" :disabled="checkingEncoder" @click="checkEncoder">
                  <RotateCcw :size="14" /> {{ t('Volver a comprobar') }}
                </button>
              </div>
            </section>
          </div>

          <aside class="nc-summary" :aria-label="t('Resumen de la exportación')">
            <div class="nc-summary-source">
              <span class="nc-summary-icon"><Disc3 v-if="dvdOnly" :size="22" /><FileVideo v-else :size="22" /></span>
              <div>
                <p>{{ completedTotals ? t('Resultados') : dvdOnly ? 'DVD-Video' : t('Fuentes') }}</p>
                <strong v-if="completedTotals">{{ completedLabel }}</strong>
                <strong v-else-if="dvdOnly">{{ pending.length === 1 ? t('1 título seleccionado') : t('{count} títulos seleccionados', { count: pending.length }) }}</strong>
                <strong v-else>{{ pending.length === 1 ? t('1 video seleccionado') : t('{count} videos seleccionados', { count: pending.length }) }}</strong>
              </div>
            </div>
            <dl class="nc-summary-list">
              <div><dt>{{ t('Formato') }}</dt><dd>{{ formatLabel }} · AV1</dd></div>
              <div><dt>{{ t('Perfil de selección') }}</dt><dd>{{ selectionName }}</dd></div>
              <div>
                <dt id="destination-label">{{ t('Carpeta de destino') }}</dt>
                <dd>
                  <button
                    type="button"
                    class="nc-folder"
                    :disabled="processing || choosingFolder"
                    :title="folder || t('Carpeta de videos')"
                    aria-labelledby="destination-label destination-name"
                    @click="chooseFolder"
                  >
                    <Folder :size="16" /><span id="destination-name">{{ usesSourceFolder ? folderName : (folder || folderName) }}</span>
                    <span class="nc-folder-change">{{ t('Cambiar') }}</span>
                  </button>
                </dd>
              </div>
            </dl>
          </aside>
        </div>

        <div class="nc-step-actions">
          <button v-if="activeStep !== 'source'" type="button" class="button nc-back" @click="viewStep(activeStep === 'export' ? 'selection' : 'source')">
            <ArrowLeft :size="17" /> {{ t('Volver') }}
          </button>
          <div class="nc-next-actions">
            <button
              v-if="activeStep !== 'export'"
              type="button"
              class="button button-primary nc-continue"
              :disabled="!videos.length"
              @click="viewStep(activeStep === 'source' ? 'selection' : 'export')"
            >
              {{ activeStep === 'source' ? t('Continuar a selección') : t('Continuar a exportación') }} <ArrowRight :size="17" />
            </button>
            <button
              v-if="activeStep === 'export' || processing"
              type="button"
              class="button button-primary compress-button"
              :disabled="(!processing && (!pending.length || checkingEncoder || encoderUnavailable || Boolean(rangeIssue) || trackReviewBlocked || Boolean(recovery))) || choosing || choosingFolder || cancelling"
              @click="runCompression()"
            >
              <X v-if="processing" :size="18" :stroke-width="2.15" />
              <ArrowDownToLine v-else :size="18" :stroke-width="2.15" />
              {{ compressLabel }}
            </button>
          </div>
        </div>
      </div>
    </main>

    <footer class="statusbar">
      <span class="status-item" aria-live="polite"><span class="status-dot" /> {{ statusMessage }}</span>
      <button v-if="encoderUnavailable && activeStep !== 'export'" type="button" class="queue-clear nc-check-av1" :disabled="checkingEncoder" :title="encoderIssue" @click="checkEncoder">
        <RotateCcw :size="14" /> {{ t('Volver a comprobar') }}
      </button>
    </footer>

    <dialog ref="advancedDialog" class="av1-dialog" aria-labelledby="av1-settings-title" @close="clearPreview">
      <Av1SettingsEditor
        v-model="draft"
        :audio-tracks="audioTracks"
        :supported-tunes="encoder?.tunes"
        :supported-levels="encoder?.levels"
        :two-pass-supported="encoder?.twoPass"
        :can-preview="Boolean(previewSource)"
        :preview-image="previewImage"
        :preview-pending="previewPending"
        :preview-error="previewError"
        :preview-source-name="previewSource?.name"
        :audio-mode="previewSource ? editFor(previewSource).audio.mode : selection.audio.mode"
        :can-sample="Boolean(previewSource && desktop?.encodedPreview)"
        @apply="applyAdvanced"
        @preview="previewDraft"
        @sample="openEncodedSample()"
        @clear-preview="clearPreview"
        @reset="draft = createAv1Settings()"
        @close="advancedDialog?.close()"
      />
    </dialog>

    <JobEditor v-if="editingJob" :source="editingJob" :initial="editFor(editingJob)" :name="displayVideoName(editingJob)" :presets="encoderPresetNames"
      :preset-settings="id => batchSettings({ ...selection, automation: { ...selection.automation, presetId: id } })"
      @save="saveJob" @cancel="editingJob=undefined"/>
    <dialog ref="workflowDialog" class="workflow-dialog" aria-labelledby="workflow-settings-title">
      <WorkflowSettings
        :session="workflowSession"
        v-model:preferences="workflowDraft"
        v-model:selection="selectionDraft"
        :mode="workflowMode"
        :folder="baseFolder"
        :app-version="workflowInfo?.appVersion"
        :hardware-acceleration="workflowInfo?.hardwareAcceleration"
        :cpus="workflowStatus?.cpus"
        :platform="workflowStatus?.platform"
        :profile-names="selectionProfiles"
        :active-profile="editingProfile"
        :source-name="videos.find(video => video.path)?.name"
        :output-preview="outputPreview"
        :encoder-presets="encoderPresetNames"
        :can-choose-player="Boolean(desktop)"
        :can-choose-sound="Boolean(desktop)"
        :has-learned-timings="hasLearnedTimings"
        :issue="workflowIssue"
        @close="workflowDialog?.close()"
        @apply="applyWorkflow"
        @reset="resetWorkflow"
        @choose-folder="selectWorkflowFolder"
        @open-logs="openLogs"
        @open-encoder="openEncoderFromWorkflow"
        @open-selection="openWorkflow('selection', true)"
        @save-profile="saveSelectionProfile"
        @load-profile="loadSelectionProfile"
        @rename-profile="renameSelectionProfile"
        @delete-profile="deleteSelectionProfile"
        @choose-player="chooseWorkflowFile('player')"
        @choose-sound="chooseWorkflowFile('sound')"
        @clear-learned-timings="clearLearnedTimings"
      >
        <template #maintenance>
          <div class="nc-maintenance">
            <h3>{{ t('Copias de ajustes') }}</h3>
            <p>{{ t('Incluyen perfiles y preajustes. Las rutas y automatizaciones se revisan al restaurar.') }}</p>
            <div class="nc-job-tools">
              <button type="button" @click="downloadText('NeonCompress-ajustes.json', JSON.stringify(portableSettings()))">{{ t('Exportar ajustes') }}</button>
              <button type="button" :disabled="!canEditQueue" @click="backupInput?.click()">{{ t('Restaurar ajustes') }}</button>
              <button v-if="canUndoImport" type="button" :disabled="!canEditQueue" @click="importSettings()">{{ t('Volver a la copia anterior') }}</button>
              <input ref="backupInput" type="file" accept=".json" hidden @change="importSettings($event)">
            </div>
            <p role="alert" v-if="backupIssue">{{ backupIssue }}</p>
            <h3>{{ t('Novedades de la versión 1.2.3') }}</h3>
            <p>{{ t('Se mejoraron la protección de archivos, la validación de pistas y la recuperación de la cola.') }}</p>
            <div v-if="desktop?.inspectInstaller" class="nc-job-tools">
              <button type="button" @click="checkInstaller">{{ t('Comprobar instalador local') }}</button>
              <span role="status">{{ installerCheck }}</span>
            </div>
          </div>
        </template>
      </WorkflowSettings>
    </dialog>

    <dialog ref="playbackDialog" class="dialog nc-playback-dialog" aria-labelledby="nc-media-title" @close="closePlayback">
      <MediaPreview v-if="playbackSource" :mode="playbackSource.mode" :source-name="playbackSource.name"
        :duration="playbackSource.duration" :audio-tracks="playbackSource.audioTracks"
        :pair="playbackPair" :pending="playbackPending" :progress="playbackProgress" :error="playbackError"
        :can-generate="playbackSource.mode === 'sample' || playbackSource.ready"
        @generate="generatePlayback" @cancel="cancelPlayback" @close="playbackDialog?.close()" />
    </dialog>

    <dialog ref="dialog" class="dialog" aria-labelledby="dialog-title">
      <div class="dialog-header">
        <h2 id="dialog-title">{{ dialogKind === 'history' ? t('Historial') : dialogKind === 'presets' ? t('Preajustes AV1') : dialogKind === 'result' ? t('Detalles del resultado') : t('Detalles del video') }}</h2>
        <button type="button" class="row-action" :aria-label="t('Cerrar')" autofocus @click="dialog?.close()"><X :size="20" /></button>
      </div>
      <div v-if="dialogKind === 'history'" class="dialog-body">
        <p v-if="!history.length">{{ t('Todavía no hay resultados.') }}</p>
        <div v-else class="nc-history-controls">
          <label class="nc-field">
            <span>{{ t('Buscar en el historial') }}</span>
            <input v-model.trim="historyQuery" class="select-control" type="search">
          </label>
          <label class="nc-field">
            <span>{{ t('Estado del trabajo') }}</span>
            <select v-model="historyFilter" class="select-control">
              <option value="all">{{ t('Todos los resultados') }}</option>
              <option value="success">{{ t('Comprimidos') }}</option>
              <option value="failure">{{ t('Con error') }}</option>
            </select>
          </label>
        </div>
        <p v-if="history.length && !visibleHistory.length" role="status">{{ t('No se encontraron trabajos con esos filtros.') }}</p>
        <ul v-if="visibleHistory.length" class="history-list nc-history-list">
          <li v-for="item in visibleHistory" :key="item.id ?? `${item.path}-${item.date}`">
            <div class="nc-history-entry">
              <button type="button" class="video-name" :title="displayVideoName(item)" @click="showHistoryResult(item)">{{ displayVideoName(item) }}</button>
              <small>{{ dateFormatter.format(item.date) }} · {{ item.outcome === 'failure' ? t('Con error') : t('Comprimido') }}</small>
              <p v-if="item.outcome === 'failure'" class="nc-history-error">{{ item.error }}</p>
              <CompressionResult v-else :original-size="item.originalSize" :final-size="item.size" :trimmed="item.trimmed" />
              <OutputChecks :verification="item.verification" :quality="item.quality" />
            </div>
            <button v-if="item.path" type="button" class="row-action" :title="t('Mostrar archivo')" :aria-label="t('Mostrar salida de {name}', { name: displayVideoName(item) })" @click="openOutput(item.path)"><FolderOpen :size="19" /></button>
            <button v-else-if="item.resultId && desktop?.openResultLog" type="button" class="row-action" :title="t('Abrir registro')" :aria-label="t('Abrir registro de {name}', { name: displayVideoName(item) })" @click="openResultLog(item.resultId)"><FileText :size="17" /></button>
          </li>
        </ul>
      </div>
      <div v-else-if="dialogKind === 'result' && selectedHistory" class="dialog-body">
        <button type="button" class="button button-secondary nc-history-back" @click="openDialog('history')"><ArrowLeft :size="15" /> {{ t('Volver al historial') }}</button>
        <p><strong>{{ displayVideoName(selectedHistory) }}</strong></p>
        <p v-if="selectedHistory.outcome === 'failure'" class="nc-history-error">{{ selectedHistory.error }}</p>
        <template v-else>
          <dl class="video-specs">
            <dt>{{ t('Formato de salida') }}</dt><dd>{{ selectedHistory.format?.toUpperCase() ?? '—' }}</dd>
            <dt>{{ t('Resolución de salida') }}</dt><dd>{{ outputDimensions(selectedHistory.width, selectedHistory.height) }}</dd>
          </dl>
          <CompressionResult :original-size="selectedHistory.originalSize" :final-size="selectedHistory.size" :trimmed="selectedHistory.trimmed" />
          <OutputChecks :verification="selectedHistory.verification" :quality="selectedHistory.quality" detailed />
        </template>
        <div class="preset-library-actions">
          <button v-if="selectedHistory.path && desktop" type="button" class="button button-secondary" @click="playHistoryOutput(selectedHistory.path)"><Play :size="15" /> {{ t('Reproducir') }}</button>
          <button v-if="selectedHistory.path" type="button" class="button button-secondary" @click="openOutput(selectedHistory.path)"><FolderOpen :size="15" /> {{ t('Mostrar archivo') }}</button>
          <button v-if="selectedHistory.path && selectedHistory.resultId && desktop?.compareOutput" type="button" class="button button-secondary nc-open-comparison" :disabled="processing" @click="openComparison(selectedHistory.resultId, displayVideoName(selectedHistory))">{{ t('Comparar original y salida') }}</button>
          <button v-if="selectedHistory.resultId && desktop?.openResultLog" type="button" class="button button-secondary nc-open-result-log" @click="openResultLog(selectedHistory.resultId)"><FileText :size="15" /> {{ t('Abrir registro') }}</button>
          <button v-if="selectedHistory.edit" type="button" class="button button-primary nc-repeat-result" :disabled="processing || repeatingHistory || Boolean(recovery)" @click="repeatHistory(selectedHistory)">{{ t('Repetir trabajo') }}</button>
        </div>
      </div>
      <div v-else-if="dialogKind === 'presets'" class="dialog-body preset-library">
        <form class="preset-form" @submit.prevent="savePreset">
          <label for="preset-name" class="setting-label">{{ renamingPreset ? t('Nuevo nombre') : t('Guardar ajustes actuales') }}</label>
          <div class="preset-form-row">
            <input id="preset-name" ref="presetInput" v-model="presetName" type="text" :placeholder="t('Nombre del preajuste')" maxlength="64" required>
            <button type="submit" class="button button-primary" :disabled="!presetName.trim()">{{ renamingPreset ? t('Renombrar') : t('Guardar') }}</button>
          </div>
        </form>
        <p v-if="presetError" class="preset-error" role="alert">{{ presetError }}</p>
        <ul v-if="savedPresets.length" class="history-list preset-library-list">
          <li v-for="item in savedPresets" :key="item.id">
            <button type="button" class="preset-load" :title="t('Cargar {name}', { name: item.name })" @click="usePreset(item)">
              <strong>{{ item.name }}</strong>
              <small>{{ t('{format} · {depth} bits · Preset {speed}', { format: item.settings.container.format.toUpperCase(), depth: item.settings.video.bitDepth, speed: item.settings.video.preset }) }}</small>
            </button>
            <div class="row-actions">
              <button type="button" class="row-action" :title="t('Renombrar preajuste')" :aria-label="t('Renombrar preajuste')" @click="renamePreset(item)"><Pencil :size="15" /></button>
              <button type="button" class="row-action" :title="t('Exportar preajuste')" :aria-label="t('Exportar preajuste')" @click="exportPreset(item)"><Download :size="16" /></button>
              <button v-if="deletingPreset === item.id" type="button" class="settings-link delete-preset" @click="deletePreset(item.id)">{{ t('Eliminar') }}</button>
              <button v-else type="button" class="row-action" :title="t('Eliminar preajuste')" :aria-label="t('Eliminar preajuste')" @click="deletePreset(item.id)"><Trash2 :size="15" /></button>
            </div>
          </li>
        </ul>
        <div class="preset-library-actions">
          <button v-if="loadedPreset && !activeSavedPreset" type="button" class="button button-secondary" @click="updatePreset()">
            <Pencil :size="15" /> {{ t('Actualizar') }} {{ loadedPreset.name }}
          </button>
          <label class="button button-secondary preset-import">
            <Upload :size="15" /> {{ t('Importar') }}
            <input type="file" class="visually-hidden" accept=".json,application/json" :aria-label="t('Importar preajuste JSON')" @change="importPreset">
          </label>
          <button type="button" class="button button-secondary" @click="exportPreset()"><Download :size="15" /> {{ t('Exportar ajustes') }}</button>
        </div>
      </div>
      <div v-else-if="selectedVideo" class="dialog-body">
        <p><strong>{{ displayVideoName(selectedVideo) }}</strong></p>
        <dl class="video-specs">
          <template v-if="!selectedVideo.output">
            <dt>{{ t('Tamaño original') }}</dt><dd>{{ bytes(selectedVideo.size) }}</dd>
          </template>
          <dt>{{ t('Formato original') }}</dt><dd>{{ selectedVideo.format }}</dd>
          <template v-if="selectedVideo.width && selectedVideo.height">
            <dt>{{ t('Resolución original') }}</dt><dd>{{ selectedVideo.width }} × {{ selectedVideo.height }}</dd>
          </template>
          <template v-if="selectedVideo.duration">
            <dt>{{ t('Duración') }}</dt><dd>{{ time(selectedVideo.duration) }}</dd>
          </template>
          <template v-if="selectedVideo.fps">
            <dt>{{ t('FPS de origen') }}</dt><dd>{{ numberFormatter.format(selectedVideo.fps) }}</dd>
          </template>
          <template v-if="selectedVideo.audioTracks">
            <dt>{{ t('Pistas de audio') }}</dt><dd>{{ selectedVideo.audioTracks.length }}</dd>
          </template>
          <dt>{{ t('Formato de salida') }}</dt><dd>{{ selectedVideo.output ? (selectedVideo.output.format?.toUpperCase() ?? '—') : editFor(selectedVideo).settings.container.format.toUpperCase() }}</dd>
          <dt>{{ t('Resolución de salida') }}</dt><dd>{{ displayedResolution(selectedVideo) }}</dd>
        </dl>
        <CompressionResult
          v-if="selectedVideo.output"
          class="nc-result-details"
          :original-size="selectedVideo.size"
          :final-size="selectedVideo.output.size"
          :trimmed="selectedVideo.output.trimmed"
        />
        <OutputChecks v-if="selectedVideo.output" :verification="selectedVideo.output.verification" :quality="selectedVideo.output.quality" detailed />
        <p v-if="selectedVideo.error" class="video-result failed">{{ selectedVideo.error }}</p>
        <ul v-if="selectedVideo.output?.warnings?.length" class="nc-review-warning nc-review-warnings">
          <li v-for="warning in selectedVideo.output.warnings" :key="warning">{{ warning }}</li>
        </ul>
        <div v-if="selectedVideo.path" class="preset-library-actions">
          <button v-if="!selectedVideo.dvdTitle || selectedVideo.output" type="button" class="button button-secondary" @click="playVideo(selectedVideo)"><Play :size="15" /> {{ t('Reproducir') }}</button>
          <button type="button" class="button button-secondary" :disabled="processing" @click="previewVideo(selectedVideo)">{{ t('Vista previa') }}</button>
          <button v-if="desktop?.encodedPreview" type="button" class="button button-secondary nc-open-sample" :disabled="processing" aria-keyshortcuts="Control+Shift+P Meta+Shift+P" @click="openEncodedSample(selectedVideo)">{{ t('Muestra codificada') }}</button>
          <button v-if="selectedVideo.output?.resultId && desktop?.compareOutput" type="button" class="button button-secondary nc-open-comparison" :disabled="processing" @click="openComparison(selectedVideo.output.resultId, displayVideoName(selectedVideo))">{{ t('Comparar original y salida') }}</button>
          <button v-if="(selectedVideo.output?.resultId || selectedVideo.lastJobId) && desktop?.openResultLog" type="button" class="button button-secondary" @click="openResultLog((selectedVideo.output?.resultId ?? selectedVideo.lastJobId)!)"><FileText :size="15" /> {{ t('Abrir registro') }}</button>
        </div>
      </div>
    </dialog>

    <Transition>
      <div v-if="toast" class="toast" :class="{ 'toast-error': toast.error }" :role="toast.error ? 'alert' : 'status'" aria-atomic="true">
        <CircleAlert v-if="toast.error" :size="19" /><Check v-else :size="19" />
        <span>{{ toast.message }}</span>
        <button type="button" class="row-action" :aria-label="t('Cerrar aviso')" @click="toast = undefined"><X :size="16" /></button>
      </div>
    </Transition>
  </div>
</template>

<style scoped>
.nc-playback-dialog { width: min(940px, calc(100vw - 28px)); max-width: none; }
.nc-history-controls { display: grid; grid-template-columns: minmax(0, 1fr) minmax(120px, .7fr); gap: 8px; }
.nc-history-controls input { min-width: 0; width: 100%; }
.nc-history-back { justify-self: start; }
.nc-history-error { margin: 0; color: var(--nc-warning-text); overflow-wrap: anywhere; }
@media (max-width: 380px) {
  .nc-history-controls { grid-template-columns: minmax(0, 1fr); }
}
</style>
