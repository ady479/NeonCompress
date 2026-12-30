<script setup lang="ts">
import { Clock3, Timer, LoaderCircle, Film, Gauge, Pause, HardDrive, Cpu } from '@lucide/vue'
import { progressLabel, type CompressionProgress } from '~/shared/progress'
import { formatFileSize, knownFileSize } from '~/shared/file-size'
import { formatRemainingTime } from '~/shared/queue-estimate'

const props = defineProps<{
  report?: CompressionProgress
  name: string
  cancelling: boolean
  paused?: boolean
}>()
const { t, locale } = useFramepressLocale()
const number = computed(() => new Intl.NumberFormat(locale.value === 'es' ? 'es-ES' : 'en-US'))
const sizeNumber = computed(() => new Intl.NumberFormat(locale.value, { maximumFractionDigits: 1 }))
function formattedRate(fps?: number | null) {
  if (typeof fps !== 'number' || !Number.isFinite(fps) || fps < 0) return '—'
  const text = fps > 0 && fps < 0.005 ? '<0.01' : fps.toFixed(2)
  return locale.value === 'es' ? text.replace('.', ',') : text
}
const received = ref(performance.now())
const now = ref(received.value)
const isPaused = computed(() => Boolean(props.paused || props.report?.paused))
const elapsedBase = ref(props.report?.elapsedSeconds ?? 0)
watch([() => props.report, isPaused], ([report], [previousReport, wasPaused]) => {
  const stamp = performance.now()
  if (report !== previousReport) elapsedBase.value = report?.elapsedSeconds ?? 0
  else if (!wasPaused) elapsedBase.value += Math.max(0, stamp - received.value) / 1000
  received.value = now.value = stamp
})
const tick = setInterval(() => { now.value = performance.now() }, 1000)
onUnmounted(() => clearInterval(tick))

const percent = computed(() => props.report?.percent ?? 0)
const phase = computed(() => props.report?.phase ?? 'preparing')
const sinceReport = computed(() => Math.max(0, now.value - received.value) / 1000)
const stale = computed(() => (props.report?.etaAge ?? 0) + sinceReport.value >= 8)
const frameRate = computed(() => isPaused.value || stale.value ? '—' : formattedRate(props.report?.encodingFps))
const stalled = computed(() => {
  const report = props.report
  if (!report || isPaused.value || props.cancelling || !['encoding', 'verifying', 'quality'].includes(phase.value)) return
  if (report.stageTotalFrames && (report.stageFrames ?? 0) >= report.stageTotalFrames) return
  const quiet = (report.quietSeconds ?? 0) + sinceReport.value
  if (quiet < 30) return
  const time = formatRemainingTime(Math.floor(quiet))
  return (report.cpuPercent ?? 0) > 0.1 && sinceReport.value < 8
    ? t('Sin nuevos fotogramas durante {time} · CPU activa', { time })
    : t('Sin nuevos fotogramas durante {time} · Comprueba el origen y el destino', { time })
})
const frameRateHint = computed(() => {
  const recent = t('Fotogramas codificados por segundo durante los últimos 8 segundos')
  const average = formattedRate(props.report?.averageFps)
  return average === '—' ? recent : recent + ' · ' + t('Media de la pasada {rate} fps', { rate: average })
})
const elapsed = computed(() => elapsedBase.value + (isPaused.value ? 0 : sinceReport.value))
const remaining = computed(() => {
  const eta = props.report?.totalEtaSeconds ?? props.report?.etaSeconds
  if (!['encoding', 'quality', 'verifying', 'saving'].includes(phase.value) || props.cancelling ||
      props.report?.waitingFor || isPaused.value || stale.value || !eta || !Number.isFinite(eta)) return null
  return eta > sinceReport.value ? Math.ceil(eta - sinceReport.value) : null
})
const status = computed(() => {
  if (props.cancelling) return t('Cancelando…')
  if (props.report?.waitingFor === 'disk') return t('En pausa por espacio en disco')
  if (isPaused.value) return t('Compresión en pausa')
  if (props.report?.waitingFor === 'drive') return t('Esperando a que se libere la unidad de DVD…')
  if (props.report?.waitingFor === 'retry') return t('Reintento en {seconds} s', { seconds: props.report.retryInSeconds ?? 0 })
  if (phase.value === 'preparing') return t('Preparando video…')
  if (phase.value === 'waiting') return t('Esperando recursos…')
  if (phase.value === 'verifying') return t('Verificando la salida…')
  if (phase.value === 'quality') return t('Comparando la calidad…')
  if (phase.value === 'saving') return t('Guardando archivo…')
  if (phase.value === 'done') return t('Comprimido')
  if (props.report?.knownDuration === false) return t('Duración desconocida')
  if (remaining.value === null) return t('Calculando tiempo restante…')
  if (props.report?.totalEtaSeconds) return t('Tiempo hasta guardar el archivo')
  return props.report?.passes === 2 && props.report.pass === 1
    ? t('Tiempo restante de la pasada') : t('Tiempo restante de codificación')
})
</script>

