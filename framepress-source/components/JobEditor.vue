<script setup lang="ts">
import { X } from '@lucide/vue'
import { containers, type Av1Settings } from '~/shared/av1-settings'
import { copyWorkflow, trackSelectionModes } from '~/shared/workflow-settings'
import { downloadText, formatChapters, parseChapters, selectedNumbers, validateIndices, type JobEdit } from '~/shared/job-edit'
import { validVideoRange } from '~/shared/queue-progress'

type Track = { language?: string; title?: string; codec: string; channels?: number; forced?: boolean }
const props = defineProps<{
  name: string
  source: { audioTracks?: Track[]; subtitleTracks?: Track[]; chapters?: { start: number; title?: string }[]; duration: number; jobEdit?: JobEdit }
  initial: JobEdit
  presets: { id: string; name: string }[]
  presetSettings: (id: string) => Av1Settings
}>()
const emit = defineEmits<{ save: [value?: JobEdit]; cancel: [] }>()
const { t } = useFramepressLocale()
const job = ref(copyWorkflow(props.initial))
const modal = ref<HTMLDialogElement>()
const error = ref('')
const chapterFile = ref<HTMLInputElement>()
const kinds = ['audio', 'subtitles'] as const
const edges = ['top', 'bottom', 'left', 'right'] as const
const sides = { top: 'Superior', bottom: 'Inferior', left: 'Izquierdo', right: 'Derecho' }
const tracks = { audio: props.source.audioTracks || [], subtitles: props.source.subtitleTracks || [] }
const chapters = props.source.chapters || []
const names = ref(chapterNames(job.value.settings))
const changedNames = ref(false)
function chapterNames(settings: Av1Settings) {
  return chapters.map((chapter, i) => settings.container.chapterNames[i] || chapter.title || '')
}
function toggle(kind: typeof kinds[number], n: number, event: Event) {
  const track = job.value[kind]
  if (track.indices.trim() && !validateIndices(track.indices)) {
    (event.target as HTMLInputElement).checked = false
    error.value = t('Introduce índices de pista como 1, 3 o 4-6.')
    return
  }
  const set = new Set(selectedNumbers(track.indices, tracks[kind].length))
  if (set.has(n)) set.delete(n)
  else set.add(n)
  track.indices = [...set].join(', ')
  error.value = ''
}
function usePreset(event: Event) {
  const id = (event.target as HTMLSelectElement).value
  job.value.settings = copyWorkflow(id ? props.presetSettings(id) : props.initial.settings)
  names.value = chapterNames(job.value.settings)
  changedNames.value = false
}
async function loadChapters(event: Event) {
  const element = event.target as HTMLInputElement
  const file = element.files?.[0]
  element.value = ''
  if (!file) return
  const data = file.size <= 2_000_000 ? parseChapters(await file.text().catch(() => ''), chapters.length) : null
  if (!data) { error.value = t('El CSV debe tener una fila por capítulo con su número y su título.'); return }
  names.value = data
  changedNames.value = true
  error.value = ''
}
function save() {
  const v = job.value.video
  if (!validVideoRange(v) || v.range === 'time' && props.source.duration > 0 && v.start >= props.source.duration) {
    error.value = t('Revisa el inicio y el final del rango.')
    return
  }
  const invalid = kinds.find(kind => job.value[kind].mode === 'index' && !validateIndices(job.value[kind].indices))
  if (invalid) {
    error.value = t('Introduce índices de pista como 1, 3 o 4-6.')
    modal.value?.querySelector<HTMLInputElement>(`#job-${invalid}-indices`)?.focus()
    return
  }
  if (changedNames.value) job.value.settings.container.chapterNames = [...names.value]
  applyJob(copyWorkflow(job.value))
}
function applyJob(value?: JobEdit) {
  modal.value?.close()
  emit('save', value)
}
function cancel() {
  modal.value?.close()
  emit('cancel')
}
onMounted(() => modal.value?.showModal())
</script>

