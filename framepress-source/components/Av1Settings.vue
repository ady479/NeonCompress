<script setup lang="ts">
import { encodedFormats, copiedFormats } from '~/shared/audio-formats.json'
import {
  ArrowDownToLine, AudioLines, Box, Film, Image, RotateCcw, Scan, SlidersHorizontal,
  Trash2, Plus, WandSparkles, X,
} from '@lucide/vue'
import { createAudioTrack, createAv1Settings, type AudioStream, type Av1Settings } from '~/shared/av1-settings'

const { t, locale } = useFramepressLocale()

const settings = defineModel<Av1Settings>({ required: true })
const props = defineProps<{
  audioTracks?: AudioStream[]
  supportedTunes?: Av1Settings['video']['tune'][]
  supportedLevels?: string[]
  twoPassSupported?: boolean
  canPreview?: boolean
  previewImage?: string
  previewPending?: boolean
  previewError?: string
  previewSourceName?: string
  audioMode?: string
  canSample?: boolean
}>()
const emit = defineEmits<{
  apply: []
  close: []
  reset: []
  preview: []
  sample: []
  clearPreview: []
}>()

const tabs = [
  { id: 'video', label: 'Video AV1', icon: Film },
  { id: 'container', label: 'Contenedor', icon: Box },
  { id: 'picture', label: 'Tamaño', icon: Scan },
  { id: 'filters', label: 'Filtros', icon: WandSparkles },
  { id: 'audio', label: 'Audio', icon: AudioLines },
] as const
type Tab = typeof tabs[number]['id']
type AudioTrack = Av1Settings['audio']['tracks'][number]
type AudioCodec = AudioTrack['codec']
type CopyType = AudioTrack['copyType']

const modes = [
  { value: 'crf', label: 'Calidad constante' },
  { value: 'bitrate', label: 'Bitrate medio' },
  { value: 'size', label: 'Tamaño objetivo' },
] as const
const tuneOptions = [
  { value: 'auto', label: 'Automático' },
  { value: 'vq', label: 'Calidad visual' },
  { value: 'psnr', label: 'PSNR' },
  { value: 'ssim', label: 'SSIM' },
  { value: 'ms-ssim', label: 'MS-SSIM' },
] as const
const frameRates = ['23.976', '24', '25', '29.97', '30', '48', '50', '59.94', '60', '100', '119.88', '120']
const levels = ['2.0', '2.1', '3.0', '3.1', '4.0', '4.1', '5.0', '5.1', '5.2', '5.3', '6.0', '6.1', '6.2', '6.3']
const sides = [
  { key: 'top', label: 'Arriba' },
  { key: 'right', label: 'Derecha' },
  { key: 'bottom', label: 'Abajo' },
  { key: 'left', label: 'Izquierda' },
] as const
const containerOptions = [
  { value: 'mkv', label: 'MKV', name: 'Matroska' },
  { value: 'mp4', label: 'MP4', name: 'MPEG-4' },
  { value: 'webm', label: 'WebM', name: 'Video web' },
] as const
const strengthOptions = [
  { value: 'off', label: 'Desactivado' },
  { value: 'ultralight', label: 'Muy ligero' },
  { value: 'light', label: 'Ligero' },
  { value: 'medium', label: 'Medio' },
  { value: 'strong', label: 'Fuerte' },
  { value: 'stronger', label: 'Más fuerte' },
  { value: 'verystrong', label: 'Muy fuerte' },
  { value: 'custom', label: 'Personalizado' },
] as const
const colorOptions = [
  { value: 'bt709', label: 'BT.709' },
  { value: 'bt2020', label: 'BT.2020' },
  { value: 'smpte170m', label: 'SMPTE 170M' },
  { value: 'bt470bg', label: 'BT.470 BG' },
] as const
const audioCodecs: { value: AudioCodec; label: string }[] = [
  { value: 'copy', label: 'Copiar original' },
  { value: 'aac', label: 'AAC' },
  { value: 'ac3', label: 'Dolby Digital (AC-3)' },
  { value: 'eac3', label: 'Dolby Digital Plus (E-AC-3)' },
  { value: 'truehd', label: 'Dolby TrueHD' },
  { value: 'mp3', label: 'MP3' },
  { value: 'opus', label: 'Opus' },
  { value: 'vorbis', label: 'Vorbis' },
  { value: 'flac16', label: 'FLAC (16 bits)' },
  { value: 'flac24', label: 'FLAC (24 bits)' },
  { value: 'alac16', label: 'ALAC (16 bits)' },
  { value: 'alac24', label: 'ALAC (24 bits)' },
  { value: 'pcm16', label: 'PCM (16 bits)' },
  { value: 'pcm24', label: 'PCM (24 bits)' },
]
const copyTypes: { value: Exclude<CopyType, 'auto'>; label: string }[] = [
  { value: 'aac', label: 'AAC' },
  { value: 'ac3', label: 'AC-3' },
  { value: 'eac3', label: 'E-AC-3' },
  { value: 'truehd', label: 'TrueHD' },
  { value: 'dts', label: 'DTS' },
  { value: 'dtshd', label: 'DTS-HD' },
  { value: 'mp2', label: 'MP2' },
  { value: 'mp3', label: 'MP3' },
  { value: 'opus', label: 'Opus' },
  { value: 'vorbis', label: 'Vorbis' },
  { value: 'flac', label: 'FLAC' },
  { value: 'alac', label: 'ALAC' },
  { value: 'pcm', label: 'PCM' },
]
const sampleRates = [8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000, 88200, 96000, 176400, 192000]
const fpsOptions = computed(() => {
  const selected = settings.value.video.fps
  if (selected === 'source' || frameRates.includes(selected)) return frameRates
  return [...frameRates, selected]
})
const crfTunes = ['ssim', 'ms-ssim']
const tuneChoices = computed(() => tuneOptions.filter(option => {
  if (option.value === 'auto') return true
  if (settings.value.video.mode !== 'crf' && crfTunes.includes(option.value)) return false
  return !props.supportedTunes || props.supportedTunes.includes(option.value)
}))
const sourceChoices = computed(() => {
  const streams = props.audioTracks ?? []
  const savedTrack = Math.max(-1, ...settings.value.audio.tracks.map(track => typeof track.source === 'number' ? track.source : -1))
  return Array.from({ length: Math.max(streams.length, savedTrack + 1) }, (_, index) => {
    const stream = streams[index]
    const details = stream ? [
      stream.title,
      stream.language === 'und' ? '' : stream.language,
      stream.codec?.toUpperCase(),
      stream.channels === 1 ? t('1 canal') : stream.channels ? t('{channels} canales', { channels: stream.channels }) : '',
    ].filter(Boolean).join(' · ') : ''
    const number = index + 1
    return { value: index, label: details ? t('Pista {number} · {details}', { number, details }) : t('Pista {number}', { number }) }
  })
})