<template>
  <div class="nc-progress-panel">
    <div
      class="video-progress"
      :class="{ 'nc-warming': !isPaused && (!percent || report?.knownDuration === false), 'nc-progress-paused': isPaused }"
      role="progressbar"
      :aria-label="t('Progreso de {name}', { name })"
      aria-valuemin="0"
      aria-valuemax="100"
      :aria-valuenow="report?.knownDuration === false ? undefined : Number(percent.toFixed(2))"
      :aria-valuetext="report?.knownDuration === false || isPaused ? status : progressLabel(percent, locale)"
    >
      <div class="nc-progress-fill" :style="{ width: percent + '%' }" />
    </div>
    <div class="nc-progress-details">
      <span class="nc-eta" :title="report?.lastError || (report?.totalEtaSeconds ? t('Tiempo hasta guardar el archivo') : undefined)">
        <Pause v-if="isPaused" :size="14" aria-hidden="true" />
        <Clock3 v-else-if="remaining !== null" :size="14" aria-hidden="true" />
        <LoaderCircle v-else-if="phase !== 'done'" class="nc-activity" :size="14" aria-hidden="true" />
        {{ status }}
        <strong v-if="remaining !== null">{{ formatRemainingTime(remaining) }}</strong>
      </span>
      <span v-if="phase !== 'waiting'" class="nc-elapsed"><Timer :size="14" aria-hidden="true" />{{ t('Transcurrido') }} {{ formatRemainingTime(Math.floor(elapsed)) }}</span>
      <span v-if="report?.attempt && report.attempt > 1">{{ t('Intento {count}', { count: report.attempt }) }}</span>
      <span v-if="stalled" class="nc-warning">{{ stalled }}</span>
      <span v-if="report?.lowHeadroom && !isPaused" class="nc-warning">{{ t('Poco margen de RAM para esta tarea') }}</span>
      <span v-if="report?.passes === 2" class="nc-pass">{{ t('Pasada {pass} de 2', { pass: report.pass }) }}</span>
      <span v-if="report && phase === 'encoding'" class="nc-fps" :title="frameRateHint">
        <Gauge :size="14" aria-hidden="true" />{{ frameRate }} fps
        <template v-if="!isPaused && !stale && report.speed && report.speed > 0"> · {{ formattedRate(report.speed) }}×</template>
      </span>
      <span v-if="report && phase === 'encoding'" class="nc-frames">
        <Film :size="13" aria-hidden="true" />
        <template v-if="!report.frame && report.preparedFrames">
          {{ report.preparedFrames === 1 ? t('1 fotograma preparado') : t('{count} fotogramas preparados', { count: number.format(report.preparedFrames) }) }}
        </template>
        <template v-else>
          {{ report.frame === 1 ? t('1 fotograma') : t('{count} fotogramas', { count: number.format(report.frame) }) }}
        </template>
      </span>
      <span v-if="knownFileSize(report?.estimatedBytes)" class="nc-estimated-size">
        <HardDrive :size="14" aria-hidden="true" />{{ t('Tamaño estimado {size}', { size: formatFileSize(report.estimatedBytes, sizeNumber) }) }}
      </span>
      <span v-if="report && (phase === 'verifying' || phase === 'quality') && typeof report.stageFrames === 'number'" class="nc-stage-frames">
        <Film :size="13" aria-hidden="true" />
        {{ report.stageTotalFrames
          ? t('{count} de unos {total} fotogramas', { count: number.format(report.stageFrames), total: number.format(report.stageTotalFrames) })
          : t('{count} fotogramas procesados', { count: number.format(report.stageFrames) }) }}
      </span>
      <span v-if="phase === 'waiting' && report && report.waitingFor === 'memory' && knownFileSize(report.requiredBytes) && typeof report.availableBytes === 'number'" class="nc-resource-usage">
        <Cpu :size="14" aria-hidden="true" />
        {{ t('RAM requerida {required} · disponible {available}', {
          required: formatFileSize(report.requiredBytes, sizeNumber), available: formatFileSize(report.availableBytes, sizeNumber),
        }) }}
      </span>
      <span v-else-if="phase === 'waiting' && report && !report.waitingFor && typeof report.availableBytes === 'number'" class="nc-resource-usage">
        <Cpu :size="14" aria-hidden="true" />
        {{ t('RAM disponible {size}', { size: formatFileSize(report.availableBytes, sizeNumber) }) }}
      </span>
      <span v-if="phase === 'encoding' && typeof report?.cpuPercent === 'number' && Number.isFinite(report.cpuPercent) && !isPaused" class="nc-resource-usage">
        <Cpu :size="14" aria-hidden="true" />
        {{ t('Uso de CPU {percent}%', { percent: sizeNumber.format(report.cpuPercent) }) }}
      </span>
    </div>
  </div>
</template>

<style scoped>
.nc-progress-details { column-gap: 16px; }
.nc-fps { font-weight: 650; color: var(--accent-dark); white-space: nowrap; }
.nc-fps, .nc-frames { flex-shrink: 0; }
.nc-fps { margin-left: auto; }
.nc-fps + .nc-frames { margin-left: 0; }
.nc-estimated-size, .nc-resource-usage { color: var(--muted); }
.nc-warning { white-space: normal; font-weight: 600; }
.nc-progress-paused { filter: saturate(.55); }
@media (max-width: 860px) {
  .nc-fps { margin-left: 0; }
}
</style>