<template>
  <dialog ref="modal" aria-labelledby="job-name" @cancel.prevent="cancel">
    <form @submit.prevent="save">
      <header><div><h2 id="job-name">{{ t('Editar este vídeo') }}</h2><p :title="name">{{ name }}</p></div>
        <button type="button" class="icon-button" :aria-label="t('Cerrar')" @click="cancel"><X :size="17" /></button>
      </header>
      <main>
        <p>{{ t('Estos ajustes se mantendrán para este vídeo aunque cambies el preajuste del lote.') }}</p>
        <div class="grid">
          <label>{{ t('Preajuste') }}<select @change="usePreset"><option value="">{{ t('Ajustes actuales') }}</option><option v-for="preset in presets" :key="preset.id" :value="preset.id">{{ preset.name }}</option></select></label>
          <label>{{ t('Contenedor') }}<select v-model="job.settings.container.format"><option v-for="fmt in containers" :key="fmt.value" :value="fmt.value">{{ fmt.label }}</option></select></label>
          <label>{{ t('Preset AV1') }}<input v-model.number="job.settings.video.preset" type="number" min="0" max="13" required></label>
          <label v-if="job.settings.video.mode==='crf'">CRF<input v-model.number="job.settings.video.crf" type="number" min="1" max="63" step=".25" required></label>
          <label v-else-if="job.settings.video.mode==='bitrate'">kb/s<input v-model.number="job.settings.video.bitrate" type="number" min="1" required></label>
          <label v-else>MB<input v-model.number="job.settings.video.size" type="number" min="1" required></label>
        </div>
        <h3>{{ t('Intervalo y recorte') }}</h3>
        <div class="grid">
          <label>{{ t('Intervalo') }}<select v-model="job.video.range"><option value="all">{{ t('Todo el vídeo') }}</option><option value="time">{{ t('Por tiempo') }}</option><option value="chapters" :disabled="!chapters.length">{{ t('Capítulos') }}</option></select></label>
          <template v-if="job.video.range === 'time'">
            <label>{{ t('Inicio (s)') }}<input v-model.number="job.video.start" type="number" min="0" step=".001" required></label>
            <label>{{ t('Fin (0 hasta el final)') }}<input v-model.number="job.video.end" type="number" min="0" step=".001" required></label>
          </template>
          <template v-if="job.video.range === 'chapters'">
            <label>{{ t('Primer capítulo') }}<input v-model.number="job.video.firstChapter" type="number" min="1" :max="chapters.length" required></label>
            <label>{{ t('Último (0 hasta el final)') }}<input v-model.number="job.video.lastChapter" type="number" min="0" :max="chapters.length" required></label>
          </template>
          <label>{{ t('Recorte') }}<select v-model="job.settings.picture.cropMode"><option value="none">{{ t('Ninguno') }}</option><option value="auto">{{ t('Automático') }}</option><option value="conservative">{{ t('Conservador') }}</option><option value="manual">Manual</option></select></label>
          <template v-if="job.settings.picture.cropMode==='manual'">
            <label v-for="edge in edges" :key="edge">{{ t(sides[edge]) }} (px)<input v-model.number="job.settings.picture.crop[edge]" min="0" max="16384" type="number" required></label>
          </template>
        </div>
        <section v-for="kind in kinds" :key="kind">
          <h3>{{ kind === 'audio' ? t('Audio') : t('Subtítulos') }} · {{ tracks[kind].length }}</h3>
          <div class="grid">
            <label>{{ t('Selección de pistas') }}<select v-model="job[kind].mode">
              <option v-if="kind==='audio'" value="rules">{{ t('Reglas del preajuste') }}</option>
              <option v-for="opt in trackSelectionModes" :key="opt.value" :value="opt.value">{{ t(opt.label) }}</option></select></label>
            <label v-if="job[kind].mode==='index'">{{ t('Números de pista') }}<input :id="`job-${kind}-indices`" v-model="job[kind].indices" :aria-invalid="Boolean(job[kind].indices) && !validateIndices(job[kind].indices) || undefined" required placeholder="1, 3-5" @input="error=''"></label>
            <template v-if="job[kind].mode==='language'">
              <label>{{ t('Idiomas') }}<input v-model="job[kind].languages" required placeholder="spa, jpn"></label>
              <label>{{ t('Por idioma') }}<select v-model="job[kind].languageMatches"><option value="all">{{ t('Todas las pistas') }}</option><option value="first">{{ t('Primera pista') }}</option></select></label>
            </template>
            <label>{{ t('Nombres de salida') }}<input v-model="job[kind].names" :placeholder="t('Español, Inglés')"></label>
          </div>
          <div v-if="job[kind].mode==='index'" class="choices">
            <label v-for="(track,i) in tracks[kind]" :key="i"><input type="checkbox" :checked="selectedNumbers(job[kind].indices,tracks[kind].length).includes(i+1)" @change="toggle(kind,i+1,$event)">#{{ i+1 }} · {{ [track.language, track.title, track.codec, track.channels && track.channels+' ch', track.forced && t('Forzado')].filter(Boolean).join(' · ') }}</label>
          </div>
        </section>
        <div class="choices">
          <label><input v-model="job.subtitles.external" type="checkbox">{{ t('Incluir subtítulos externos con el mismo nombre') }}</label>
          <label><input v-model="job.subtitles.forced" type="checkbox">{{ t('Solo pistas marcadas como forzadas') }}</label>
          <label><input v-model="job.subtitles.default" type="checkbox">{{ t('Marcar la primera pista como predeterminada') }}</label>
          <label><input :checked="job.subtitles.burn==='first'" type="checkbox" @change="job.subtitles.burn = job.subtitles.burn==='first'?'none':'first'">{{ t('Incrustar el primer subtítulo') }}</label>
        </div>
        <div v-if="job.subtitles.external" class="grid">
          <label>{{ t('Codificación del texto') }}<select v-model="job.subtitles.encoding"><option value="auto">{{ t('Automático') }}</option><option v-for="enc in ['utf-8','windows-1252','iso-8859-1','utf-16le','utf-16be']" :key="enc" :value="enc">{{ enc.toUpperCase() }}</option></select></label>
          <label>{{ t('Desfase externo (ms)') }}<input v-model.number="job.subtitles.offsetMs" type="number" min="-600000" max="600000" required></label>
        </div>
        <details v-if="chapters.length">
          <summary>{{ t('Capítulos') }} · {{ chapters.length }}</summary>
          <div class="choices">
            <label><input type="checkbox" v-model="job.settings.container.chapters">{{ t('Conservar capítulos') }}</label>
            <button type="button" @click="chapterFile?.click()">{{ t('Importar CSV') }}</button>
            <button type="button" @click="downloadText('NeonCompress.csv',formatChapters(names),'text/csv')">{{ t('Exportar CSV') }}</button>
            <input ref="chapterFile" type="file" accept=".csv" hidden @change="loadChapters">
          </div>
          <div class="grid"><label v-for="(chapter,i) in chapters" :key="i">#{{ i+1 }} · {{ chapter.start.toFixed(2) }} s<input v-model="names[i]" maxlength="200" @input="changedNames=true"></label></div>
        </details>
      </main>
      <p v-if="error" role="alert">{{ error }}</p>
      <footer>
        <button v-if="source.jobEdit" type="button" @click="applyJob()">{{ t('Usar ajustes del lote') }}</button>
        <button type="button" @click="cancel">{{ t('Cancelar') }}</button>
        <button class="button button-primary" type="submit">{{ t('Aplicar al vídeo') }}</button>
      </footer>
    </form>
  </dialog>