const selectedTab = ref<Tab>('video')
const activeTab = computed(() => tabs.find(tab => tab.id === selectedTab.value)!)
const form = ref<HTMLFormElement>()
const body = ref<HTMLElement>()
const issues = ref('')
const numberFormat = computed(() => new Intl.NumberFormat(locale.value, { maximumFractionDigits: 3 }))
const wholeSize = { min: 64, max: 8192, step: 2 }
const marginSize = { min: 0, max: 8192, step: 1 }
const evenMargin = { ...marginSize, step: 2 }
const targetWidth = computed(() => settings.value.picture.sizeMode !== 'source' || ['fill', 'width'].includes(settings.value.picture.paddingMode))
const targetHeight = computed(() => settings.value.picture.sizeMode !== 'source' || ['fill', 'height'].includes(settings.value.picture.paddingMode))
const levelsForDisplay = computed(() => props.supportedLevels ?? levels)
const isBitrateAudio = (codec: AudioCodec) => !['copy', 'truehd', 'flac16', 'flac24', 'alac16', 'alac24', 'pcm16', 'pcm24'].includes(codec)
const isAudioSupported = (codec: AudioCodec | 'none') => {
  const { format } = settings.value.container
  return codec === 'none' || codec === 'copy' || encodedFormats[format].includes(codec)
}
const isCopySupported = (codec: CopyType) => {
  const { format } = settings.value.container
  return codec === 'auto' || copiedFormats[format].includes(codec)
}
const needsAudioReview = computed(() => {
  const { tracks, fallback } = settings.value.audio
  return tracks.some(track => !isAudioSupported(track.codec)) ||
    tracks.some(track => track.codec === 'copy') && !isAudioSupported(fallback)
})

function chooseTab(tab: Tab) {
  selectedTab.value = tab
  issues.value = ''
  nextTick(() => body.value?.scrollTo(0, 0))
}

function navigateTabs(event: KeyboardEvent, active: Tab) {
  const current = tabs.findIndex(tab => tab.id === active)
  const movement: Record<string, number> = {
    ArrowUp: (current + tabs.length - 1) % tabs.length,
    ArrowLeft: (current + tabs.length - 1) % tabs.length,
    ArrowDown: (current + 1) % tabs.length,
    ArrowRight: (current + 1) % tabs.length,
    Home: 0,
    End: tabs.length - 1,
  }
  const next = movement[event.key]
  if (next === undefined) return
  event.preventDefault()
  chooseTab(tabs[next]!.id)
  nextTick(() => form.value?.querySelector<HTMLElement>('#av1-tab-' + tabs[next]!.id)?.focus())
}

function chooseMode(mode: Av1Settings['video']['mode']) {
  const video = settings.value.video
  video.mode = mode
  if (mode === 'crf') video.twoPass = false
  else if (crfTunes.includes(video.tune)) video.tune = 'auto'
}

function range(value: number, min: number, max: number, integer = true) {
  return Number.isFinite(value) && (!integer || Number.isInteger(value)) && min <= value && value <= max
}

function problem(): { tab: Tab; message: string } | undefined {
  const { video, picture, filters, audio } = settings.value
  if (!range(video.preset, 0, 13) ||
      video.mode === 'crf' && (!range(video.crf, 1, 63, false) || !Number.isInteger(video.crf * 4)) ||
      video.mode === 'bitrate' && !range(video.bitrate, 1, 100000) ||
      video.mode === 'size' && !range(video.size, 0.1, 100000, false)) {
    return { tab: 'video', message: t('Revisa los valores de calidad, velocidad y control de tasa.') }
  }
  if (video.mode !== 'crf' && video.twoPass && props.twoPassSupported === false) {
    return { tab: 'video', message: t('Desactiva la codificación en dos pasadas para continuar.') }
  }
  if (!tuneChoices.value.some(option => option.value === video.tune)) {
    return { tab: 'video', message: t('Elige un ajuste de optimización disponible.') }
  }
  if (video.level !== 'auto' && !levelsForDisplay.value.includes(video.level)) {
    return { tab: 'video', message: t('Elige un nivel disponible.') }
  }
  const invalidWidth = targetWidth.value && !validDimension(picture.width)
  const invalidHeight = targetHeight.value && !validDimension(picture.height)
  if (invalidWidth || invalidHeight) {
    return { tab: 'picture', message: t('Usa dimensiones pares de 64 a 8192 píxeles.') }
  }
  if (picture.cropMode === 'manual' && Object.values(picture.crop).some(value => !range(value, marginSize.min, marginSize.max))) {
    return { tab: 'picture', message: t('Usa valores de recorte enteros de 0 a 8192 píxeles.') }
  }
  if (picture.paddingMode === 'manual' && Object.values(picture.padding).some(value => !range(value, evenMargin.min, evenMargin.max) || value % evenMargin.step)) {
    return { tab: 'picture', message: t('Usa valores de relleno pares de 0 a 8192 píxeles.') }
  }
  if (picture.paddingMode !== 'none' && !/^#[\da-f]{6}$/i.test(picture.paddingColor.trim())) {
    return { tab: 'picture', message: t('Introduce un color de relleno de seis dígitos, como #000000.') }
  }
  if (filters.detelecine === 'custom' && !/^(?=[0-3]*[23])[0-3]+$/.test(filters.detelecinePattern)) {
    return { tab: 'filters', message: t('El patrón de detelecinado necesita dígitos del 0 al 3 y al menos un 2 o un 3.') }
  }
  if (filters.denoise !== 'off' && !range(filters.denoiseStrength, filters.denoise === 'nlmeans' ? 1 : 0, 30, false) ||
      filters.sharpen !== 'off' && !range(filters.sharpenStrength, 0, 100, false) ||
      filters.chroma === 'custom' && !range(filters.chromaStrength, 0, 100, false) ||
      filters.deblock === 'custom' && !range(filters.deblockStrength, 0, 100, false)) {
    return { tab: 'filters', message: t('Revisa los valores de intensidad de los filtros activos.') }
  }
  if (needsAudioReview.value) {
    return { tab: 'audio', message: t('Elige códecs de audio compatibles con el contenedor de salida.') }
  }
  if (audio.tracks.some(track => track.codec !== 'copy' &&
    (isBitrateAudio(track.codec) && !range(track.bitrate, 8, 1024) || !range(track.gain, -20, 20, false)))) {
    return { tab: 'audio', message: t('Revisa el bitrate y la ganancia de las pistas de salida.') }
  }
  if (audio.tracks.some(track => (track.drc !== 0 && !range(track.drc, 1, 4, false)) ||
    (track.normalizeLufs !== null && !range(track.normalizeLufs, -24, -12, false)))) {
    return { tab: 'audio', message: t('Revisa el rango dinámico y el objetivo de sonoridad.') }
  }
}

function validDimension(value: number) {
  return range(value, wholeSize.min, wholeSize.max) && value % wholeSize.step === 0
}

async function applySettings() {
  const error = problem()
  if (error) {
    chooseTab(error.tab)
    issues.value = error.message
    await nextTick()
    form.value?.querySelector<HTMLElement>('[role="alert"]')?.focus()
    return
  }
  const { picture } = settings.value
  if (!validDimension(picture.width) || !validDimension(picture.height)) {
    const defaults = createAv1Settings().picture
    if (!validDimension(picture.width)) picture.width = defaults.width
    if (!validDimension(picture.height)) picture.height = defaults.height
  }
  emit('apply')
}

