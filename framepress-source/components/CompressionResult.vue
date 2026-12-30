<script setup lang="ts">
import { ArrowRight } from '@lucide/vue'
import { formatFileSize, formatSizeDifference, knownFileSize } from '~/shared/file-size'

const props = defineProps<{
  originalSize?: number
  finalSize?: number
  trimmed?: boolean
}>()
const { t, locale } = useFramepressLocale()
const number = computed(() => new Intl.NumberFormat(locale.value, { maximumFractionDigits: 1 }))
const decimal = computed(() => new Intl.NumberFormat(locale.value, { minimumFractionDigits: 2, maximumFractionDigits: 2 }))
const sizes = computed(() => {
  const { originalSize, finalSize } = props
  const original = knownFileSize(originalSize) ? formatFileSize(originalSize, number.value) : '—'
  const final = knownFileSize(finalSize) ? formatFileSize(finalSize, number.value) : '—'
  if (original === final && originalSize !== finalSize && knownFileSize(originalSize) && knownFileSize(finalSize)) {
    return { original: exactBytes(originalSize), final: exactBytes(finalSize) }
  }
  return { original, final }
})
const comparison = computed(() => {
  const { originalSize, finalSize } = props
  if (!knownFileSize(originalSize) && !knownFileSize(finalSize)) return { kind: 'unknown', label: t('Tamaños no disponibles') }
  if (!knownFileSize(originalSize)) return { kind: 'unknown', label: t('Tamaño original desconocido') }
  if (!knownFileSize(finalSize)) return { kind: 'unknown', label: t('Tamaño final desconocido') }
  if (originalSize === finalSize) return { kind: 'equal', label: t('Mismo tamaño') }

  const percent = formatSizeDifference(originalSize, finalSize, decimal.value)
  return finalSize < originalSize
    ? { kind: 'smaller', label: t('{percent}% menos', { percent }) }
    : { kind: 'larger', label: t('{percent}% más', { percent }) }
})

function exactBytes(size: number) {
  return `${number.value.format(size)} B`
}
</script>

<template>
  <div class="nc-size-result" :data-change="comparison.kind">
    <span class="nc-result-sizes">
      <span class="nc-result-original" :title="knownFileSize(originalSize) ? exactBytes(originalSize) : undefined">
        <span class="visually-hidden">{{ t('Tamaño original') }} </span>{{ sizes.original }}
      </span>
      <ArrowRight :size="13" aria-hidden="true" />
      <span class="nc-result-final" :title="knownFileSize(finalSize) ? exactBytes(finalSize) : undefined">
        <span class="visually-hidden">{{ t('Tamaño final') }} </span>{{ sizes.final }}
      </span>
    </span>
    <span class="nc-result-change">{{ comparison.label }}</span>
    <span v-if="trimmed" class="nc-result-trim">{{ t('Recorte comparado con el original completo') }}</span>
  </div>
</template>
