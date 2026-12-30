<script setup lang="ts">
import {
  AudioLines, Check, ChevronDown, Cpu, FileVideo, Folder, FolderOpen,
  Info, PanelTop, Pencil, Plus, RotateCcw, Settings2, SlidersHorizontal,
  Trash2, Workflow, X, Zap,
} from '@lucide/vue'
import { validateIndices } from '~/shared/job-edit'
import { trackSelectionModes, type WorkflowPreferences, type SelectionProfile } from '~/shared/workflow-settings'

const { t } = useFramepressLocale()

const preferences = defineModel<WorkflowPreferences>('preferences', { required: true })
const selection = defineModel<SelectionProfile>('selection', { required: true })
const props = defineProps<{
  mode: 'preferences' | 'selection'
  session: number
  folder?: string
  appVersion?: string
  hardwareAcceleration?: boolean
  cpus?: number
  platform?: string
  profileNames?: { id: string; name: string }[]
  activeProfile?: string
  sourceName?: string
  outputPreview?: string
  issue?: string
  encoderPresets?: { id: string; name: string }[]
  canChoosePlayer?: boolean
  canChooseSound?: boolean
  hasLearnedTimings?: boolean
}>()
const emit = defineEmits<{
  close: []
  apply: []
  reset: []
  chooseFolder: [kind: 'output' | 'logs' | 'previews' | 'watch']
  openLogs: []
  openEncoder: []
  openSelection: []
  saveProfile: [name: string]
  loadProfile: [id: string]
  renameProfile: [value: { id: string; name: string }]
  deleteProfile: [id: string]
  choosePlayer: []
  chooseSound: []
  clearLearnedTimings: []
}>()

const preferenceTabs = [
  { id: 'general', label: 'General', icon: PanelTop },
  { id: 'process', label: 'Proceso', icon: Workflow },
  { id: 'hardware', label: 'Hardware', icon: Cpu },
  { id: 'advanced', label: 'Avanzado', icon: SlidersHorizontal },
  { id: 'information', label: 'Información', icon: Info },
] as const
const selectionTabs = [
  { id: 'destination', label: 'Destino', icon: Folder },
  { id: 'video', label: 'Selección de video', icon: FileVideo },
  { id: 'tracks', label: 'Audio y subtítulos', icon: AudioLines },
  { id: 'automation', label: 'Automatización', icon: Zap },
] as const
const filenameSeparators = [
  { value: ' ', label: 'Espacio' }, { value: '_', label: 'Guion bajo' },
  { value: '.', label: 'Punto' }, { value: '-', label: 'Guion' },
] as const
type Tab = (typeof preferenceTabs)[number]['id'] | (typeof selectionTabs)[number]['id']

const tabs = computed(() => props.mode === 'preferences' ? preferenceTabs : selectionTabs)
const activeTab = ref<Tab>('general')
const navigation = ref<HTMLElement>()
const panel = ref<HTMLElement>()
const profileInput = ref<HTMLInputElement>()
const profileName = ref('')
const profileError = ref('')
const profileAction = ref<'save' | 'rename' | 'delete'>()
const checkedIndices = ref(false)
const selectedProfile = computed(() => props.profileNames?.find(profile => profile.id === props.activeProfile))
const activeSection = computed(() => tabs.value.find(tab => tab.id === activeTab.value) ?? tabs.value[0])
const panelTitle = computed(() => props.mode === 'preferences' ? t('Preferencias') : t('Perfil de selección'))

watch(() => props.mode, () => {
  selectTab(tabs.value[0].id)
  clearProfileEditor()
}, { immediate: true })
watch(() => props.session, clearProfileEditor)

const trackKinds = ['audio', 'subtitles'] as const
const invalidIndices = computed(() => trackKinds.find(kind => selection.value[kind].mode === 'index' && !validateIndices(selection.value[kind].indices)))

function clearProfileEditor() {
  profileAction.value = undefined
  profileName.value = ''
  profileError.value = ''
  checkedIndices.value = false
}

function checkTrackIndices() {
  if (props.mode !== 'selection' || !invalidIndices.value) return true
  checkedIndices.value = true
  selectTab('tracks')
  nextTick(() => panel.value?.querySelector<HTMLInputElement>(`#workflow-${invalidIndices.value}-indices`)?.focus())
  return false
}

function selectTab(tab: Tab) {
  activeTab.value = tab
  nextTick(() => panel.value?.scrollTo(0, 0))
}

function onTabKey(event: KeyboardEvent, tab: Tab) {
  const index = tabs.value.findIndex(item => item.id === tab)
  const count = tabs.value.length
  const positions: Record<string, number> = {
    ArrowUp: (index + count - 1) % count,
    ArrowLeft: (index + count - 1) % count,
    ArrowDown: (index + 1) % count,
    ArrowRight: (index + 1) % count,
    Home: 0,
    End: count - 1,
  }
  const position = positions[event.key]
  if (position === undefined) return
  const next = tabs.value[position]
  if (!next) return
  event.preventDefault()
  selectTab(next.id)
  nextTick(() => navigation.value?.querySelector<HTMLElement>('#workflow-tab-' + next.id)?.focus())
}

function chooseProfile(event: Event) {
  const id = (event.target as HTMLSelectElement).value
  clearProfileEditor()
  emit('loadProfile', id)
}

function openProfileAction(action: typeof profileAction.value) {
  profileAction.value = action
  profileError.value = ''
  profileName.value = action === 'rename' || action === 'save' ? selectedProfile.value?.name ?? '' : ''
  if (action === 'save' || action === 'rename') {
    nextTick(() => {
      profileInput.value?.focus()
      profileInput.value?.select()
    })
  }
}

function submitProfileAction() {
  if (profileAction.value === 'delete') {
    if (selectedProfile.value) emit('deleteProfile', selectedProfile.value.id)
    openProfileAction(undefined)
    return
  }
  const name = profileName.value.trim()
  if (!name) return
  const renaming = profileAction.value === 'rename'
  if (!renaming && !checkTrackIndices()) return
  if (props.profileNames?.some(profile => profile.id !== selectedProfile.value?.id &&
      profile.name.toLocaleLowerCase() === name.toLocaleLowerCase())) {
    profileError.value = t('Ese nombre ya está en uso.')
    return
  }
  if (renaming && selectedProfile.value) emit('renameProfile', { id: selectedProfile.value.id, name })
  else emit('saveProfile', name)
  openProfileAction(undefined)
}

function apply() {
  if (profileAction.value) {
    submitProfileAction()
    return
  }
  if (checkTrackIndices()) emit('apply')
}

function listValue(event: Event) {
  const value = (event.target as HTMLInputElement).value
  return [...new Set(value.split(/[,;]+/).map(entry => entry.trim()).filter(Boolean))]
}

function outputFolder() {
  emit('chooseFolder', 'output')
}
</script>

