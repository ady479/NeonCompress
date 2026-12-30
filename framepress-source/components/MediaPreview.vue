<script setup lang="ts">
import { Film, LoaderCircle, Pause, Play, X } from '@lucide/vue'
import type { AudioStream } from '~/shared/av1-settings'
import { formatRemainingTime } from '~/shared/queue-estimate'

export type ClipRequest = { position: number; length: number; audioTrack: number }
export type PreviewPair = {
  original: string
  encoded: string
  position: number
  start: number
  duration: number
  originalAudio: boolean
  encodedAudio: boolean
}

const props = defineProps<{
  mode: 'sample' | 'result'
  sourceName: string
  duration: number
  audioTracks: AudioStream[]
  pair?: PreviewPair
  pending?: boolean
  progress?: number
  error?: string
  canGenerate?: boolean
}>()
const emit = defineEmits<{ close: []; generate: [clip: ClipRequest]; cancel: [] }>()
const { t, locale } = useFramepressLocale()
const decimal = computed(() => new Intl.NumberFormat(locale.value, { maximumFractionDigits: 2 }))
const position = ref<number>(0)
const length = ref(5)
const audioTrack = ref(props.audioTracks.length ? 1 : 0)
const original = ref<HTMLVideoElement>()
const encoded = ref<HTMLVideoElement>()
const audio = ref<'encoded' | 'original' | 'mute'>('mute')
const cursor = ref(0)
const originalLength = ref(0)
const encodedLength = ref(0)
const playing = ref(false)
const starting = ref(false)
const playbackIssue = ref('')
const maxPosition = computed(() => props.duration > 0 ? Math.max(0, Math.floor((props.duration - 0.1) * 10) / 10) : undefined)
const playable = computed(() => Math.min(originalLength.value, encodedLength.value, props.pair?.duration ?? 0))
let frame = 0

watch(() => props.audioTracks.length, count => {
  if (audioTrack.value > count || audioTrack.value === 0 && count) audioTrack.value = count ? 1 : 0
})
watch(() => props.pair, pair => {
  stopPlayback()
  cursor.value = 0
  originalLength.value = 0
  encodedLength.value = 0
  playbackIssue.value = ''
  audio.value = pair?.encodedAudio ? 'encoded' : pair?.originalAudio ? 'original' : 'mute'
})

function trackName(track: AudioStream, index: number) {
  const name = [track.title, track.language?.toUpperCase(), track.codec.toUpperCase()].filter(Boolean).join(' · ')
  return t('Pista {number}', { number: index + 1 }) + (name ? ' · ' + name : '')
}

function generate() {
  if (props.pending || props.canGenerate === false || !Number.isFinite(position.value) || position.value < 0 ||
      maxPosition.value !== undefined && position.value > maxPosition.value) return
  stopPlayback()
  emit('generate', { position: position.value, length: length.value, audioTrack: audioTrack.value })
}

function updateDuration() {
  const originalDuration = original.value?.duration ?? 0
  const encodedDuration = encoded.value?.duration ?? 0
  originalLength.value = Number.isFinite(originalDuration) ? originalDuration : 0
  encodedLength.value = Number.isFinite(encodedDuration) ? encodedDuration : 0
}

function seek(event: Event) {
  const value = Number((event.target as HTMLInputElement).value)
  if (!Number.isFinite(value)) return
  cursor.value = value
  if (original.value) original.value.currentTime = value
  if (encoded.value) encoded.value.currentTime = value
}

function stopPlayback() {
  playing.value = false
  original.value?.pause()
  encoded.value?.pause()
  if (frame) cancelAnimationFrame(frame)
  frame = 0
}

function sync() {
  const primary = encoded.value
  const reference = original.value
  if (!playing.value || !primary || !reference) return
  const referenceTime = primary.currentTime
  cursor.value = Math.min(playable.value, referenceTime)
  if (referenceTime >= playable.value - 0.015 || primary.ended || reference.ended) {
    stopPlayback()
    return
  }
  if (!reference.seeking && Math.abs(reference.currentTime - referenceTime) > 0.1) {
    reference.currentTime = referenceTime
  }
  frame = requestAnimationFrame(sync)
}

