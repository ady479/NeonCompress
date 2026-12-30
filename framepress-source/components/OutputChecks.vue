<script setup lang="ts">
import { CircleAlert, ShieldCheck } from '@lucide/vue'
import type { OutputQuality, OutputVerification } from '~/shared/encoding-results'
import { formatRemainingTime } from '~/shared/queue-estimate'

const props = defineProps<{
  verification?: OutputVerification
  quality?: OutputQuality
  detailed?: boolean
}>()
const { t, locale } = useFramepressLocale()
const two = computed(() => new Intl.NumberFormat(locale.value, { minimumFractionDigits: 2, maximumFractionDigits: 2 }))
const four = computed(() => new Intl.NumberFormat(locale.value, { minimumFractionDigits: 4, maximumFractionDigits: 4 }))
const verificationLabel = computed(() => props.verification?.mode === 'sampled'
  ? t('Verificado por muestreo') : t('Verificación completa'))
</script>

<template>
  <div v-if="verification?.verified || quality" class="nc-output-checks">
    <div class="nc-checks-summary">
      <span v-if="verification?.verified" class="nc-verified"><ShieldCheck :size="14" aria-hidden="true" />{{ verificationLabel }}</span>
      <span v-if="quality?.vmaf !== undefined" class="nc-quality-value">VMAF <strong>{{ two.format(quality.vmaf) }}</strong></span>
      <span v-if="quality?.ssim !== undefined" class="nc-quality-value">SSIM <strong>{{ four.format(quality.ssim) }}</strong></span>
      <span v-if="detailed && quality?.frames">{{ t('{count} fotogramas comparados', { count: quality.frames }) }}</span>
    </div>
    <div v-if="detailed && verification?.verified" class="nc-verification-details">
      <span>{{ t('Duración verificada {time}', { time: formatRemainingTime(verification.durationSeconds) }) }}</span>
      <span>{{ t('Audio {count}', { count: verification.audioTracks }) }}</span>
      <span>{{ t('Subtítulos {count}', { count: verification.subtitleTracks }) }}</span>
      <span>{{ t('Capítulos {count}', { count: verification.chapters }) }}</span>
    </div>
    <span v-if="quality?.warning" class="nc-quality-warning"><CircleAlert :size="13" aria-hidden="true" />{{ t(quality.warning) }}</span>
  </div>
</template>