<template>
  <form class="workflow-settings" @submit.prevent="apply">
    <header class="wf-header">
      <span class="wf-heading-icon"><Settings2 v-if="mode === 'preferences'" :size="22" /><Workflow v-else :size="22" /></span>
      <h2 id="workflow-settings-title">{{ panelTitle }}</h2>
      <button type="button" class="wf-icon-button wf-close" :aria-label="t('Cerrar')" :title="t('Cerrar')" @click="emit('close')"><X :size="20" /></button>
    </header>

    <div v-if="mode === 'selection'" class="wf-profile-area">
      <div class="wf-profile-bar">
        <label class="wf-profile-select">
          <span>{{ t('Perfil') }}</span>
          <span class="wf-select">
            <select :value="selectedProfile?.id ?? ''" @change="chooseProfile">
              <option value="">{{ t('Sin guardar') }}</option>
              <option v-for="profile in profileNames" :key="profile.id" :value="profile.id">{{ profile.name }}</option>
            </select>
            <ChevronDown :size="15" />
          </span>
        </label>
        <div class="wf-profile-buttons">
          <button type="button" class="wf-button wf-save-profile" @click="openProfileAction('save')"><Plus :size="16" /> {{ t('Guardar perfil') }}</button>
          <button type="button" class="wf-icon-button" :disabled="!selectedProfile" :aria-label="t('Renombrar perfil')" :title="t('Renombrar perfil')" @click="openProfileAction('rename')"><Pencil :size="16" /></button>
          <button type="button" class="wf-icon-button" :disabled="!selectedProfile" :aria-label="t('Eliminar perfil')" :title="t('Eliminar perfil')" @click="openProfileAction('delete')"><Trash2 :size="16" /></button>
        </div>
      </div>
      <div v-if="profileAction" class="wf-profile-editor">
        <template v-if="profileAction === 'delete'">
          <span>{{ t('¿Eliminar el perfil {name}?', { name: selectedProfile?.name ?? '' }) }}</span>
          <button type="button" class="wf-button wf-danger" @click="submitProfileAction">{{ t('Eliminar') }}</button>
        </template>
        <template v-else>
          <label for="wf-profile-name">{{ profileAction === 'rename' ? t('Nuevo nombre') : t('Nombre del perfil') }}</label>
          <input id="wf-profile-name" ref="profileInput" v-model="profileName" type="text" maxlength="64">
          <button type="button" class="wf-button" :disabled="!profileName.trim()" @click="submitProfileAction">{{ profileAction === 'rename' ? t('Renombrar') : t('Guardar') }}</button>
        </template>
        <button type="button" class="wf-icon-button" :aria-label="t('Cancelar edición del perfil')" :title="t('Cancelar')" @click="openProfileAction(undefined)"><X :size="17" /></button>
        <p v-if="profileError" class="wf-status wf-danger" role="alert">{{ profileError }}</p>
      </div>
    </div>

    <div class="wf-main">
      <nav ref="navigation" class="wf-tabs" role="tablist" :aria-label="t('Secciones de configuración')">
        <button
          v-for="tab in tabs" :id="'workflow-tab-' + tab.id" :key="tab.id"
          type="button" class="wf-tab" role="tab" :aria-selected="tab.id === activeTab"
          :aria-controls="'workflow-panel-' + tab.id" :tabindex="tab.id === activeTab ? 0 : -1"
          @click="selectTab(tab.id)" @keydown="onTabKey($event, tab.id)"
        >
          <component :is="tab.icon" :size="18" :stroke-width="1.85" /> {{ t(tab.label) }}
        </button>
      </nav>
      <section
        :id="'workflow-panel-' + activeTab" ref="panel" class="wf-panel" role="tabpanel"
        :aria-labelledby="'workflow-tab-' + activeTab"
      >
        <h3>{{ t(activeSection.label) }}</h3>
        <p v-if="mode==='selection' && checkedIndices && invalidIndices" class="wf-issue" role="alert">{{ t('Introduce índices de pista como 1, 3 o 4-6.') }}</p>
        <p v-else-if="issue" class="wf-issue" role="alert">{{ issue }}</p>
        <template v-if="activeTab === 'general'">
          <fieldset class="wf-group">
            <legend>{{ t('Aplicación') }}</legend>
            <div class="wf-grid">
              <label class="wf-field">
                <span>{{ t('Idioma') }}</span>
                <select v-model="preferences.general.language">
                  <option value="system">{{ t('Como el sistema') }}</option>
                  <option value="es" lang="es">Español</option>
                  <option value="en" lang="en">English</option>
                </select>
              </label>
              <label class="wf-field">
                <span>{{ t('Tema') }}</span>
                <select v-model="preferences.general.theme">
                  <option value="system">{{ t('Como el sistema') }}</option><option value="light">{{ t('Claro') }}</option><option value="dark">{{ t('Oscuro') }}</option>
                </select>
              </label>
              <label class="wf-field">
                <span>{{ t('Al minimizar') }}</span>
                <select v-model="preferences.general.minimize">
                  <option value="taskbar">{{ t('Mantener en la barra de tareas') }}</option><option value="tray">{{ t('Enviar a la bandeja del sistema') }}</option>
                </select>
              </label>
            </div>
            <div class="wf-field">
              <span id="wf-output-folder">{{ t('Carpeta de salida predeterminada') }}</span>
              <div class="wf-control-row">
                <span class="wf-path-label" :title="selection.destination.folder || folder"><span>{{ selection.destination.folder || folder || t('Carpeta de videos') }}</span></span>
                <button type="button" class="wf-button" aria-describedby="wf-output-folder" @click="outputFolder"><FolderOpen :size="16" /> {{ t('Cambiar') }}</button>
              </div>
            </div>
          </fieldset>
          <fieldset class="wf-group">
            <legend>{{ t('Reproducción y avisos') }}</legend>
            <div class="wf-field">
              <span id="wf-player">{{ t('Reproductor de video') }}</span>
              <div class="wf-control-row">
                <span class="wf-path-label" :title="preferences.general.playerPath"><span>{{ preferences.general.playerPath || t('Predeterminado del sistema') }}</span></span>
                <button v-if="canChoosePlayer !== false" type="button" class="wf-button" aria-describedby="wf-player" @click="emit('choosePlayer')"><FolderOpen :size="16" /> {{ t('Elegir') }}</button>
                <button v-if="preferences.general.playerPath" type="button" class="wf-icon-button" :title="t('Usar reproductor del sistema')" :aria-label="t('Usar reproductor del sistema')" @click="preferences.general.playerPath = ''"><X :size="16" /></button>
              </div>
            </div>
            <label class="wf-field">
              <span>{{ t('Al terminar la cola') }}</span>
              <select v-model="preferences.general.afterAction">
                <option value="none">{{ t('No hacer nada') }}</option><option value="output">{{ t('Abrir carpeta de salida') }}</option><option value="notify">{{ t('Mostrar una notificación') }}</option>
              </select>
            </label>
            <label class="wf-toggle"><input v-model="preferences.general.soundOnComplete" type="checkbox"> <span>{{ t('Reproducir un sonido al finalizar') }}</span></label>
            <div v-if="preferences.general.soundOnComplete" class="wf-field">
              <span id="wf-complete-sound">{{ t('Sonido de finalización') }}</span>
              <div class="wf-control-row">
                <span class="wf-path-label" :title="preferences.general.soundPath"><span>{{ preferences.general.soundPath || t('Sonido predeterminado') }}</span></span>
                <button v-if="canChooseSound !== false" type="button" class="wf-button" aria-describedby="wf-complete-sound" @click="emit('chooseSound')"><FolderOpen :size="16" /> {{ t('Elegir') }}</button>
                <button v-if="preferences.general.soundPath" type="button" class="wf-icon-button" :title="t('Usar sonido predeterminado')" :aria-label="t('Usar sonido predeterminado')" @click="preferences.general.soundPath = ''"><X :size="16" /></button>
              </div>
            </div>
          </fieldset>
        </template>

        <template v-else-if="activeTab === 'process'">
          <fieldset class="wf-group">
            <legend>{{ t('Compresión en segundo plano') }}</legend>
            <div class="wf-grid">
              <label class="wf-field">
                <span>{{ t('Trabajos simultáneos') }}</span>
                <input v-model.number="preferences.process.concurrency" type="number" min="1" max="8" step="1" required>
              </label>
              <label class="wf-field">
                <span>{{ t('Prioridad de los trabajos') }}</span>
                <select v-model="preferences.process.priority">
                  <option value="high">{{ t('Alta') }}</option><option value="above">{{ t('Superior a normal') }}</option><option value="normal">Normal</option><option value="below">{{ t('Inferior a normal') }}</option><option value="low">{{ t('Baja') }}</option>
                </select>
              </label>
              <label class="wf-field">
                <span>{{ t('CPU asignada (%)') }}</span>
                <input v-model.number="preferences.process.cpuPercent" type="number" min="10" max="100" step="1" required>
                <small class="wf-help">{{ t('Ajusta los recursos asignados al codificador.') }}</small>
              </label>
            </div>
            <label class="wf-toggle">
              <input v-model="preferences.process.smartResources" type="checkbox">
              <span>{{ t('Administrar CPU y memoria automáticamente') }}</span>
            </label>
            <small class="wf-help">{{ t('Usa el límite de CPU para el conjunto de trabajos y espera si no hay memoria suficiente.') }}</small>
          </fieldset>
          <fieldset class="wf-group">
            <legend>{{ t('Estimación de la cola') }}</legend>
            <label class="wf-toggle">
              <input v-model="preferences.process.learnTimings" type="checkbox">
              <span>{{ t('Aprender de los tiempos de compresión de este equipo') }}</span>
            </label>
            <small class="wf-help">{{ t('Guarda promedios anónimos por configuración en este equipo.') }}</small>
            <div class="wf-control-row">
              <button type="button" class="wf-button" :disabled="!hasLearnedTimings" @click="emit('clearLearnedTimings')"><Trash2 :size="15" /> {{ t('Borrar tiempos aprendidos') }}</button>
            </div>
          </fieldset>
          <fieldset class="wf-group">
            <legend>{{ t('Verificación de salida') }}</legend>
            <p class="wf-help">{{ t('El video se verifica automáticamente antes de guardar el archivo final.') }}</p>
            <label class="wf-toggle">
              <input v-model="preferences.process.compareQuality" type="checkbox">
              <span>{{ t('Comparar calidad con VMAF y SSIM') }}</span>
            </label>
            <small class="wf-help">{{ t('La comparación añade tiempo al final de cada trabajo.') }}</small>
          </fieldset>
          <fieldset class="wf-group">
            <legend>{{ t('Condiciones de pausa') }}</legend>
            <label class="wf-toggle"><input v-model="preferences.process.preventSleep" type="checkbox" > <span>{{ t('Evitar la suspensión del equipo durante la compresión') }}</span></label>
            <label class="wf-toggle"><input v-model="preferences.process.pauseOnBattery" type="checkbox"> <span>{{ t('Esperar si la batería baja al 20 % o menos') }}</span></label>
            <label class="wf-field">
              <span>{{ t('Pausar si quedan menos de estos GB libres') }}</span>
              <input v-model.number="preferences.process.pauseDiskGB" type="number" min="0" max="100000" step="0.1" required>
              <small class="wf-help">{{ t('Usa 0 para desactivar esta condición.') }}</small>
            </label>
            <label class="wf-field">
              <span>{{ t('Pausar si se ejecutan estos procesos') }}</span>
              <input :value="preferences.process.pauseProcesses.join(', ')" type="text" :placeholder="t('juego.exe, editor.exe')" @change="preferences.process.pauseProcesses = listValue($event)">
              <small class="wf-help">{{ t('Separa los nombres de procesos con comas.') }}</small>
            </label>
          </fieldset>
        </template>

        <template v-else-if="activeTab === 'hardware'">
          <fieldset class="wf-group">
            <legend>{{ t('Decodificación') }}</legend>
            <label class="wf-field">
              <span>{{ t('Aceleración de entrada') }}</span>
              <select v-model="preferences.hardware.decoder">
                <option value="cpu">{{ t('Solo CPU') }}</option><option value="auto">{{ t('Automática si el equipo es compatible') }}</option>
              </select>
              <small class="wf-help">{{ t('La codificación AV1 usa la CPU.') }}</small>
            </label>
            <p v-if="hardwareAcceleration" class="wf-status">{{ t('Se han detectado opciones de decodificación acelerada.') }}</p>
          </fieldset>
          <fieldset v-if="cpus" class="wf-group">
            <legend>{{ t('Procesador') }}</legend>
            <dl class="wf-info-grid"><dt>{{ t('Procesadores lógicos') }}</dt><dd>{{ cpus }}</dd></dl>
          </fieldset>
        </template>

        <template v-else-if="activeTab === 'advanced'">
          <fieldset class="wf-group">
            <legend>{{ t('Fuentes') }}</legend>
            <div class="wf-grid wf-grid-three">
              <label class="wf-field"><span>{{ t('Duración mínima (s)') }}</span><input v-model.number="preferences.ingest.minDuration" type="number" min="0" max="3600" step="0.1" required></label>
              <label class="wf-field">
                <span>{{ t('Orden de entrada') }}</span>
                <select v-model="preferences.ingest.order"><option value="selected">{{ t('Como se añadieron') }}</option><option value="alphabetical">{{ t('Alfabético') }}</option></select>
              </label>
              <label class="wf-field"><span>{{ t('Muestras para el recorte automático') }}</span><input v-model.number="preferences.ingest.previewCount" type="number" min="10" max="60" step="1" required></label>
            </div>
            <label class="wf-field">
              <span>{{ t('Vigilar una carpeta') }}</span>
              <select v-model="preferences.ingest.watchMode">
                <option value="off">{{ t('Desactivado') }}</option><option value="events">{{ t('Detectar eventos del sistema') }}</option><option value="poll">{{ t('Buscar archivos periódicamente') }}</option>
              </select>
            </label>
            <label v-if="preferences.ingest.watchMode !== 'off'" class="wf-toggle"><input v-model="preferences.ingest.watchCatchUp" type="checkbox" :disabled="!preferences.advanced.rememberSources && !preferences.advanced.resumeQueue"> <span>{{ t('Detectar también los vídeos recibidos con la aplicación cerrada. Requiere recordar fuentes.') }}</span></label>
            <div v-if="preferences.ingest.watchMode !== 'off'" class="wf-field">
              <span id="wf-watch-directory">{{ t('Carpeta vigilada') }}</span>
              <div class="wf-control-row">
                <span class="wf-path-label" :title="preferences.ingest.watchFolder"><span>{{ preferences.ingest.watchFolder || t('Sin carpeta seleccionada') }}</span></span>
                <button type="button" class="wf-button" aria-describedby="wf-watch-directory" @click="emit('chooseFolder', 'watch')"><FolderOpen :size="16" /> {{ t('Elegir') }}</button>
              </div>
            </div>
          </fieldset>
          <fieldset class="wf-group">
            <legend>{{ t('Sesión y recuperación') }}</legend>
            <div class="wf-grid">
              <label class="wf-toggle"><input v-model="preferences.advanced.localControl" type="checkbox" > <span>{{ t('Permitir el control local con NeonCompressCLI mientras la aplicación esté abierta') }}</span></label>
              <label class="wf-toggle"><input v-model="preferences.advanced.rememberSources" type="checkbox"> <span>{{ t('Recordar las fuentes seleccionadas') }}</span></label>
              <label class="wf-toggle"><input v-model="preferences.advanced.rememberAfterAction" type="checkbox"> <span>{{ t('Recordar la acción al finalizar') }}</span></label>
              <label class="wf-toggle"><input v-model="preferences.advanced.resumeQueue" type="checkbox"> <span>{{ t('Reanudar la cola al abrir') }}</span></label>
              <label class="wf-toggle"><input v-model="preferences.advanced.runAfterFailure" type="checkbox"> <span>{{ t('Ejecutar la acción final aunque haya errores') }}</span></label>
              <label class="wf-toggle"><input v-model="preferences.advanced.preserveDates" type="checkbox"> <span>{{ t('Conservar fechas del archivo original') }}</span></label>
              <label class="wf-toggle"><input v-model="preferences.advanced.showProgressTitle" type="checkbox"> <span>{{ t('Mostrar progreso en el título') }}</span></label>
              <label class="wf-toggle"><input v-model="preferences.advanced.keepPartial" type="checkbox"> <span>{{ t('Conservar compresiones incompletas') }}</span></label>
            </div>
            <div class="wf-grid">
              <label class="wf-field"><span>{{ t('Reintentos por error') }}</span><input v-model.number="preferences.advanced.retries" type="number" min="0" max="5" step="1" required></label>
              <label class="wf-field">
                <span>{{ t('Ubicación de «parcial» en el nombre') }}</span>
                <select v-model="preferences.advanced.partialNaming" :disabled="!preferences.advanced.keepPartial"><option value="before">{{ t('nombre.part.ext') }}</option><option value="after">{{ t('nombre.ext.part') }}</option></select>
              </label>
            </div>
          </fieldset>
          <fieldset class="wf-group">
            <legend>{{ t('Registros y vistas previas') }}</legend>
            <label class="wf-field">
              <span>{{ t('Detalle del registro') }}</span>
              <select v-model="preferences.advanced.logLevel"><option value="minimal">{{ t('Mínimo') }}</option><option value="normal">Normal</option><option value="verbose">{{ t('Detallado') }}</option></select>
            </label>
            <label class="wf-toggle"><input v-model="preferences.advanced.logBeside" type="checkbox"> <span>{{ t('Guardar registros junto al video de salida') }}</span></label>
            <div class="wf-field">
              <span id="wf-logs-directory">{{ t('Carpeta de registros') }}</span>
              <div class="wf-control-row">
                <span class="wf-path-label" :title="preferences.advanced.logFolder"><span>{{ preferences.advanced.logFolder || t('Predeterminada') }}</span></span>
                <button type="button" class="wf-button" aria-describedby="wf-logs-directory" @click="emit('chooseFolder', 'logs')"><FolderOpen :size="16" /> {{ t('Cambiar') }}</button>
                <button v-if="preferences.advanced.logFolder" type="button" class="wf-icon-button" :title="t('Restablecer carpeta de registros')" :aria-label="t('Restablecer carpeta de registros')" @click="preferences.advanced.logFolder = ''"><X :size="16" /></button>
              </div>
            </div>
            <div class="wf-field">
              <span id="wf-preview-directory">{{ t('Carpeta de vistas previas') }}</span>
              <div class="wf-control-row">
                <span class="wf-path-label" :title="preferences.advanced.previewFolder"><span>{{ preferences.advanced.previewFolder || t('Predeterminada') }}</span></span>
                <button type="button" class="wf-button" aria-describedby="wf-preview-directory" @click="emit('chooseFolder', 'previews')"><FolderOpen :size="16" /> {{ t('Cambiar') }}</button>
                <button v-if="preferences.advanced.previewFolder" type="button" class="wf-icon-button" :title="t('Restablecer carpeta de vistas previas')" :aria-label="t('Restablecer carpeta de vistas previas')" @click="preferences.advanced.previewFolder = ''"><X :size="16" /></button>
              </div>
            </div>
            <div class="wf-actions">
              <button type="button" class="wf-button" @click="emit('openLogs')"><FolderOpen :size="16" /> {{ t('Abrir registros') }}</button>
              <button type="button" class="wf-button" @click="emit('openEncoder')"><SlidersHorizontal :size="16" /> {{ t('Ajustes de codificación') }}</button>
              <button type="button" class="wf-button" @click="emit('openSelection')"><Workflow :size="16" /> {{ t('Perfil de selección') }}</button>
            </div>
          </fieldset>
        </template>

        <template v-else-if="activeTab === 'information'">
          <fieldset class="wf-group">
            <legend>{{ t('Aplicación') }}</legend>
            <dl class="wf-info-grid">
              <template v-if="appVersion"><dt>NeonCompress</dt><dd>{{ appVersion }}</dd></template>
              <template v-if="platform"><dt>{{ t('Plataforma') }}</dt><dd>{{ platform }}</dd></template>
              <dt>{{ t('Desarrollador:') }}</dt><dd>Adrian Marius Ionita.</dd>
              <dt>{{ t('Correo de contacto:') }}</dt><dd>ionita950@gmail.com</dd>
            </dl>
            <p v-if="!appVersion && !platform" class="wf-status">{{ t('La información de la instalación está disponible en la aplicación de escritorio.') }}</p>
            <slot name="maintenance" />
            <div class="wf-actions"><button type="button" class="wf-button" @click="emit('openLogs')"><FolderOpen :size="16" /> {{ t('Abrir registros') }}</button></div>
          </fieldset>
        </template>

        <template v-else-if="activeTab === 'destination'">
          <fieldset class="wf-group">
            <legend>{{ t('Ubicación') }}</legend>
            <label class="wf-toggle"><input v-model="selection.destination.sourceFolder" type="checkbox"> <span>{{ t('Guardar junto al archivo original') }}</span></label>
            <div v-if="!selection.destination.sourceFolder" class="wf-field">
              <span id="wf-selection-folder">{{ t('Carpeta de destino') }}</span>
              <div class="wf-control-row">
                <span class="wf-path-label" :title="selection.destination.folder || folder"><span>{{ selection.destination.folder || folder || t('Carpeta de salida predeterminada') }}</span></span>
                <button type="button" class="wf-button" aria-describedby="wf-selection-folder" @click="outputFolder"><FolderOpen :size="16" /> {{ t('Cambiar') }}</button>
                <button v-if="selection.destination.folder" type="button" class="wf-icon-button" :title="t('Usar carpeta predeterminada')" :aria-label="t('Usar carpeta predeterminada')" @click="selection.destination.folder = ''"><X :size="16" /></button>
              </div>
            </div>
            <label class="wf-toggle"><input v-model="selection.destination.keepTree" type="checkbox" :disabled="selection.destination.sourceFolder"> <span>{{ t('Conservar la estructura de subcarpetas') }}</span></label>
          </fieldset>
          <fieldset class="wf-group">
            <legend>{{ t('Nombre de salida') }}</legend>
            <label class="wf-field">
              <span>{{ t('Plantilla de nombre') }}</span>
              <input v-model.trim="selection.destination.template" type="text" placeholder="{source}-av1" maxlength="4096">
              <small class="wf-help"><code>{source}</code> {{ t('nombre') }} · <code>{index}</code> {{ t('número') }} · <code>{format}</code> {{ t('formato') }} · <code>{profile}</code> {{ t('perfil') }}</small>
            </label>
            <div v-if="outputPreview" class="wf-output-preview">
              <span :title="sourceName">{{ t('Vista previa') }}</span><strong :title="outputPreview">{{ outputPreview }}</strong>
            </div>
            <div class="wf-grid">
              <label class="wf-field">
                <span>{{ t('Separador de palabras') }}</span>
                <select v-model="selection.destination.separator">
                  <option value="original">{{ t('Original') }}</option><option value="space">{{ t('Espacio') }}</option><option value="underscore">{{ t('Guion bajo') }}</option><option value="dot">{{ t('Punto') }}</option><option value="hyphen">{{ t('Guion') }}</option>
                </select>
              </label>
              <label class="wf-field">
                <span>{{ t('Mayúsculas') }}</span>
                <select v-model="selection.destination.capitalization">
                  <option value="original">{{ t('Como en el original') }}</option><option value="words">{{ t('Inicio de cada palabra') }}</option><option value="sentence">{{ t('Inicio del nombre') }}</option>
                </select>
              </label>
            </div>
            <div class="wf-field">
              <span id="wf-filename-separators">{{ t('Caracteres que cuentan como separadores') }}</span>
              <div class="wf-actions" role="group" aria-labelledby="wf-filename-separators">
                <label v-for="separator in filenameSeparators" :key="separator.value" class="wf-toggle wf-chip">
                  <input v-model="selection.destination.breaks" type="checkbox" :value="separator.value"> <span>{{ t(separator.label) }}</span>
                </label>
              </div>
            </div>
            <label class="wf-toggle"><input v-model="selection.destination.uniformCase" type="checkbox"> <span>{{ t('Unificar mayúsculas y minúsculas') }}</span></label>
          </fieldset>
          <fieldset class="wf-group">
            <legend>{{ t('Si el archivo de salida ya existe') }}</legend>
            <div class="wf-grid">
              <label class="wf-field">
                <span>{{ t('Un solo video') }}</span>
                <select v-model="selection.destination.single">
                  <option value="ask">{{ t('Preguntar') }}</option><option value="rename">{{ t('Renombrar el nuevo') }}</option><option value="skip">{{ t('Omitir') }}</option><option value="overwrite">{{ t('Sobrescribir') }}</option>
                </select>
              </label>
              <label class="wf-field">
                <span>{{ t('Lote de videos') }}</span>
                <select v-model="selection.destination.batch">
                  <option value="rename">{{ t('Renombrar el nuevo') }}</option><option value="skip">{{ t('Omitir') }}</option><option value="overwrite">{{ t('Sobrescribir') }}</option>
                </select>
              </label>
            </div>
          </fieldset>
        </template>

        <template v-else-if="activeTab === 'video'">
          <fieldset class="wf-group">
            <legend>{{ t('Videos admitidos') }}</legend>
            <label class="wf-field">
              <span>{{ t('Extensiones') }}</span>
              <input v-model.trim="selection.video.extensions" type="text" placeholder="mp4, mkv, mov, webm">
              <small class="wf-help">{{ t('Deja el campo vacío para admitir todas las extensiones compatibles.') }}</small>
            </label>
            <div class="wf-grid wf-grid-three">
              <label class="wf-field"><span>{{ t('Tamaño mínimo (MB)') }}</span><input v-model.number="selection.video.minimumMB" type="number" min="0" max="1000000" step="0.1" required></label>
              <label class="wf-field"><span>{{ t('Duración mínima (min)') }}</span><input v-model.number="selection.video.minimumMinutes" type="number" min="0" max="100000" step="0.1" required></label>
              <label class="wf-field"><span>{{ t('Duración máxima (min)') }}</span><input v-model.number="selection.video.maximumMinutes" type="number" min="0" max="100000" step="0.1" required></label>
            </div>
            <div class="wf-grid">
              <div class="wf-field">
                <label for="wf-video-width">{{ t('Ancho (px)') }}</label>
                <div class="wf-control-row">
                  <select v-model="selection.video.widthOp" :aria-label="t('Comparación de ancho')"><option value="gte">{{ t('Al menos') }}</option><option value="lte">{{ t('Como máximo') }}</option></select>
                  <input id="wf-video-width" v-model.number="selection.video.width" type="number" min="0" max="16384" step="1" required>
                </div>
              </div>
              <div class="wf-field">
                <label for="wf-video-height">{{ t('Alto (px)') }}</label>
                <div class="wf-control-row">
                  <select v-model="selection.video.heightOp" :aria-label="t('Comparación de alto')"><option value="gte">{{ t('Al menos') }}</option><option value="lte">{{ t('Como máximo') }}</option></select>
                  <input id="wf-video-height" v-model.number="selection.video.height" type="number" min="0" max="16384" step="1" required>
                </div>
              </div>
            </div>
            <small class="wf-help">{{ t('Usa 0 para dejar un criterio sin límite.') }}</small>
          </fieldset>
          <fieldset class="wf-group">
            <legend>{{ t('Tramo que se exporta') }}</legend>
            <label class="wf-field">
              <span>{{ t('Intervalo') }}</span>
              <select v-model="selection.video.range"><option value="all">{{ t('Video completo') }}</option><option value="time">{{ t('Por tiempo') }}</option><option value="chapters">{{ t('Por capítulos') }}</option></select>
            </label>
            <template v-if="selection.video.range === 'time'">
              <div class="wf-grid">
                <label class="wf-field"><span>{{ t('Inicio (s)') }}</span><input v-model.number="selection.video.start" type="number" min="0" max="10000000" step="0.1" required></label>
                <label class="wf-field"><span>{{ t('Fin (s)') }}</span><input v-model.number="selection.video.end" type="number" min="0" max="10000000" step="0.1" required></label>
              </div>
              <small class="wf-help">{{ t('Un fin de 0 incluye el resto del video.') }}</small>
            </template>
            <template v-else-if="selection.video.range === 'chapters'">
              <div class="wf-grid">
                <label class="wf-field"><span>{{ t('Primer capítulo') }}</span><input v-model.number="selection.video.firstChapter" type="number" min="1" max="10000" step="1" required></label>
                <label class="wf-field"><span>{{ t('Último capítulo') }}</span><input v-model.number="selection.video.lastChapter" type="number" min="0" max="10000" step="1" required></label>
              </div>
              <small class="wf-help">{{ t('Usa 0 para incluir hasta el último capítulo.') }}</small>
            </template>
          </fieldset>
        </template>

        <template v-else-if="activeTab === 'tracks'">
          <fieldset class="wf-group">
            <legend>{{ t('Pistas de audio') }}</legend>
            <label class="wf-field">
              <span>{{ t('Selección de audio') }}</span>
              <select v-model="selection.audio.mode">
                <option value="rules">{{ t('Según los ajustes de codificación') }}</option>
                <option v-for="modeOption in trackSelectionModes" :key="modeOption.value" :value="modeOption.value">{{ t(modeOption.label) }}</option>
              </select>
            </label>
            <div v-if="selection.audio.mode !== 'none'" class="wf-grid">
              <label v-if="selection.audio.mode === 'index'" class="wf-field">
                <span>{{ t('Números de pista') }}</span><input id="workflow-audio-indices" v-model.trim="selection.audio.indices" type="text" :aria-invalid="checkedIndices && invalidIndices === 'audio' || undefined" placeholder="1, 3-5">
              </label>
              <label v-if="selection.audio.mode === 'language'" class="wf-field">
                <span>{{ t('Idiomas') }}</span><input v-model.trim="selection.audio.languages" type="text" placeholder="spa, eng">
              </label>
              <label v-if="selection.audio.mode==='language'" class="wf-field"><span>{{ t('Coincidencias por idioma') }}</span><select v-model="selection.audio.languageMatches"><option value="all">{{ t('Todas las pistas') }}</option><option value="first">{{ t('Primera pista') }}</option></select></label>
              <label class="wf-field"><span>{{ t('Orden de idiomas') }}</span><input v-model.trim="selection.audio.prioritize" type="text" placeholder="spa, eng"></label>
              <label class="wf-field"><span>{{ t('Nombres de salida') }}</span><input v-model.trim="selection.audio.names" type="text" :placeholder="t('Español, Inglés')"></label>
            </div>
          </fieldset>
          <fieldset class="wf-group">
            <legend>{{ t('Subtítulos') }}</legend>
            <label class="wf-field">
              <span>{{ t('Selección de subtítulos') }}</span>
              <select v-model="selection.subtitles.mode">
                <option v-for="modeOption in trackSelectionModes" :key="modeOption.value" :value="modeOption.value">{{ t(modeOption.label) }}</option>
              </select>
            </label>
            <template v-if="selection.subtitles.mode !== 'none'">
              <div class="wf-grid">
                <label v-if="selection.subtitles.mode === 'index'" class="wf-field">
                  <span>{{ t('Números de pista') }}</span><input id="workflow-subtitles-indices" v-model.trim="selection.subtitles.indices" type="text" :aria-invalid="checkedIndices && invalidIndices === 'subtitles' || undefined" placeholder="1, 3-5">
                </label>
                <label v-if="selection.subtitles.mode === 'language'" class="wf-field">
                  <span>{{ t('Idiomas') }}</span><input v-model.trim="selection.subtitles.languages" type="text" placeholder="spa, eng">
                </label>
                <label v-if="selection.subtitles.mode==='language'" class="wf-field"><span>{{ t('Coincidencias por idioma') }}</span><select v-model="selection.subtitles.languageMatches"><option value="all">{{ t('Todas las pistas') }}</option><option value="first">{{ t('Primera pista') }}</option></select></label>
                <label class="wf-field"><span>{{ t('Orden de idiomas') }}</span><input v-model.trim="selection.subtitles.prioritize" type="text" placeholder="spa, eng"></label>
                <label class="wf-field"><span>{{ t('Nombres de salida') }}</span><input v-model.trim="selection.subtitles.names" type="text" :placeholder="t('Español, Inglés')"></label>
                <label class="wf-field">
                  <span>{{ t('Incrustar en la imagen') }}</span>
                  <select v-model="selection.subtitles.burn"><option value="none">{{ t('Ninguno') }}</option><option value="first">{{ t('Primer subtítulo seleccionado') }}</option></select>
                </label>
              </div>
              <div class="wf-grid">
                <label class="wf-toggle"><input v-model="selection.subtitles.forced" type="checkbox"> <span>{{ t('Solo pistas marcadas como forzadas') }}</span></label>
                <label class="wf-toggle"><input v-model="selection.subtitles.default" type="checkbox"> <span>{{ t('Marcar la primera pista como predeterminada') }}</span></label>
                <label class="wf-toggle">
                  <input v-model="selection.subtitles.foreign" type="checkbox">
                  <span>{{ t('Añadir subtítulos si el audio está en otro idioma') }}<small class="wf-help">{{ t('Compara el idioma de la pista con tu orden de idiomas.') }}</small></span>
                </label>
                <label class="wf-toggle"><input v-model="selection.subtitles.external" type="checkbox"> <span>{{ t('Incluir subtítulos externos con el mismo nombre') }}</span></label>
                <template v-if="selection.subtitles.external">
                  <label class="wf-field"><span>{{ t('Codificación del texto') }}</span><select v-model="selection.subtitles.encoding"><option value="auto">{{ t('Automático') }}</option><option v-for="enc in ['utf-8','windows-1252','iso-8859-1','utf-16le','utf-16be']" :key="enc" :value="enc">{{ enc.toUpperCase() }}</option></select></label>
                  <label class="wf-field"><span>{{ t('Desfase externo (ms)') }}</span><input type="number" v-model.number="selection.subtitles.offsetMs" min="-600000" max="600000" required></label>
                </template>
              </div>
            </template>
          </fieldset>
          <fieldset class="wf-group">
            <legend>{{ t('Etiquetas') }}</legend>
            <label class="wf-toggle"><input v-model="selection.metadata" type="checkbox"> <span>{{ t('Conservar metadatos de la fuente') }}</span></label>
          </fieldset>
        </template>

        <template v-else-if="activeTab === 'automation'">
          <fieldset class="wf-group">
            <legend>{{ t('Al añadir videos') }}</legend>
            <label class="wf-field">
              <span>{{ t('Preajuste de codificación') }}</span>
              <select v-model="selection.automation.presetId">
                <option value="">{{ t('Ajustes actuales') }}</option>
                <option v-for="presetOption in encoderPresets" :key="presetOption.id" :value="presetOption.id">{{ presetOption.name }}</option>
              </select>
            </label>
            <label class="wf-toggle"><input v-model="selection.automation.autoQueue" type="checkbox"> <span>{{ t('Añadir automáticamente a la cola') }}</span></label>
            <label class="wf-toggle"><input v-model="selection.automation.autoStart" type="checkbox"> <span>{{ t('Iniciar la compresión automáticamente') }}</span></label>
          </fieldset>
          <fieldset class="wf-group">
            <legend>{{ t('Al terminar la compresión') }}</legend>
            <div class="wf-grid">
              <label class="wf-field">
                <span>{{ t('Acción con la salida') }}</span>
                <select v-model="selection.automation.after">
                  <option value="none">{{ t('No hacer nada') }}</option><option value="open">{{ t('Abrir el video') }}</option><option value="folder">{{ t('Mostrar el archivo en la carpeta') }}</option>
                </select>
              </label>
              <label class="wf-field">
                <span>{{ t('Archivo original') }}</span>
                <select v-model="selection.automation.sourceAction"><option value="keep">{{ t('Conservar') }}</option><option value="trash">{{ t('Mover a la papelera') }}</option></select>
              </label>
            </div>
            <p v-if="selection.automation.sourceAction === 'trash'" class="wf-help">{{ t('El original se envía a la papelera después de guardar correctamente el video comprimido.') }}</p>
          </fieldset>
        </template>
      </section>
    </div>

    <footer class="wf-footer">
      <button type="button" class="wf-button wf-reset" @click="checkedIndices = false; emit('reset')"><RotateCcw :size="15" /> {{ t('Restablecer') }}</button>
      <div class="wf-footer-actions">
        <button type="button" class="wf-button" @click="emit('close')">{{ t('Cancelar') }}</button>
        <button type="submit" class="wf-button wf-apply"><Check :size="17" /> {{ t('Aplicar ajustes') }}</button>
      </div>
    </footer>
  </form>