async function togglePlayback() {
  if (playing.value) {
    stopPlayback()
    return
  }
  const primary = encoded.value
  const reference = original.value
  if (!primary || !reference || playable.value <= 0 || starting.value) return
  starting.value = true
  const start = cursor.value >= playable.value - 0.08 ? 0 : cursor.value
  cursor.value = primary.currentTime = reference.currentTime = start
  try {
    await Promise.all([primary.play(), reference.play()])
    if (props.pair && primary === encoded.value && reference === original.value) {
      playing.value = true
      frame = requestAnimationFrame(sync)
    }
  } catch {
    stopPlayback()
    playbackIssue.value = t('No se pudieron reproducir ambas vistas.')
  } finally {
    starting.value = false
  }
}

function mediaError() {
  stopPlayback()
  playbackIssue.value = t('No se pudieron reproducir ambas vistas.')
}

onBeforeUnmount(stopPlayback)
</script>

<template>
  <div class="nc-media-preview">
    <header class="nc-media-heading">
      <Film :size="22" aria-hidden="true" />
      <div>
        <h2 id="nc-media-title">{{ mode === 'sample' ? t('Muestra codificada') : t('Comparar original y salida') }}</h2>
        <p>{{ sourceName }}</p>
      </div>
      <button type="button" class="row-action" :aria-label="t('Cerrar')" autofocus @click="emit('close')"><X :size="20" /></button>
    </header>

    <div class="nc-media-body">
      <form class="nc-media-options" @submit.prevent="generate">
        <label>
          <span>{{ t('Posición dentro del tramo (s)') }}</span>
          <input v-model.number="position" type="number" min="0" :max="maxPosition" step="0.1" :disabled="pending" required>
        </label>
        <label>
          <span>{{ t('Duración de la muestra') }}</span>
          <select v-model.number="length" :disabled="pending">
            <option v-for="seconds in [2, 5, 10]" :key="seconds" :value="seconds">{{ t('{time} s', { time: seconds }) }}</option>
          </select>
        </label>
        <label>
          <span>{{ t('Pista de audio') }}</span>
          <select v-model.number="audioTrack" :disabled="pending">
            <option :value="0">{{ t('Sin audio') }}</option>
            <option v-for="(track, index) in audioTracks" :key="track.index" :value="index + 1">{{ trackName(track, index) }}</option>
          </select>
        </label>
        <button v-if="pending" type="button" class="button button-secondary nc-cancel-sample" @click="emit('cancel')">{{ t('Cancelar muestra') }}</button>
        <button v-else type="submit" class="button button-primary nc-generate-sample" :disabled="canGenerate === false">{{ mode === 'sample' ? t('Generar muestra') : t('Preparar comparación') }}</button>
        <input v-if="maxPosition" v-model.number="position" class="nc-sample-position" type="range" min="0" :max="maxPosition" step="0.1" :aria-label="t('Posición dentro del tramo (s)')" :disabled="pending">
      </form>

      <p v-if="pending" class="nc-sample-status" role="status">
        <LoaderCircle :size="16" class="nc-activity" aria-hidden="true" />
        {{ t('Preparando los clips…') }}
        <template v-if="typeof progress === 'number' && progress > 0 && progress < 100">{{ decimal.format(progress) }}%</template>
      </p>
      <p v-if="error || playbackIssue" class="nc-sample-error" role="alert">{{ error || playbackIssue }}</p>

      <template v-if="pair">
        <div class="nc-comparison">
          <figure>
            <figcaption>{{ t('Original') }}</figcaption>
            <video ref="original" :src="pair.original" :muted="audio !== 'original'" preload="metadata" playsinline
              :aria-label="t('Original')" @loadedmetadata="updateDuration" @ended="stopPlayback" @error="mediaError" />
          </figure>
          <figure>
            <figcaption>{{ mode === 'sample' ? t('Muestra codificada') : t('Resultado') }}</figcaption>
            <video ref="encoded" :src="pair.encoded" :muted="audio !== 'encoded'" preload="metadata" playsinline
              :aria-label="mode === 'sample' ? t('Muestra codificada') : t('Resultado')" @loadedmetadata="updateDuration" @ended="stopPlayback" @error="mediaError" />
          </figure>
        </div>
        <div class="nc-comparison-controls">
          <button type="button" class="button button-secondary nc-compare-play" :disabled="playable <= 0 || starting" @click="togglePlayback">
            <Pause v-if="playing" :size="15" /><Play v-else :size="15" />
            {{ playing ? t('Pausar reproducción') : t('Reproducir') }}
          </button>
          <input type="range" min="0" :max="playable" step="0.01" :value="cursor" :disabled="playable <= 0"
            :aria-label="t('Posición de reproducción')" @input="seek">
          <span class="nc-comparison-time">{{ formatRemainingTime(Math.floor(cursor)) }} / {{ formatRemainingTime(playable) }}</span>
          <label class="nc-comparison-audio">
            <span>{{ t('Escuchar') }}</span>
            <select v-model="audio">
              <option value="mute">{{ t('Silencio') }}</option>
              <option value="original" :disabled="!pair.originalAudio">{{ t('Original') }}</option>
              <option value="encoded" :disabled="!pair.encodedAudio">{{ mode === 'sample' ? t('Muestra codificada') : t('Resultado') }}</option>
            </select>
          </label>
        </div>
        <p v-if="pair.originalAudio && !pair.encodedAudio" class="nc-comparison-note">{{ t('La pista elegida está disponible solo en el original.') }}</p>
      </template>
      <p class="nc-comparison-note">{{ t('La comparación sincroniza fragmentos de reproducción. El audio de escucha se prepara en estéreo.') }}</p>
      <p class="nc-comparison-note">{{ mode === 'sample' ? t('El original de referencia se reproduce hasta 720p.') : t('Ambos fragmentos de comparación se reproducen hasta 720p.') }}</p>
    </div>
  </div>