</template>

<style scoped>
dialog { width: min(810px,94vw); border-radius: 17px; color:var(--ink); background:var(--paper); padding:0; border:1px solid var(--line); margin:auto; }
dialog::backdrop { background:#09101da8; backdrop-filter:blur(4px); }
form { display:flex; flex-direction:column; max-height:88vh; }
main { padding:18px 22px; background:var(--nc-surface); overflow:auto; }
header, footer, .choices { display:flex; align-items:center; gap:12px; }
header, footer { padding:15px 22px; }
header { justify-content:space-between; border-bottom:1px solid var(--line); }
header div { min-width:0; }
header p { white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
footer { justify-content:flex-end; border-top:1px solid var(--line); flex-wrap:wrap; }
h2 { font-size:20px; margin:0; }
p { font-size:12px; color:var(--muted); margin:4px 0 0; }
[role=alert] { padding:10px 20px; color:var(--nc-warning-text); }
h3, summary { margin:20px 0 8px; font-size:14px; font-weight:700; }
summary { cursor:pointer; }
.grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(145px,1fr)); gap:12px; margin-top:10px; }
label, button { font-size:12px; font-weight:600; }
button:not(.button) {color:var(--accent); background:transparent; padding:6px 8px; border:0; border-radius:7px;}
button:not(.button):hover {background:var(--accent-tint); color:var(--accent-dark);}
label { display:grid; gap:6px; min-width:0; }
input:not([type=checkbox],[hidden]),select { width:100%; min-width:0; color:var(--ink); background:var(--nc-control); padding:8px; border:1px solid var(--line); border-radius:7px; }
.choices { flex-wrap:wrap; margin-top:12px; }
.choices label { display:flex; align-items:center; overflow-wrap:anywhere; }
input[type=checkbox] { accent-color:var(--nc-button); }
</style>