</template>

<style scoped>
.workflow-settings {
  --surface: var(--wf-surface, #fff);
  --canvas: var(--wf-canvas, #faf8fe);
  --text: var(--wf-text, #28223b);
  --muted: var(--wf-muted, #6e6485);
  --line: var(--wf-line, #eae4f2);
  --accent: var(--wf-accent, #6541ce);
  --tint: var(--wf-tint, #f1eaff);
  --field: var(--wf-field, #fdfbff);
  display: grid;
  grid-template-rows: auto auto minmax(0, 1fr) auto;
  width: 100%;
  height: min(660px, calc(100dvh - 45px));
  background: var(--surface);
  color: var(--text);
  font-size: 13px;
}

.wf-header,
.wf-footer {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 14px 19px;
}

.wf-header {
  border-bottom: 1px solid var(--line);
}

.wf-heading-icon {
  display: grid;
  flex: 0 0 40px;
  width: 40px;
  height: 40px;
  place-items: center;
  border: 1px solid var(--line);
  border-radius: 11px;
  background: var(--tint);
  color: var(--accent);
}

.wf-header h2 {
  flex: 1;
  margin: 0;
  font-size: 22px;
  font-weight: 760;
  letter-spacing: -.05em;
}

.wf-main {
  grid-row: 3;
  display: grid;
  grid-template-columns: 170px minmax(0, 1fr);
  min-height: 0;
}

.wf-tabs {
  display: grid;
  align-content: start;
  gap: 4px;
  min-width: 0;
  padding: 15px 10px;
  border-right: 1px solid var(--line);
  background: var(--canvas);
}

.wf-tab {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 40px;
  padding: 6px 9px;
  border: 1px solid transparent;
  border-radius: 8px;
  background: transparent;
  color: var(--muted);
  font-size: 12px;
  font-weight: 620;
  line-height: 1.2;
  text-align: left;
}

.wf-tab:hover,
.wf-tab[aria-selected="true"] {
  background: var(--tint);
  color: var(--accent);
}

.wf-tab[aria-selected="true"] {
  border-color: var(--line);
}

.wf-panel {
  min-width: 0;
  min-height: 0;
  padding: 21px 24px 24px;
  overflow: auto;
  overscroll-behavior: contain;
  scrollbar-gutter: stable;
}

.wf-panel h3 {
  margin: 0 0 17px;
  font-size: 19px;
  font-weight: 760;
  letter-spacing: -.04em;
}

.wf-group {
  display: grid;
  gap: 13px;
  min-width: 0;
  margin: 0 0 17px;
  padding: 14px 15px;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--surface);
}

.wf-group:last-child {
  margin-bottom: 0;
}

.wf-group legend {
  padding: 0 4px;
  color: var(--muted);
  font-size: 12px;
  font-weight: 730;
}

.wf-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 11px;
}

.wf-grid-three {
  grid-template-columns: repeat(3, minmax(0, 1fr));
}

.wf-field {
  display: grid;
  align-content: start;
  gap: 6px;
  min-width: 0;
  font-size: 12px;
  font-weight: 630;
}

.wf-field select,
.wf-field input:not([type="checkbox"]),
.wf-profile-select select,
.wf-profile-editor input {
  min-width: 0;
  min-height: 36px;
  padding: 0 9px;
  border: 1px solid var(--line);
  border-radius: 7px;
  background: var(--field);
  color: var(--text);
  font-size: 12px;
  font-weight: 520;
}

.wf-field input::placeholder,
.wf-profile-editor input::placeholder {
  color: var(--muted);
}

.wf-control-row {
  display: flex;
  align-items: stretch;
  gap: 7px;
  min-width: 0;
}

.wf-control-row > input,
.wf-control-row > .wf-field,
.wf-control-row > .wf-path-label {
  flex: 1;
}

.wf-path-label {
  display: flex;
  min-width: 0;
  align-items: center;
  padding: 0 9px;
  overflow: hidden;
  border: 1px solid var(--line);
  border-radius: 7px;
  background: var(--field);
  color: var(--muted);
  white-space: nowrap;
}

.wf-path-label span {
  overflow: hidden;
  text-overflow: ellipsis;
}

.wf-toggle {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  min-width: 0;
  font-size: 12px;
  font-weight: 630;
  line-height: 1.4;
}

.workflow-settings input[type="checkbox"] {
  flex: 0 0 15px;
  width: 15px;
  height: 15px;
  margin: 1px 0 0;
  accent-color: var(--accent);
}

.wf-toggle span {
  display: grid;
  gap: 3px;
}

.wf-help {
  color: var(--muted);
  font-size: 11px;
  font-weight: 500;
  line-height: 1.4;
}

.wf-help code {
  color: var(--accent);
}

.wf-chip {
  min-height: 30px;
  align-items: center;
  padding: 4px 8px;
  border: 1px solid var(--line);
  border-radius: 6px;
  background: var(--field);
}

.wf-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 7px;
}

.wf-output-preview {
  display: grid;
  gap: 5px;
  min-width: 0;
  padding: 9px 10px;
  border: 1px solid var(--line);
  border-radius: 7px;
  background: var(--canvas);
  color: var(--muted);
  font-size: 11px;
}

.wf-output-preview strong {
  overflow: hidden;
  color: var(--text);
  font-size: 12px;
  font-weight: 650;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.wf-status {
  margin: 0;
  color: var(--muted);
  font-size: 11px;
  line-height: 1.4;
}

.wf-status.wf-danger {
  color: var(--wf-danger, #a34555);
}

.wf-issue {
  margin: 0 0 12px;
  padding: 8px 10px;
  border: 1px solid var(--line);
  border-radius: 7px;
  background: var(--canvas);
  color: var(--wf-danger, #a34555);
  font-size: 11px;
  line-height: 1.4;
}

.wf-button,
.wf-icon-button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 35px;
  padding: 0 10px;
  border: 1px solid var(--line);
  border-radius: 7px;
  background: var(--surface);
  color: var(--text);
  font-size: 11.5px;
  font-weight: 670;
  line-height: 1.25;
  white-space: nowrap;
}

.wf-button:hover:not(:disabled),
.wf-icon-button:hover:not(:disabled) {
  background: var(--tint);
  color: var(--accent);
}

.wf-button:disabled,
.wf-icon-button:disabled,
.wf-toggle:has(input:disabled) {
  opacity: .53;
}

.wf-icon-button {
  width: 34px;
  padding: 0;
  color: var(--muted);
}

.wf-close {
  border-color: transparent;
  background: transparent;
}

.wf-button.wf-danger {
  border-color: var(--line);
  color: var(--wf-danger, #a34555);
}

.wf-footer {
  grid-row: 4;
  justify-content: space-between;
  border-top: 1px solid var(--line);
  background: var(--canvas);
}

.wf-footer-actions,
.wf-profile-buttons {
  display: flex;
  align-items: center;
  gap: 7px;
}

.wf-reset {
  padding-left: 4px;
  border-color: transparent;
  background: transparent;
  color: var(--muted);
}

.wf-apply {
  border-color: #7650ed;
  background: linear-gradient(160deg, #865ef9, #6d46e8);
  color: #fff;
  box-shadow: 0 2px 6px #603db32b;
}

.wf-apply:hover:not(:disabled) {
  background: linear-gradient(160deg, #7548f0, #5e37d7);
  color: #fff;
}

.wf-profile-area {
  grid-row: 2;
  display: grid;
  gap: 7px;
  min-width: 0;
  padding: 10px 19px;
  border-bottom: 1px solid var(--line);
  background: var(--canvas);
}

.wf-profile-bar,
.wf-profile-editor {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
}

.wf-profile-select {
  display: flex;
  flex: 1;
  align-items: center;
  gap: 9px;
  min-width: 0;
  max-width: 370px;
  color: var(--muted);
  font-size: 12px;
  font-weight: 700;
}

.wf-select {
  position: relative;
  display: block;
  flex: 1;
  min-width: 0;
}

.wf-select > select {
  width: 100%;
  padding-right: 25px;
  appearance: none;
  text-overflow: ellipsis;
}

.wf-select > svg {
  position: absolute;
  top: 50%;
  right: 7px;
  transform: translateY(-50%);
  pointer-events: none;
}

.wf-profile-editor {
  justify-content: flex-start;
  flex-wrap: wrap;
  padding: 7px 8px;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--field);
  font-size: 12px;
}

.wf-profile-editor input {
  flex: 1;
  min-width: 75px;
}

.wf-profile-editor .wf-status {
  flex-basis: 100%;
}

.wf-info-grid {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1.3fr);
  gap: 9px 13px;
  margin: 0;
}

.wf-info-grid dt {
  color: var(--muted);
}

.wf-info-grid dd {
  min-width: 0;
  margin: 0;
  overflow-wrap: anywhere;
  user-select: text;
  font-weight: 640;
}

@media (max-width: 650px) {
  .wf-main {
    grid-template-columns: minmax(0, 1fr);
    grid-template-rows: auto minmax(0, 1fr);
  }

  .wf-tabs {
    grid-auto-columns: minmax(0, 1fr);
    grid-auto-flow: column;
    gap: 3px;
    padding: 6px;
    border-right: 0;
    border-bottom: 1px solid var(--line);
  }

  .wf-tab {
    flex-direction: column;
    justify-content: center;
    gap: 3px;
    min-height: 49px;
    padding: 4px;
    font-size: 10px;
    text-align: center;
  }

  .wf-panel {
    padding: 15px 13px 18px;
  }

  .wf-header,
  .wf-footer,
  .wf-profile-area {
    padding-right: 12px;
    padding-left: 12px;
  }

  .wf-grid-three {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}

@media (max-width: 410px) {
  .wf-header h2 {
    font-size: 18px;
  }

  .wf-profile-bar {
    flex-wrap: wrap;
  }

  .wf-profile-select {
    flex-basis: 100%;
  }

  .wf-grid,
  .wf-grid-three {
    grid-template-columns: minmax(0, 1fr);
  }

  .wf-button {
    padding: 0 7px;
    font-size: 10.5px;
  }
}
</style>