</template>

<style scoped>
.nc-media-preview { color: var(--ink); background: var(--paper); }
.nc-media-heading {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  gap: 12px;
  align-items: center;
  padding: 14px 18px;
  border-bottom: 1px solid var(--line);
}
.nc-media-heading > svg { color: var(--accent-dark); }
.nc-media-heading h2 { margin: 0; font-size: 19px; line-height: 1.2; }
.nc-media-heading p { margin: 4px 0 0; color: var(--muted); font-size: 12px; overflow-wrap: anywhere; }
.nc-media-body { display: grid; gap: 12px; padding: 15px 18px 17px; }
.nc-media-options { display: grid; grid-template-columns: minmax(0, .85fr) minmax(0, .75fr) minmax(0, 1.2fr) auto; gap: 8px; align-items: end; }
.nc-media-options label, .nc-comparison-audio { display: grid; gap: 4px; min-width: 0; font-size: 12px; font-weight: 650; }
.nc-media-options :is(input[type="number"], select), .nc-comparison-audio select {
  width: 100%; min-width: 0; min-height: 32px; padding: 5px 7px; color: var(--ink); background: var(--nc-control);
  border: 1px solid var(--line); border-radius: 6px; font: inherit;
}
.nc-media-options .button, .nc-comparison-controls .button { min-height: 32px; }
.nc-sample-position { grid-column: 1 / -1; width: 100%; }
.nc-media-preview input[type="range"] { accent-color: var(--nc-button); min-width: 0; }
.nc-sample-status, .nc-sample-error, .nc-comparison-note { margin: 0; color: var(--muted); font-size: 12px; }
.nc-sample-status { display: flex; align-items: center; gap: 6px; }
.nc-sample-error { color: var(--nc-warning-text); }
.nc-comparison { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
.nc-comparison figure { margin: 0; min-width: 0; }
.nc-comparison figcaption { margin-bottom: 4px; font-size: 12px; font-weight: 680; }
.nc-comparison video { display: block; width: 100%; aspect-ratio: 16 / 9; background: #101216; border: 1px solid var(--line); border-radius: 8px; object-fit: contain; }
.nc-comparison-controls { display: grid; grid-template-columns: auto minmax(0, 1fr) auto auto; align-items: center; gap: 9px; }
.nc-comparison-time { color: var(--muted); font-size: 12px; white-space: nowrap; font-variant-numeric: tabular-nums; }
.nc-comparison-audio { grid-template-columns: auto auto; align-items: center; }
@media (max-width: 620px) {
  .nc-media-options { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .nc-comparison-controls { grid-template-columns: auto minmax(0, 1fr) auto; }
  .nc-comparison-audio { grid-column: 1 / -1; justify-content: start; }
}
</style>