function resetSettings() {
  issues.value = ''
  emit('reset')
}

function addTrack() {
  const track = createAudioTrack()
  if (settings.value.container.format === 'webm') track.codec = 'opus'
  settings.value.audio.tracks.push(track)
  nextTick(() => body.value?.querySelector<HTMLElement>('.av1-track:last-child select')?.focus())
}

function removeTrack(index: number) {
  settings.value.audio.tracks.splice(index, 1)
  nextTick(() => body.value?.querySelector<HTMLElement>('.av1-add-track')?.focus())
}
</script>

<template>
  <form ref="form" class="av1-settings" novalidate @submit.prevent="applySettings">
    <header class="av1-header">
      <div class="av1-heading-icon"><SlidersHorizontal :size="22" :stroke-width="1.85" /></div>
      <div class="av1-heading">
        <h2 id="av1-settings-title">{{ t('Ajustes avanzados') }}</h2>
      </div>
      <span class="av1-codec">AV1</span>
      <button type="button" class="av1-icon-button" :aria-label="t('Cerrar ajustes avanzados')" :title="t('Cerrar')" @click="emit('close')">
        <X :size="20" />
      </button>
    </header>

    <div class="av1-main">
      <nav class="av1-tabs" role="tablist" :aria-label="t('Ajustes de codificación')">
        <button
          v-for="tab in tabs" :id="'av1-tab-' + tab.id" :key="tab.id" type="button"
          role="tab" class="av1-tab" :aria-selected="selectedTab === tab.id"
          :aria-controls="'av1-panel-' + tab.id" :tabindex="selectedTab === tab.id ? 0 : -1"
          @click="chooseTab(tab.id)" @keydown="navigateTabs($event, tab.id)"
        >
          <component :is="tab.icon" :size="18" :stroke-width="1.85" />
          <span>{{ t(tab.label) }}</span>
        </button>
      </nav>

      <section
        :id="'av1-panel-' + selectedTab" :aria-labelledby="'av1-tab-' + selectedTab"
        ref="body" class="av1-body" role="tabpanel"
      >
        <header class="av1-panel-heading">
          <component :is="activeTab.icon" :size="21" :stroke-width="1.8" />
          <h3>{{ t(activeTab.label) }}</h3>
          <button type="button" class="av1-preview-btn" :disabled="!canPreview || previewPending" :title="canPreview ? t('Generar un fotograma con el tamaño y los filtros actuales') : t('Añade un video para generar la vista previa')" @click="emit('preview')">
            <Image :size="16" /> {{ previewPending ? t('Generando…') : t('Vista previa') }}
          </button>
          <button v-if="canSample" type="button" class="av1-preview-btn av1-sample-btn" @click="emit('sample')">
            {{ t('Muestra codificada') }}
          </button>
        </header>

        <div v-if="issues" class="av1-issue" role="alert" tabindex="-1">{{ issues }}</div>
        <div v-if="previewPending || previewImage || previewError" class="av1-preview" aria-live="polite">
          <div class="av1-preview-meta">
            <span>{{ previewSourceName || t('Fotograma de vista previa') }}</span>
            <button type="button" class="av1-icon-button" :aria-label="t('Ocultar vista previa')" :title="t('Ocultar vista previa')" @click="emit('clearPreview')"><X :size="15" /></button>
          </div>
          <p v-if="previewPending">{{ t('Generando un fotograma…') }}</p>
          <p v-else-if="previewError" class="av1-preview-error">{{ previewError }}</p>
          <img v-else-if="previewImage" :src="previewImage" :alt="t('Vista previa de tamaño y filtros')">
        </div>

        <template v-if="selectedTab === 'video'">
          <fieldset class="av1-group">
            <legend>{{ t('Control de tasa') }}</legend>
            <div class="av1-segment" role="group" :aria-label="t('Modo de control de tasa')">
              <button
                v-for="mode in modes" :key="mode.value" type="button"
                :aria-pressed="settings.video.mode === mode.value" @click="chooseMode(mode.value)"
              >
                {{ t(mode.label) }}
              </button>
            </div>
            <div v-if="settings.video.mode === 'crf'" class="av1-slider-line">
              <div class="av1-field av1-range">
                <label for="av1-crf">{{ t('Calidad constante (CRF)') }}</label>
                <input id="av1-crf" v-model.number="settings.video.crf" type="range" min="1" max="63" step="0.25" :style="{ '--range-fill': (settings.video.crf - 1) / 62 * 100 + '%' }">
                <div class="av1-range-hints"><span>{{ t('Más calidad') }}</span><span>{{ t('Menor tamaño') }}</span></div>
              </div>
              <label class="av1-field av1-value-field">
                <span>CRF</span><input v-model.number="settings.video.crf" type="number" min="1" max="63" step="0.25" required>
              </label>
            </div>
            <div v-else class="av1-grid">
              <label v-if="settings.video.mode === 'bitrate'" class="av1-field">
                <span>{{ t('Bitrate de video (kb/s)') }}</span><input v-model.number="settings.video.bitrate" type="number" min="1" max="100000" step="1" required>
              </label>
              <label v-else class="av1-field">
                <span>{{ t('Tamaño objetivo aprox. (MB)') }}</span><input v-model.number="settings.video.size" type="number" min="0.1" max="100000" step="0.1" required>
              </label>
              <label class="av1-check av1-check-aligned">
                <input v-model="settings.video.twoPass" type="checkbox" :disabled="twoPassSupported === false && !settings.video.twoPass">
                <span>{{ t('Codificación en dos pasadas') }}</span>
              </label>
              <small v-if="twoPassSupported === false" class="av1-help av1-wide">{{ t('Usa una sola pasada en este equipo.') }}</small>
            </div>
          </fieldset>

          <fieldset class="av1-group">
            <legend>{{ t('Codificador') }}</legend>
            <div class="av1-slider-line">
              <div class="av1-field av1-range">
                <label for="av1-preset-speed">{{ t('Velocidad del preset') }}</label>
                <input id="av1-preset-speed" v-model.number="settings.video.preset" type="range" min="0" max="13" step="1" :style="{ '--range-fill': settings.video.preset / 13 * 100 + '%' }">
                <div class="av1-range-hints"><span>{{ t('Más lento') }}</span><span>{{ t('Más rápido') }}</span></div>
              </div>
              <label class="av1-field av1-value-field">
                <span>Preset</span><input v-model.number="settings.video.preset" type="number" min="0" max="13" step="1" required>
                <small v-if="settings.video.preset > 11 && !/(?:^|:)\s*rtc\s*=\s*1\s*(?::|$)/.test(settings.video.params)">{{ t('En modo normal, los presets 12 y 13 se ejecutan como 11.') }}</small>
              </label>
            </div>
            <div class="av1-grid av1-grid-three">
              <label class="av1-field">
                <span>{{ t('Profundidad de color') }}</span>
                <select v-model="settings.video.bitDepth"><option :value="8">{{ t('8 bits') }}</option><option :value="10">{{ t('10 bits') }}</option></select>
              </label>
              <label class="av1-field">
                <span>{{ t('Optimización') }}</span>
                <select v-model="settings.video.tune">
                  <option v-if="!tuneChoices.some(option => option.value === settings.video.tune)" :value="settings.video.tune" disabled>{{ t('Opción no disponible') }}</option>
                  <option v-for="option in tuneChoices" :key="option.value" :value="option.value">{{ t(option.label) }}</option>
                </select>
              </label>
              <label class="av1-field">
                <span>{{ t('Perfil') }}</span><select v-model="settings.video.profile"><option value="auto">{{ t('Automático') }}</option><option value="main">Main</option></select>
              </label>
              <label class="av1-field">
                <span>{{ t('Nivel') }}</span>
                <select v-model="settings.video.level">
                  <option value="auto">{{ t('Automático') }}</option>
                  <option v-if="settings.video.level !== 'auto' && !levelsForDisplay.includes(settings.video.level)" :value="settings.video.level" disabled>{{ settings.video.level }} {{ t('no disponible') }}</option>
                  <option v-for="level in levelsForDisplay" :key="level" :value="level">{{ level }}</option>
                </select>
              </label>
              <label class="av1-field">
                <span>{{ t('Fotogramas por segundo') }}</span>
                <select v-model="settings.video.fps">
                  <option value="source">{{ t('Como la fuente') }}</option><option v-for="rate in fpsOptions" :key="rate" :value="rate">{{ rate }} fps</option>
                </select>
              </label>
              <label class="av1-field">
                <span>{{ t('Modo de fotogramas') }}</span>
                <select v-model="settings.video.fpsMode"><option value="vfr">Variable (VFR)</option><option value="cfr">{{ t('Constante (CFR)') }}</option></select>
              </label>
            </div>
            <label class="av1-check"><input v-model="settings.video.fastDecode" type="checkbox"> <span>{{ t('Priorizar decodificación rápida') }}</span></label>
            <label class="av1-field">
              <span>{{ t('Parámetros adicionales del codificador') }}</span>
              <input v-model.trim="settings.video.params" type="text" maxlength="2000" spellcheck="false" placeholder="film-grain=8:film-grain-denoise=0">
              <small class="av1-help">{{ t('Usa pares clave=valor separados por dos puntos.') }}</small>
            </label>
          </fieldset>
        </template>

        <template v-else-if="selectedTab === 'container'">
          <fieldset class="av1-group">
            <legend>{{ t('Formato de archivo') }}</legend>
            <div class="av1-format-options" role="group" :aria-label="t('Contenedor de salida')">
              <button
                v-for="option in containerOptions" :key="option.value" type="button"
                class="av1-format" :aria-pressed="settings.container.format === option.value"
                @click="settings.container.format = option.value"
              >
                <Box :size="20" :stroke-width="1.75" />
                <strong>{{ option.label }}</strong>
                <span>{{ t(option.name) }}</span>
              </button>
            </div>
            <p v-if="needsAudioReview" class="av1-help">{{ t('El contenedor seleccionado requiere revisar los') }} <button type="button" class="av1-text-button" @click="chooseTab('audio')">{{ t('códecs de audio') }}</button>.</p>
          </fieldset>
          <fieldset class="av1-group">
            <legend>{{ t('Opciones del contenedor') }}</legend>
            <label class="av1-choice">
              <input v-model="settings.container.chapters" type="checkbox">
              <span><strong>{{ t('Conservar capítulos') }}</strong></span>
            </label>
            <label class="av1-choice" :class="{ 'av1-choice-disabled': settings.container.format !== 'mp4' }">
              <input v-model="settings.container.fastStart" type="checkbox" :disabled="settings.container.format !== 'mp4'">
              <span><strong>{{ t('Inicio rápido') }}</strong><small>{{ t('Permite iniciar antes la reproducción de un MP4 en la web.') }}</small></span>
            </label>
          </fieldset>
        </template>

        <template v-else-if="selectedTab === 'picture'">
          <fieldset class="av1-group">
            <legend>{{ t('Orientación y recorte') }}</legend>
            <div class="av1-grid">
              <label class="av1-field">
                <span>{{ t('Rotación') }}</span>
                <select v-model="settings.picture.rotation">
                  <option :value="0">{{ t('Sin rotación') }}</option><option :value="90">{{ t('90° a la derecha') }}</option><option :value="-90">{{ t('90° a la izquierda') }}</option><option :value="180">180°</option>
                </select>
              </label>
              <label class="av1-field">
                <span>{{ t('Recorte') }}</span>
                <select v-model="settings.picture.cropMode">
                  <option value="none">{{ t('Sin recorte') }}</option><option value="auto">{{ t('Automático') }}</option><option value="conservative">{{ t('Conservador') }}</option><option value="manual">Manual</option>
                </select>
              </label>
              <label class="av1-check"><input v-model="settings.picture.flipH" type="checkbox"> <span>{{ t('Voltear horizontalmente') }}</span></label>
              <label class="av1-check"><input v-model="settings.picture.flipV" type="checkbox"> <span>{{ t('Voltear verticalmente') }}</span></label>
            </div>
            <div v-if="settings.picture.cropMode === 'manual'" class="av1-grid av1-grid-four">
              <label v-for="side in sides" :key="side.key" class="av1-field">
                <span>{{ t(side.label) }} (px)</span><input v-model.number="settings.picture.crop[side.key]" type="number" v-bind="marginSize" required>
              </label>
            </div>
          </fieldset>

          <fieldset class="av1-group">
            <legend>{{ t('Dimensiones de salida') }}</legend>
            <div class="av1-grid">
              <label class="av1-field">
                <span>{{ t('Tamaño') }}</span>
                <select v-model="settings.picture.sizeMode">
                  <option value="source">{{ t('Como la fuente') }}</option><option value="fit">{{ t('Ajustar dentro de un límite') }}</option><option value="manual">Manual</option>
                </select>
              </label>
              <label class="av1-field">
                <span>{{ t('Ampliación') }}</span>
                <select v-model="settings.picture.scaling" :disabled="settings.picture.sizeMode === 'source'">
                  <option value="down">{{ t('Solo reducir') }}</option><option value="any">{{ t('Permitir ampliar') }}</option><option value="2x">{{ t('Hasta 2×') }}</option><option value="3x">{{ t('Hasta 3×') }}</option><option value="4x">{{ t('Hasta 4×') }}</option>
                </select>
              </label>
              <label v-if="targetWidth" class="av1-field">
                <span>{{ settings.picture.sizeMode === 'source' ? t('Ancho del marco (px)') : t('Ancho (px)') }}</span><input v-model.number="settings.picture.width" type="number" v-bind="wholeSize" required>
              </label>
              <label v-if="targetHeight" class="av1-field">
                <span>{{ settings.picture.sizeMode === 'source' ? t('Alto del marco (px)') : t('Alto (px)') }}</span><input v-model.number="settings.picture.height" type="number" v-bind="wholeSize" required>
              </label>
            </div>
            <label class="av1-check">
              <input v-model="settings.picture.anamorphic" type="checkbox"><span>{{ t('Conservar proporción anamórfica') }}</span>
            </label>
          </fieldset>

          <fieldset class="av1-group">
            <legend>{{ t('Relleno') }}</legend>
            <div class="av1-grid">
              <label class="av1-field">
                <span>{{ t('Modo de relleno') }}</span>
                <select v-model="settings.picture.paddingMode">
                  <option value="none">{{ t('Sin relleno') }}</option><option value="fill">{{ t('Ajustar al marco') }}</option><option value="width">{{ t('Completar el ancho') }}</option><option value="height">{{ t('Completar el alto') }}</option><option value="manual">Manual</option>
                </select>
              </label>
              <label v-if="settings.picture.paddingMode !== 'none'" class="av1-field">
                <span>Color</span>
                <input v-model="settings.picture.paddingColor" type="color">
              </label>
            </div>
            <div v-if="settings.picture.paddingMode === 'manual'" class="av1-grid av1-grid-four">
              <label v-for="side in sides" :key="side.key" class="av1-field">
                <span>{{ t(side.label) }} (px)</span><input v-model.number="settings.picture.padding[side.key]" type="number" v-bind="evenMargin" required>
              </label>
            </div>
          </fieldset>
        </template>

        <template v-else-if="selectedTab === 'filters'">
          <fieldset class="av1-group">
            <legend>{{ t('Cadencia y movimiento') }}</legend>
            <div class="av1-grid">
              <label class="av1-field">
                <span>{{ t('Detelecinado') }}</span>
                <select v-model="settings.filters.detelecine">
                  <option value="off">{{ t('Desactivado') }}</option><option value="default">{{ t('Predeterminado') }}</option><option value="custom">{{ t('Personalizado') }}</option>
                </select>
              </label>
              <label v-if="settings.filters.detelecine === 'custom'" class="av1-field">
                <span>{{ t('Patrón') }}</span><input v-model.trim="settings.filters.detelecinePattern" type="text" maxlength="32" placeholder="23" inputmode="numeric" required>
              </label>
              <label class="av1-field">
                <span>{{ t('Desentrelazado') }}</span>
                <select v-model="settings.filters.deinterlace">
                  <option value="off">{{ t('Desactivado') }}</option><option value="yadif">YADIF</option><option value="bwdif">BWDIF</option><option value="decomb">{{ t('Adaptativo (BWDIF)') }}</option>
                </select>
              </label>
            </div>
          </fieldset>

          <fieldset class="av1-group">
            <legend>{{ t('Ruido, nitidez y color') }}</legend>
            <div class="av1-filter-row">
              <label class="av1-field">
                <span>{{ t('Reducción de ruido') }}</span>
                <select v-model="settings.filters.denoise">
                  <option value="off">{{ t('Desactivada') }}</option><option value="hqdn3d">HQDN3D</option><option value="nlmeans">NLMeans</option>
                </select>
              </label>
              <label v-if="settings.filters.denoise !== 'off'" class="av1-field">
                <span>{{ t('Intensidad') }}</span><input v-model.number="settings.filters.denoiseStrength" type="number" :min="settings.filters.denoise === 'nlmeans' ? 1 : 0" max="30" step="0.1" required>
              </label>
            </div>
            <div class="av1-filter-row">
              <label class="av1-field">
                <span>{{ t('Suavizado de croma') }}</span>
                <select v-model="settings.filters.chroma">
                  <option v-for="option in strengthOptions" :key="option.value" :value="option.value">{{ t(option.label) }}</option>
                </select>
              </label>
              <label v-if="settings.filters.chroma === 'custom'" class="av1-field">
                <span>{{ t('Intensidad de croma') }}</span><input v-model.number="settings.filters.chromaStrength" type="number" min="0" max="100" step="0.1" required>
              </label>
            </div>
            <div class="av1-filter-row">
              <label class="av1-field">
                <span>{{ t('Enfoque') }}</span>
                <select v-model="settings.filters.sharpen">
                  <option value="off">{{ t('Desactivado') }}</option><option value="unsharp">{{ t('Máscara de enfoque') }}</option><option value="lapsharp">{{ t('Laplaciano') }}</option>
                </select>
              </label>
              <label v-if="settings.filters.sharpen !== 'off'" class="av1-field">
                <span>{{ t('Intensidad del enfoque') }}</span><input v-model.number="settings.filters.sharpenStrength" type="number" min="0" max="100" step="0.1" required>
              </label>
            </div>
            <div class="av1-filter-row">
              <label class="av1-field">
                <span>{{ t('Corrección de bloques') }}</span>
                <select v-model="settings.filters.deblock">
                  <option v-for="option in strengthOptions" :key="option.value" :value="option.value">{{ t(option.label) }}</option>
                </select>
              </label>
              <label v-if="settings.filters.deblock === 'custom'" class="av1-field">
                <span>{{ t('Intensidad de corrección') }}</span><input v-model.number="settings.filters.deblockStrength" type="number" min="0" max="100" step="0.1" required>
              </label>
            </div>
            <div class="av1-filter-row">
              <label class="av1-field">
                <span>{{ t('Espacio de color') }}</span>
                <select v-model="settings.filters.color">
                  <option value="off">{{ t('Como la fuente') }}</option>
                  <option v-for="option in colorOptions" :key="option.value" :value="option.value">{{ option.label }}</option>
                  <option value="custom">{{ t('Elegir explícitamente') }}</option>
                </select>
              </label>
              <label v-if="settings.filters.color === 'custom'" class="av1-field">
                <span>{{ t('Espacio elegido') }}</span>
                <select v-model="settings.filters.colorCustom">
                  <option v-for="option in colorOptions" :key="option.value" :value="option.value">{{ option.label }}</option>
                </select>
              </label>
              <label class="av1-check"><input v-model="settings.filters.grayscale" type="checkbox"> <span>{{ t('Escala de grises') }}</span></label>
            </div>
          </fieldset>
        </template>

        <template v-else>
          <fieldset class="av1-group">
            <legend>{{ t('Pistas de salida') }}</legend>
            <p v-if="!settings.audio.tracks.length" class="av1-empty">
              {{ audioMode === 'rules' || audioMode === 'none'
                ? t('Este perfil exportará el video sin audio.')
                : t('La selección del perfil usará copia automática y su códec alternativo.') }}
            </p>
            <div v-else class="av1-track-list">
              <section v-for="(track, index) in settings.audio.tracks" :key="index" class="av1-track">
                <header class="av1-track-header">
                  <span><span class="av1-track-number">{{ index + 1 }}</span> {{ t('Pista de salida') }}</span>
                  <button type="button" class="av1-icon-button" :aria-label="t('Eliminar pista {number}', { number: index + 1 })" :title="t('Eliminar pista')" @click="removeTrack(index)"><Trash2 :size="16" /></button>
                </header>
                <div class="av1-grid">
                  <label class="av1-field">
                    <span>{{ t('Origen') }}</span>
                    <select v-model="track.source">
                      <option value="all">{{ t('Todas las pistas') }}</option><option value="first">{{ t('Primera pista') }}</option>
                      <option v-for="source in sourceChoices" :key="source.value" :value="source.value">{{ source.label }}</option>
                    </select>
                  </label>
                  <label class="av1-field">
                    <span>{{ t('Códec') }}</span>
                    <select v-model="track.codec">
                      <option v-for="codec in audioCodecs" :key="codec.value" :value="codec.value" :disabled="!isAudioSupported(codec.value)">{{ t(codec.label) }}</option>
                    </select>
                  </label>
                  <label v-if="track.codec === 'copy'" class="av1-field">
                    <span>{{ t('Tipo de copia') }}</span>
                    <select v-model="track.copyType">
                      <option value="auto">{{ t('Automático') }}</option><option v-for="codec in copyTypes" :key="codec.value" :value="codec.value" :disabled="!isCopySupported(codec.value)">{{ codec.label }}</option>
                    </select>
                  </label>
                  <label class="av1-field">
                    <span>{{ t('Nombre de pista') }}</span><input v-model="track.name" type="text" maxlength="100" :placeholder="t('Como la fuente')">
                  </label>
                </div>
                <div v-if="track.codec !== 'copy'" class="av1-grid av1-grid-four">
                  <label v-if="isBitrateAudio(track.codec)" class="av1-field">
                    <span>Bitrate (kb/s)</span><input v-model.number="track.bitrate" type="number" min="8" max="1024" step="1" required>
                  </label>
                  <label class="av1-field">
                    <span>{{ t('Canales') }}</span>
                    <select v-model="track.channels">
                      <option :value="0">{{ t('Original') }}</option><option :value="1">Mono</option><option :value="2">{{ t('Estéreo') }}</option><option :value="6">5.1</option><option :value="8">7.1</option>
                    </select>
                  </label>
                  <label class="av1-field">
                    <span>{{ t('Muestreo') }}</span>
                    <select v-model="track.sampleRate">
                      <option :value="0">{{ t('Original') }}</option>
                      <option v-for="rate in sampleRates" :key="rate" :value="rate">{{ numberFormat.format(rate / 1000) }} kHz</option>
                    </select>
                  </label>
                  <label class="av1-field">
                    <span>{{ t('Ganancia (dB)') }}</span><input v-model.number="track.gain" type="number" min="-20" max="20" step="0.1" required>
                  </label>
                </div>
                <div v-if="track.codec !== 'copy' || settings.audio.fallback !== 'none'" class="av1-grid">
                  <div class="av1-field">
                    <label class="av1-check">
                      <input type="checkbox" :checked="track.drc !== 0" @change="track.drc = ($event.target as HTMLInputElement).checked ? 2 : 0">
                      <span>{{ t('Comprimir rango dinámico (DRC)') }}</span>
                    </label>
                    <label v-if="track.drc !== 0" class="av1-field">
                      <span>{{ t('Relación de compresión') }}</span><input v-model.number="track.drc" type="number" min="1" max="4" step="0.1" required>
                    </label>
                  </div>
                  <div class="av1-field">
                    <label class="av1-check">
                      <input type="checkbox" :checked="track.normalizeLufs !== null" @change="track.normalizeLufs = ($event.target as HTMLInputElement).checked ? -16 : null">
                      <span>{{ t('Normalizar sonoridad') }}</span>
                    </label>
                    <label v-if="track.normalizeLufs !== null" class="av1-field">
                      <span>{{ t('Sonoridad objetivo (LUFS)') }}</span><input v-model.number="track.normalizeLufs" type="number" min="-24" max="-12" step="0.1" required>
                    </label>
                  </div>
                </div>
                <small v-if="track.codec === 'copy' && settings.audio.fallback !== 'none'" class="av1-help">{{ t('El rango dinámico y la sonoridad se ajustan si se recodifica la pista.') }}</small>
              </section>
            </div>
            <button type="button" class="av1-add-track" :disabled="settings.audio.tracks.length >= 32" @click="addTrack"><Plus :size="16" /> {{ t('Añadir pista') }}</button>
          </fieldset>
          <fieldset class="av1-group">
            <legend>{{ t('Copia y compatibilidad') }}</legend>
            <div class="av1-field">
              <span id="av1-copy-label">{{ t('Códecs permitidos para copia automática') }}</span>
              <div class="av1-copy-types" role="group" aria-labelledby="av1-copy-label">
                <label v-for="codec in copyTypes" :key="codec.value">
                  <input v-model="settings.audio.copyAllow" type="checkbox" :value="codec.value" :disabled="!isCopySupported(codec.value)">
                  <span>{{ codec.label }}</span>
                </label>
              </div>
            </div>
            <label class="av1-field">
              <span>{{ t('Códec alternativo') }}</span>
              <select v-model="settings.audio.fallback">
                <option value="none">{{ t('Omitir pista') }}</option>
                <option v-for="codec in audioCodecs.filter(item => item.value !== 'copy')" :key="codec.value" :value="codec.value" :disabled="!isAudioSupported(codec.value)">{{ t(codec.label) }}</option>
              </select>
              <small class="av1-help">{{ t('Se usa cuando la pista no puede copiarse al contenedor elegido.') }}</small>
            </label>
          </fieldset>
        </template>
      </section>
    </div>

    <footer class="av1-footer">
      <button type="button" class="av1-reset" @click="resetSettings"><RotateCcw :size="16" /> {{ t('Restablecer') }}</button>
      <div class="av1-footer-actions">
        <button type="button" class="av1-cancel" @click="emit('close')">{{ t('Cancelar') }}</button>
        <button type="submit" class="av1-apply"><ArrowDownToLine :size="17" /> {{ t('Aplicar ajustes') }}</button>
      </div>
    </footer>
  </form>
