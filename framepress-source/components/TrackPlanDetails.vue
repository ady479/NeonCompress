<script setup lang="ts">
import type { PlannedTracks, PlannedTrack } from '~/shared/job-edit'
defineProps<{ tracks: PlannedTracks }>()
const { t } = useFramepressLocale()
const labels = { copy: 'Copiar', encode: 'Convertir', burn: 'Incrustar', omit: 'Omitir' }
const kinds = ['video', 'audio', 'subtitles', 'attachments'] as const
function audioInfo(row: PlannedTrack, direction: 'source' | 'target') {
  const channels = row[`${direction}Channels`]
  const rate = row[`${direction}Rate`]
  return [row[`${direction}Codec`], channels && t('{channels} canales', { channels }), row[`${direction}Layout`], rate && rate + ' Hz'].filter(Boolean).join(' · ')
}
const flagNames: Record<string, string> = {
  default: 'Predeterminada', forced: 'Forzada', dub: 'Doblaje', original: 'Original',
  comment: 'Comentarios', lyrics: 'Letra', karaoke: 'Karaoke', hearing_impaired: 'Para personas con discapacidad auditiva',
  visual_impaired: 'Para personas con discapacidad visual', clean_effects: 'Solo efectos',
  non_diegetic: 'No diegética', dependent: 'Dependiente',
}
</script>
<template>
  <details class="track-detail">
    <summary>{{ t('Ver pistas y motivos') }}</summary>
    <template v-for="kind in kinds" :key="kind">
      <section v-if="tracks[kind]?.length">
        <b>{{ kind === 'video' ? t('Vídeo') : kind === 'audio' ? t('Audio') : kind === 'attachments' ? t('Adjuntos') : t('Subtítulos') }}</b>
        <div v-for="(row, index) in tracks[kind]" :key="index" class="track-line">
          <span>{{ row.external ? t('Externa') : row.sourceIndex ? '#' + row.sourceIndex : '—' }} → {{ row.outputIndex ? '#' + row.outputIndex : '—' }}</span>
          <span>{{ [row.language, row.name, ...(row.flags || []).map(flag => t(flagNames[flag] ?? flag))].filter(Boolean).join(' · ') || '—' }}</span>
          <span>{{ [audioInfo(row, 'source'), audioInfo(row, 'target')].filter(Boolean).join(' → ') }}</span>
          <strong :class="{ omit: row.action === 'omit' }">{{ t(labels[row.action]) }}</strong>
          <small v-if="row.reason">{{ row.reason }}</small>
          <small v-if="row.channelWarning && row.channelWarning !== row.reason" class="omit">{{ row.channelWarning }}</small>
          <small v-if="row.droppedFlags?.length" class="omit">{{ t('Indicadores omitidos') }} · {{ row.droppedFlags.map(flag => t(flagNames[flag] ?? flag)).join(', ') }}</small>
        </div>
      </section>
    </template>
  </details>
</template>
<style scoped>
.track-detail { min-width: 0; color: var(--ink); }
summary { color: var(--accent); cursor: pointer; font-weight: 600; padding-block: 4px; }
section { margin-block: 5px 10px; }
.track-line { display: grid; grid-template-columns: minmax(70px,auto) 1.4fr 1fr auto; gap: 5px 10px; padding: 7px 0; border-top: 1px solid var(--line); overflow-wrap: anywhere; }
small { grid-column: 1/-1; color: var(--muted); font-size: 11px; }
.omit { color: var(--nc-warning-text); }
@media (max-width:740px) { .track-line {grid-template-columns:1fr 1fr;} }
</style>