</template>

<style scoped>
.av1-settings {
  --av1-surface: var(--paper, #fffefa);
  --av1-panel: var(--nc-surface, #f9f8f3);
  --av1-control: var(--nc-control, #fffefa);
  --av1-text: var(--ink, #202b40);
  --av1-muted: var(--muted, #566378);
  --av1-line: var(--line, #e2dfd5);
  --av1-control-border: light-dark(#89817a, #7484a1);
  --av1-accent: var(--accent-dark, #193f96);
  --av1-tint: var(--accent-tint, #eaf0fc);
  --av1-focus: var(--nc-focus, #2456c4);
  --av1-primary: var(--nc-button, #2456c4);
  --av1-primary-hover: var(--nc-button-hover, #1948ad);
  --av1-danger: light-dark(#8c2f40, #ffd0d5);
  --av1-danger-surface: light-dark(#fff4f5, #432933);
  --av1-danger-border: light-dark(#dca7ae, #9d5c6e);
  display: grid;
  grid-template-rows: auto minmax(0, 1fr) auto;
  width: 100%;
  height: min(740px, calc(100dvh - 54px));
  background: var(--av1-surface);
  color: var(--av1-text);
  font-size: 13px;
}

.av1-settings :is(button, input, select):focus-visible,
.av1-copy-types label:has(input:focus-visible) {
  outline: 2px solid var(--av1-focus);
  outline-offset: 2px;
}

.av1-header,
.av1-footer {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 15px 20px;
}

.av1-header {
  border-bottom: 1px solid var(--av1-line);
}

.av1-heading {
  flex: 1;
  min-width: 0;
}

.av1-heading h2 {
  color: var(--av1-text);
  font-size: clamp(18px, 2.8vw, 23px);
  font-weight: 760;
  letter-spacing: -.05em;
  line-height: 1.15;
}

.av1-heading-icon {
  display: grid;
  place-items: center;
  width: 43px;
  height: 43px;
  border: 1px solid var(--av1-line);
  border-radius: 12px;
  background: var(--av1-tint);
  color: var(--av1-accent);
}

.av1-codec {
  max-width: 220px;
  padding: 5px 8px;
  overflow: hidden;
  border: 1px solid var(--av1-line);
  border-radius: 7px;
  background: var(--av1-tint);
  color: var(--av1-accent);
  font-size: 10px;
  font-weight: 700;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.av1-settings .av1-header :is(.av1-heading-icon, .av1-codec) {
  border-color: var(--av1-line);
}

.av1-icon-button {
  display: grid;
  flex: 0 0 32px;
  place-items: center;
  width: 32px;
  height: 32px;
  padding: 0;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--av1-muted);
}

.av1-icon-button:hover {
  background: var(--av1-tint);
  color: var(--av1-accent);
}

.av1-main {
  display: grid;
  grid-template-columns: 170px minmax(0, 1fr);
  min-height: 0;
}

.av1-tabs {
  display: grid;
  align-content: start;
  gap: 5px;
  padding: 15px 11px;
  border-right: 1px solid var(--av1-line);
  background: var(--av1-panel);
}

.av1-tab {
  display: flex;
  align-items: center;
  gap: 9px;
  min-height: 42px;
  padding: 0 9px;
  border: 1px solid transparent;
  border-radius: 9px;
  background: transparent;
  color: var(--av1-muted);
  font-size: 12px;
  font-weight: 635;
  text-align: left;
  white-space: nowrap;
}

.av1-tab:hover {
  background: var(--av1-tint);
  color: var(--av1-accent);
}

.av1-settings .av1-tabs .av1-tab[aria-selected="true"] {
  border-color: var(--av1-line);
  background: var(--av1-tint);
  color: var(--av1-accent);
}

.av1-body {
  min-width: 0;
  min-height: 0;
  padding: 20px 24px 24px;
  overflow: auto;
  overscroll-behavior: contain;
  scrollbar-gutter: stable;
  scrollbar-width: thin;
  scrollbar-color: var(--av1-control-border) transparent;
}

.av1-panel-heading {
  display: flex;
  align-items: center;
  gap: 9px;
  margin-bottom: 17px;
  color: var(--av1-accent);
}

.av1-panel-heading h3 {
  margin: 0;
  color: var(--av1-text);
  font-size: 19px;
  font-weight: 750;
  letter-spacing: -.045em;
}

.av1-preview-btn,
.av1-text-button {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  background: var(--av1-control);
  color: var(--av1-accent);
  font-weight: 650;
}

.av1-preview-btn {
  min-height: 31px;
  margin-left: auto;
  padding: 0 8px;
  border: 1px solid var(--av1-control-border);
  border-radius: 7px;
  font-size: 10px;
  white-space: nowrap;
}

.av1-settings .av1-preview-btn:not(:disabled):hover {
  background: var(--av1-tint);
  border-color: var(--av1-focus);
  color: var(--av1-accent);
}

.av1-text-button {
  display: inline;
  padding: 0;
  border: 0;
  background: transparent;
  text-decoration: underline;
  text-underline-offset: .15em;
}

.av1-preview {
  display: grid;
  place-items: center;
  margin: 0 0 15px;
  padding: 8px;
  border: 1px solid var(--av1-line);
  border-radius: 9px;
  background: var(--av1-panel);
  color: var(--av1-text);
  font-size: 11px;
  text-align: center;
}

.av1-preview-meta {
  display: flex;
  justify-self: stretch;
  align-items: center;
  justify-content: space-between;
  gap: 7px;
  margin-bottom: 4px;
  font-weight: 650;
  text-align: left;
}

.av1-preview-meta > span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.av1-preview-meta > .av1-icon-button {
  flex-basis: 24px;
  width: 24px;
  height: 24px;
}

.av1-preview img {
  width: auto;
  max-width: 100%;
  max-height: 172px;
  border-radius: 6px;
  object-fit: contain;
}

.av1-preview-error {
  color: var(--av1-danger);
}

.av1-group {
  display: grid;
  gap: 12px;
  min-inline-size: 0;
  margin: 0 0 21px;
  padding: 15px;
  border: 1px solid var(--av1-line);
  border-radius: 11px;
  background: var(--av1-surface);
}

.av1-group:last-child {
  margin-bottom: 0;
}

.av1-group legend {
  padding: 0 5px;
  color: var(--av1-text);
  font-size: 12px;
  font-weight: 750;
}

.av1-grid,
.av1-filter-row {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  align-items: start;
  gap: 11px 12px;
}

.av1-grid-three {
  grid-template-columns: repeat(3, minmax(0, 1fr));
}

.av1-grid-four {
  grid-template-columns: repeat(4, minmax(0, 1fr));
}

.av1-wide {
  grid-column: 1 / -1;
}

.av1-field {
  display: grid;
  gap: 6px;
  min-width: 0;
  color: var(--av1-text);
  font-size: 11px;
  font-weight: 650;
  line-height: 1.35;
}

.av1-field select,
.av1-field input:not([type="range"]) {
  width: 100%;
  min-width: 0;
  height: 35px;
  padding: 0 9px;
  border: 1px solid var(--av1-control-border);
  border-radius: 7px;
  background: var(--av1-control);
  color: var(--av1-text);
  font-size: 12px;
  font-weight: 530;
  text-overflow: ellipsis;
}

.av1-settings .av1-field :is(select, input:not([type="range"])):not(:disabled) {
  border-color: var(--av1-control-border);
}

.av1-settings :is(.av1-preview-btn, .av1-add-track, .av1-field select):disabled {
  border-color: var(--av1-line);
  background: var(--av1-panel);
  color: var(--av1-muted);
  opacity: 1;
}

.av1-field input::placeholder {
  color: var(--av1-muted);
  opacity: 1;
}

.av1-field input[type="color"] {
  padding: 4px 6px;
  cursor: pointer;
}

.av1-help {
  color: var(--av1-muted);
  font-size: 10px;
  font-weight: 500;
  line-height: 1.4;
}

.av1-segment {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 4px;
  padding: 4px;
  border: 1px solid var(--av1-line);
  border-radius: 9px;
  background: var(--av1-panel);
}

.av1-segment button {
  min-height: 31px;
  padding: 4px 5px;
  border: 1px solid transparent;
  border-radius: 6px;
  background: transparent;
  color: var(--av1-muted);
  font-size: 11px;
  font-weight: 630;
}

.av1-settings .av1-segment button[aria-pressed="true"]:not(:disabled) {
  border-color: var(--av1-focus);
  background: var(--av1-tint);
  color: var(--av1-accent);
}

.av1-segment button[aria-pressed="false"]:hover {
  background: var(--av1-tint);
  color: var(--av1-accent);
}

.av1-slider-line {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 70px;
  align-items: start;
  gap: 12px;
}

.av1-range {
  align-content: center;
  min-height: 56px;
}

.av1-range input[type="range"] {
  appearance: none;
  width: 100%;
  height: 6px;
  margin: 5px 0 3px;
  border-radius: 9px;
  background: linear-gradient(to right, var(--av1-accent) 0 var(--range-fill, 50%), var(--av1-control-border) var(--range-fill, 50%) 100%);
  cursor: pointer;
  accent-color: var(--av1-focus);
}

.av1-range input[type="range"]::-webkit-slider-thumb {
  appearance: none;
  width: 15px;
  height: 15px;
  border: 2px solid var(--av1-surface);
  border-radius: 100%;
  background: var(--av1-focus);
  box-shadow: 0 0 0 1px var(--av1-focus);
}

.av1-range-hints {
  display: flex;
  justify-content: space-between;
  gap: 10px;
  color: var(--av1-muted);
  font-size: 10px;
  font-weight: 500;
}

.av1-value-field input {
  font-variant-numeric: tabular-nums;
}

.av1-check {
  display: flex;
  align-items: center;
  gap: 7px;
  min-height: 25px;
  color: var(--av1-text);
  font-size: 11px;
  font-weight: 630;
  line-height: 1.3;
}

.av1-check-aligned {
  align-self: end;
  min-height: 35px;
}

.av1-settings input[type="checkbox"] {
  flex-shrink: 0;
  width: 15px;
  height: 15px;
  margin: 0;
  accent-color: var(--av1-focus);
}

.av1-format-options {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 9px;
}

.av1-format {
  display: grid;
  justify-items: start;
  gap: 4px;
  padding: 12px;
  border: 1px solid var(--av1-control-border);
  border-radius: 9px;
  background: var(--av1-control);
  color: var(--av1-text);
  text-align: left;
}

.av1-settings .av1-format:not(:disabled) {
  border-color: var(--av1-control-border);
}

.av1-settings .av1-format[aria-pressed="true"]:not(:disabled) {
  border-color: var(--av1-focus);
  background: var(--av1-tint);
  color: var(--av1-accent);
}

.av1-format[aria-pressed="false"]:hover {
  color: var(--av1-accent);
}

.av1-format strong {
  font-size: 13px;
}

.av1-format span,
.av1-choice small {
  color: var(--av1-muted);
  font-size: 11px;
}

.av1-choice {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 10px;
  border: 1px solid var(--av1-line);
  border-radius: 8px;
  color: var(--av1-text);
}

.av1-choice > span {
  display: grid;
  gap: 4px;
  font-size: 12px;
}

.av1-choice-disabled {
  background: var(--av1-panel);
  color: var(--av1-muted);
}

.av1-filter-row {
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
}

.av1-filter-row > .av1-check {
  grid-column: 1 / -1;
}

.av1-track-list,
.av1-track {
  display: grid;
  gap: 11px;
}

.av1-track {
  padding: 10px 12px 12px;
  border: 1px solid var(--av1-line);
  border-radius: 8px;
  background: var(--av1-panel);
}

.av1-track-header,
.av1-track-header > span {
  display: flex;
  align-items: center;
  gap: 7px;
  color: var(--av1-text);
  font-size: 11px;
  font-weight: 730;
}

.av1-track-header {
  justify-content: space-between;
}

.av1-track-number {
  display: grid;
  place-items: center;
  min-width: 19px;
  height: 19px;
  padding: 0 3px;
  border-radius: 5px;
  background: var(--av1-tint);
  color: var(--av1-accent);
  font-variant-numeric: tabular-nums;
}

.av1-copy-types {
  display: flex;
  flex-wrap: wrap;
  gap: 7px;
}

.av1-copy-types label {
  display: flex;
  align-items: center;
  gap: 5px;
  min-height: 29px;
  padding: 0 7px;
  border: 1px solid var(--av1-control-border);
  border-radius: 6px;
  background: var(--av1-control);
  color: var(--av1-text);
}

.av1-copy-types label:has(input:checked:not(:disabled)) {
  border-color: var(--av1-focus);
  background: var(--av1-tint);
  color: var(--av1-accent);
}

.av1-copy-types label:has(input:disabled) {
  border-color: var(--av1-line);
  background: var(--av1-panel);
  color: var(--av1-muted);
}

.av1-empty {
  color: var(--av1-muted);
  font-size: 12px;
}

.av1-issue {
  margin-bottom: 12px;
  padding: 8px 10px;
  border: 1px solid var(--av1-danger-border);
  border-radius: 7px;
  background: var(--av1-danger-surface);
  color: var(--av1-danger);
  font-size: 11px;
  line-height: 1.5;
}

.av1-footer {
  justify-content: space-between;
  border-top: 1px solid var(--av1-line);
  background: var(--av1-panel);
}

.av1-footer-actions {
  display: flex;
  gap: 8px;
}

.av1-reset,
.av1-add-track,
.av1-cancel,
.av1-apply {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 36px;
  padding: 0 12px;
  border: 1px solid transparent;
  border-radius: 8px;
  background: transparent;
  font-size: 12px;
  font-weight: 670;
  white-space: nowrap;
}

.av1-reset {
  padding-left: 4px;
  color: var(--av1-muted);
}

.av1-add-track,
.av1-cancel {
  border-color: var(--av1-control-border);
  background: var(--av1-control);
  color: var(--av1-accent);
}

.av1-add-track {
  justify-self: start;
}

.av1-reset:hover,
.av1-add-track:hover:not(:disabled),
.av1-cancel:hover {
  background: var(--av1-tint);
  color: var(--av1-accent);
}

.av1-apply {
  border-color: var(--av1-primary);
  background: var(--av1-primary);
  color: #fff;
}

.av1-apply:hover {
  background: var(--av1-primary-hover);
}

@media (max-width: 680px) {
  .av1-main {
    grid-template-columns: minmax(0, 1fr);
    grid-template-rows: auto minmax(0, 1fr);
  }

  .av1-header,
  .av1-footer {
    padding: 10px 12px;
  }

  .av1-tabs {
    grid-auto-columns: minmax(0, 1fr);
    grid-auto-flow: column;
    gap: 3px;
    padding: 5px 6px;
    border-right: 0;
    border-bottom: 1px solid var(--av1-line);
  }

  .av1-tab {
    flex-direction: column;
    justify-content: center;
    gap: 3px;
    min-height: 47px;
    padding: 4px;
    font-size: 9px;
    text-align: center;
  }

  .av1-tab svg {
    width: 17px;
    height: 17px;
  }

  .av1-body {
    padding: 14px 12px 18px;
  }

  .av1-grid-three,
  .av1-grid-four {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}

@media (max-width: 420px) {
  .av1-codec {
    display: none;
  }

  .av1-heading-icon {
    width: 35px;
    height: 35px;
  }

  .av1-tab {
    font-size: 8.5px;
  }

  .av1-group {
    padding: 11px;
  }

  .av1-reset,
  .av1-cancel,
  .av1-apply {
    gap: 4px;
    padding: 0 7px;
    font-size: 10.5px;
  }
}
</style>
