const { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, net, Notification, powerMonitor, protocol, shell, Tray } = require('electron')
const { spawn, execFile } = require('node:child_process')
const { powerSaveBlocker } = require('electron')
const { createHash, randomUUID } = require('node:crypto')
const fs = require('node:fs/promises')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
// The installed edition carries both tools, outside app.asar for native execution.
// Only development builds accept tool paths from the environment.
if (app.isPackaged) {
  // Windows associates child processes with the app by executable name.
  // File descriptions distinguish the encoder and inspector inside the group.
  const motor = path.join(process.resourcesPath, 'motor')
  process.env.FRAMEPRESS_FFMPEG = path.join(motor, 'NeonCompress.exe')
  process.env.FRAMEPRESS_FFPROBE = path.join(motor, 'ffprobe', 'NeonCompress.exe')
}
const { compressVideo, getEncoderCapabilities, getTrackPlan, probeVideo } = require('./ffmpeg.cjs')
const { previewFrame } = require('./media-options.cjs')
const selection = require('./selection.cjs')
const { planDestinations, invalidPlanMessage } = require('./destination-plan.cjs')
const { readDvd, isDvdDestination } = require('./dvd.cjs')
const { productName, setDesktopIdentity, createPathAuthority, workflowStatus, workflowInfo, watchInputFolder, isStagingMedia, watchedMedia, createMinimizeController } = require('./runtime.cjs')
const { version: appVersion } = require('../package.json')
const { createNativeLocale } = require('./locale.cjs')
const { createEngine } = require('./engine.cjs')
const { createRecovery, discVersion } = require('./recovery.cjs')
const { fileVersion, fileIdentity, describeFile, directoryIdentity, samePublishedFile, sealFile, removeVerifiedBackup } = require('./file-identity.cjs')
const { queueItems, boundedJSON, inspectInstaller } = require('./portable.cjs')
const { createThumbnail } = require('./ffmpeg.cjs')
const { abortable } = require('./abort.cjs')
const { createLocalControl } = require('./local-control.cjs')
let stopLocal
const localRequests = new Map()
function askDesktop(action, video) {
  const id = randomUUID()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { localRequests.delete(id); reject(new Error('TIMEOUT')) }, 10000)
    localRequests.set(id, response => {
      clearTimeout(timer)
      localRequests.delete(id)
      if (response?.error) reject(new Error(response.error))
      else resolve(response?.value)
    })
    sendToWindow('local-command', { id, action, video })
  })
}
async function localCommand(command, file) {
  if (!stopLocal || quitting) throw new Error('DISABLED')
  if (!file) return askDesktop(command)
  const existing = knownFiles.get(knownFileIds.get(file))
  if (existing) await verifyImportedSource(existing)
  else {
    const { response } = await dialog.showMessageBox(mainWindow, {
      type: 'question', message: t('¿Permitir que la consola local analice este vídeo?'), detail: file,
      buttons: [t('Cancelar'), t('Permitir')], defaultId: 0, cancelId: 0,
    })
    if (response !== 1 || !stopLocal) throw new Error('CANCELLED')
    if (await fs.realpath(file) !== file || !(await fs.lstat(file)).isFile()) throw new Error('INVALID_SOURCE')
  }
  const video = existing || { ...await probeVideo(file, { deferThumbnail: true }), id: randomUUID(), sourceVersion: await fileVersion(file) }
  const { name, size, duration, width, height, audioTracks, subtitleTracks } = video
  const info = { name, size, duration, width, height, audioTracks, subtitleTracks }
  if (command === 'analyze') return info
  if (!stopLocal) throw new Error('DISABLED')
  const request = await askDesktop('plan', video)
  const plan = await getTrackPlan(video, request)
  if (command === 'dry-run') return { ...info, plan }
  if (!stopLocal) throw new Error('DISABLED')
  knownFileIds.set(file, video.id)
  knownFiles.set(video.id, video)
  const added = await askDesktop('add', video)
  if (added && rememberSourcePaths()) await pathAuthority.rememberSources([video])
  return { added, plan }
}
const { createEncodedPreview, createOutputComparison } = require('./preview-clips.cjs')
const { createPreviewReceipts, dvdIdentity } = require('./preview-receipts.cjs')

const rendererRoot = path.resolve(__dirname, '../.output/public')
const { setPreference, t, diagnostic, currentLocale } = createNativeLocale()
const appUrl = 'framepress://app/'
const devUrl = readDevUrl()
const supportedExtensions = require('../shared/video-extensions.json')

let mainWindow
let defaultFolder
let activePreview
let previewReceipts
let pathAuthority
let engine, recovery
let quitting = false
let finalizingExit = false
let exitReady = false
let runtimePreferences = {}
let stopWatching
let watcherToken = 0
let watcherRequest = 0
let lastLogFolder
let lastOutputFolder
const knownFiles = new Map()
const knownFileIds = new Map()
const jobs = new Map()
let destinationPlan
let planningDestinations = false
const stagingOutputs = new Map()
function isPendingPublication(target, identity) {
  return [...(stagingOutputs.get(target)?.values() ?? [])].includes(identity)
}
let scanController, sleepBlock, queuePaused = false, batchActive = false
function syncSleep() {
  const active = !quitting && !queuePaused && runtimePreferences.process?.preventSleep !== false &&
    [...jobs.values()].some(job => !job.diskPaused)
  if (active && sleepBlock === undefined) sleepBlock = powerSaveBlocker.start('prevent-app-suspension')
  if (!active && sleepBlock !== undefined) {
    powerSaveBlocker.stop(sleepBlock)
    sleepBlock = undefined
  }
}
function confirmExit() {
  if (quitting || (!jobs.size && !batchActive)) return true
  const choice = dialog.showMessageBoxSync(mainWindow, {
    type: 'warning', title: productName, message: t('¿Detener la compresión y cerrar NeonCompress?'),
    detail: rememberSourcePaths() ? t('Se guardarán los pendientes. Al reanudar, cada trabajo interrumpido comenzará de nuevo.')
      : t('Se conservarán los vídeos ya terminados. Los trabajos interrumpidos tendrán que empezar de nuevo.'),
    buttons: [t('Seguir comprimiendo'), rememberSourcePaths() ? t('Guardar pendientes y salir') : t('Salir sin guardar la cola')],
    defaultId: 0, cancelId: 0, noLink: true,
  })
  if (!choice) return false
  quitting = true
  return true
}
const completedJobs = new Map()
const minimizeController = createMinimizeController({ nativeImage, Tray, Menu, translate: t })

const folderTitles = {
  output: 'Seleccionar carpeta de salida', logs: 'Seleccionar carpeta de registros',
  previews: 'Seleccionar carpeta de vistas previas', watch: 'Seleccionar carpeta vigilada',
}

let identityError
try { setDesktopIdentity(app) } catch (error) { identityError = error }
protocol.registerSchemesAsPrivileged([{
  scheme: 'framepress',
  privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true },
}])

function readDevUrl() {
  if (app.isPackaged || !process.env.FRAMEPRESS_DEV_URL) return null
  const url = new URL(process.env.FRAMEPRESS_DEV_URL)
  if (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) return url
  throw new Error('FRAMEPRESS_DEV_URL debe usar HTTP en una dirección local.')
}

function validRendererUrl(value) {
  try {
    const url = new URL(value)
    if (devUrl) return url.origin === devUrl.origin
    return url.protocol === 'framepress:' && url.hostname === 'app'
  } catch {
    return false
  }
}

function assertRenderer(event) {
  const frame = event.senderFrame
  if (!mainWindow || event.sender !== mainWindow.webContents || !frame || frame.parent || !validRendererUrl(frame.url)) {
    throw new Error('La solicitud no proviene de la ventana de NeonCompress.')
  }
}

function handle(channel, handler) {
  ipcMain.handle(`framepress:${channel}`, async (event, ...args) => {
    try {
      assertRenderer(event)
      return await handler(...args)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const translated = diagnostic(message)
      if (translated !== message) throw new Error(translated)
      throw error
    }
  })
}

function insideFolder(root, file) {
  const relative = path.relative(root, file)
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

function assetPath(url, root) {
  const asset = decodeURIComponent(new URL(url).pathname)
  if (!asset.startsWith('/') || /[\\:\x00-\x1f]/.test(asset) || asset.split('/').some(part => /[. ]$/.test(part))) return null
  const candidate = path.resolve(root, `.${asset}`)
  if (!insideFolder(root, candidate)) return null
  return asset.endsWith('/') ? path.join(candidate, 'index.html') : candidate
}

async function installAppProtocol() {
  const root = await fs.realpath(rendererRoot)
  const index = await fs.readFile(path.join(root, 'index.html'), 'utf8')
  const inlineScripts = [...index.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)]
    .map(match => `'sha256-${createHash('sha256').update(match[1]).digest('base64')}'`)
  const csp = [
    "default-src 'self'",
    ["script-src 'self'", ...new Set(inlineScripts)].join(' '),
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "media-src 'self' blob: data:",
    "object-src 'none'",
    "frame-src 'none'",
    "frame-ancestors 'none'",
    "form-action 'none'",
    "base-uri 'self'",
  ].join('; ')

  protocol.handle('framepress', async request => {
    if (!validRendererUrl(request.url)) return new Response(null, { status: 403 })
    try {
      const candidate = assetPath(request.url, root)
      if (!candidate) return new Response(null, { status: 403 })
      const file = await fs.realpath(candidate)
      if (!insideFolder(root, file)) return new Response(null, { status: 403 })
      if (!(await fs.stat(file)).isFile()) return new Response(null, { status: 404 })
      const response = await net.fetch(pathToFileURL(file).href)
      if (!file.endsWith('.html')) return response
      const headers = new Headers(response.headers)
      headers.set('Content-Security-Policy', csp)
      headers.set('Referrer-Policy', 'no-referrer')
      headers.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), display-capture=()')
      return new Response(response.body, { status: response.status, headers })
    } catch {
      return new Response(null, { status: 404 })
    }
  })
}

async function createWindow() {
  const window = new BrowserWindow({
    width: 1440,
    height: 940,
    minWidth: 850,
    minHeight: 620,
    frame: false,
    backgroundColor: '#151a22',
    title: productName,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      devTools: !app.isPackaged,
    },
  })
  mainWindow = window
  minimizeController.attach(window)

  for (const event of ['maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen']) {
    window.on(event, () => sendToWindow('window-expanded', isExpanded(window)))
  }
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', (event, url) => {
    if (!validRendererUrl(url)) event.preventDefault()
  })
  window.once('ready-to-show', () => window.show())
  window.on('close', event => { if (!confirmExit()) event.preventDefault() })
  window.on('closed', () => {
    stopWatching?.()
    stopWatching = undefined
    watcherToken = ++watcherRequest
    mainWindow = undefined
  })

  await window.loadURL(devUrl?.href || appUrl)
}

function isExpanded(window) {
  return window.isMaximized() || window.isFullScreen()
}

function sendToWindow(channel, message) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(`framepress:${channel}`, message)
}

function rememberSourcePaths() {
  return runtimePreferences.advanced?.rememberSources === true || runtimePreferences.advanced?.resumeQueue === true
}

async function importEntries(entries, ingest, { restoring = false, watching = false, signal, report } = {}) {
  const videos = []
  const errors = []
  const failures = []
  for (let offset = 0; offset < entries.length; offset += 4) {
    if (signal?.aborted) break
    const batch = entries.slice(offset, offset + 4)
    const results = await Promise.allSettled(batch.map(async ({ path: filePath, importRoot, sourceVersion: approvedVersion, partialSource, signature }) => {
      if (typeof filePath !== 'string' || !path.isAbsolute(filePath) || isStagingMedia(filePath)) throw new Error('Ruta de archivo inválida.')
      const absolutePath = await abortable(signal, () => fs.realpath(filePath))
      if (path.relative(absolutePath, filePath)) throw new Error('La ubicación autorizada del video cambió.')
      const current = await abortable(signal, () => fileIdentity(absolutePath))
      const sourceVersion = current?.version
      if (watching) {
        if (sourceVersion !== signature) throw new Error('El video de origen ha cambiado. Vuelve a añadirlo antes de comprimir.')
        if (pathAuthority.isCurrentOutput(absolutePath, sourceVersion) || isPendingPublication(absolutePath, current?.identity)) return undefined
      }
      const video = await probeVideo(absolutePath, { signal, deferThumbnail: true })
      await abortable(signal, () => verifyImportedSource({ path: absolutePath, sourceVersion }))
      if (!selection.matchesVideo(video, ingest)) return undefined
      const previous = knownFiles.get(knownFileIds.get(absolutePath))
      const id = previous?.sourceVersion === sourceVersion ? previous.id : randomUUID()
      const autoEligible = !restoring || sourceVersion === approvedVersion
      const record = { id, ...video, importRoot: importRoot ?? previous?.importRoot, sourceVersion, autoEligible,
        ...((partialSource || !watchedMedia(absolutePath)) && { partialSource: true, autoEligible: false }) }
      knownFileIds.set(absolutePath, id)
      knownFiles.set(id, { ...record, authorized: !restoring || autoEligible || previous?.authorized === true && previous.id === id })
      return record
    }))

    results.forEach((result, index) => {
      if (result.status === 'fulfilled') {
        if (result.value) videos.push(result.value)
      } else {
        if (signal?.aborted) return
        const file = batch[index].path
        if (watching) failures.push(file)
        errors.push(`${path.basename(file)} — ${diagnostic(result.reason.message)}`)
      }
    })
    if (!signal?.aborted) report?.(offset + batch.length, entries.length, videos.length)
  }
  if (ingest?.order === 'alphabetical') videos.sort((a, b) => a.name.localeCompare(b.name, currentLocale(), { numeric: true }))
  if (!restoring && rememberSourcePaths() && videos.length) await pathAuthority.rememberSources(videos)
  return { videos, errors, ...(watching ? { failures } : {}) }
}

async function foregroundScan(run) {
  if (scanController) throw new Error(t('Ya hay un análisis en curso.'))
  const controller = scanController = new AbortController()
  const report = (done, total, accepted) => sendToWindow('scan', { done, total, accepted })
  report(0, 0, 0)
  try {
    const result = await run(controller.signal, report)
    return { ...result, cancelled: controller.signal.aborted }
  } catch (error) {
    if (controller.signal.aborted) return { videos: [], errors: [], cancelled: true }
    throw error
  } finally { scanController = undefined }
}

async function importFiles(filePaths, ingest) {
  if (!Array.isArray(filePaths)) throw new Error('La lista de archivos no es válida.')
  return foregroundScan(async (signal, report) => {
    const discarded = { size: 0, format: 0, unavailable: 0, filters: 0 }
    const entries = await selection.discoverVideos(filePaths, ingest, { signal, discard: key => { discarded[key]++ } })
    const result = { videos: [], errors: [], discarded }
    for (let i = 0; i < entries.length && !signal.aborted;) {
      const entry = entries[i]
      let end = i + 1
      if (!entry.dvd) while (end < entries.length && !entries[end].dvd) end++
      const part = entry.dvd ? await importDvd(entry.path, ingest, undefined, signal, report, { importRoot: entry.importRoot, discovered: true })
        : await importEntries(entries.slice(i, end), ingest, { signal, report: (n, _, count) => report(i + n, entries.length, result.videos.length + count) })
      result.videos.push(...part.videos)
      result.errors.push(...part.errors)
      if (signal.aborted) break
      discarded.filters += entry.dvd ? part.filtered || 0 : end - i - part.videos.length - part.errors.length
      i = end
      report(i, entries.length, result.videos.length)
    }
    return result
  })
}

async function opticalDrive(marker) {
  if (process.platform !== 'win32') return
  const root = path.parse(marker).root.toUpperCase()
  if (!/^[A-Z]:\\$/.test(root)) return
  const ps = path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe')
  const drives = await new Promise(resolve => execFile(ps, ['-NoProfile', '-NonInteractive', '-Command',
    '[System.IO.DriveInfo]::GetDrives() | Where-Object DriveType -eq CDRom | ForEach-Object Name'],
    { windowsHide: true, timeout: 5000 }, (_, stdout) => resolve(stdout || '')))
  if (drives.toUpperCase().split(/\s+/).includes(root)) return root
}

async function importDvd(folder, ingest, expectedMarker, signal, report, { importRoot, sourceVersion: approvedVersion, discovered } = {}) {
  const videos = []
  const errors = []
  let filtered = 0
  try {
    const disc = await readDvd(folder, { signal })
    if (discovered && path.relative(folder, path.dirname(disc.marker))) throw new Error('La ubicación autorizada del DVD cambió.')
    const physicalDrive = await abortable(signal, () => opticalDrive(disc.marker))
    if (expectedMarker && disc.marker !== expectedMarker) throw new Error('La ubicación autorizada del DVD cambió.')
    errors.push(...disc.errors.map(error => `DVD #${error.title} — ${diagnostic(error.message)}`))
    const version = disc.titles.length ? await abortable(signal, () => discVersion(disc.titles[0], fileVersion)) : undefined
    let n = 0
    for (const dvd of disc.titles) {
      if (signal?.aborted) break
      report?.(n++, disc.titles.length, videos.length)
      if (physicalDrive) dvd.physicalDrive = physicalDrive
      try {
        const video = await probeVideo(dvd.marker, { dvd, signal, deferThumbnail: true })
        if (!selection.matchesVideo(video, ingest)) {
          filtered++
          continue
        }
        const key = `dvd:${dvd.number}:${dvd.marker}`
        const previous = knownFiles.get(knownFileIds.get(key))
        const id = previous?.sourceVersion === version ? previous.id : randomUUID()
        const autoEligible = !expectedMarker || (Boolean(version) && version === approvedVersion)
        const record = { id, ...video, physicalDrive, importRoot: importRoot ?? previous?.importRoot, sourceVersion: version, autoEligible }
        knownFileIds.set(key, id)
        knownFiles.set(id, { ...record, dvd, authorized: !expectedMarker || autoEligible || previous?.authorized === true && previous.id === id })
        videos.push(record)
      } catch (error) {
        if (!signal?.aborted) errors.push(`DVD #${dvd.number} — ${diagnostic(error.message)}`)
      }
    }
    if (!expectedMarker && rememberSourcePaths() && videos.length) await pathAuthority.rememberSources(videos)
  } catch (error) {
    if (!signal?.aborted) errors.push(diagnostic(error.message))
  }
  return { videos, errors, filtered }
}

async function chooseFolder(kind) {
  if (!Object.hasOwn(folderTitles, kind)) throw new Error('Elige un tipo de carpeta válido.')
  const result = await dialog.showOpenDialog(mainWindow, {
    title: t(folderTitles[kind]),
    defaultPath: kind === 'output' ? defaultFolder : undefined,
    properties: ['openDirectory', 'createDirectory'],
  })
  if (result.canceled) return null
  return pathAuthority.grantFolder(kind, result.filePaths[0])
}

async function chooseWorkflowFile(kind) {
  if (!['player', 'sound'].includes(kind)) throw new Error('Elige un tipo de archivo válido.')
  const result = await dialog.showOpenDialog(mainWindow, {
    title: t(kind === 'sound' ? 'Seleccionar sonido WAV' : 'Seleccionar reproductor de video'),
    properties: ['openFile'],
    filters: kind === 'sound' ? [{ name: t('Audio WAV'), extensions: ['wav'] }]
      : process.platform === 'win32' ? [{ name: t('Programas'), extensions: ['exe'] }] : undefined,
  })
  if (result.canceled) return null
  return pathAuthority.grantFile(kind, result.filePaths[0])
}

async function setRuntimePrefs(preferences) {
  runtimePreferences = preferences && typeof preferences === 'object' ? preferences : {}
  setPreference(runtimePreferences.general?.language, app.getPreferredSystemLanguages())
  minimizeController.setPolicy(runtimePreferences.general?.minimize)
  if (runtimePreferences.advanced?.localControl === true) {
    if (!stopLocal) stopLocal = await createLocalControl(app.getPath('userData'), localCommand)
  } else if (stopLocal) {
    const stop = stopLocal
    stopLocal = undefined
    await stop()
  }
  if (rememberSourcePaths()) await pathAuthority.rememberSources([...knownFiles.values()].filter(video => video.authorized))
  else {
    await pathAuthority.clearSources()
    await recovery.clear()
    await resultReceipts().forgetSources()
    for (const video of knownFiles.values()) video.authorized = false
  }
}

function knownSourceDirectory(folder) {
  return [...knownFiles.values()].some(video => !video.dvd && (sourceDestination(video) === folder || video.importRoot === folder))
}

function sourceDestination(video) {
  return path.dirname(video.path)
}

function protectedPaths() {
  const paths = new Set()
  for (const source of knownFiles.values()) {
    paths.add(source.path)
    for (const file of source.dvd?.protectedPaths || []) paths.add(file)
  }
  return [...paths]
}

async function outputLocation(video, request, cache) {
  const destination = request.selection?.destination
  const besideSource = !video.dvd && destination?.sourceFolder === true
  const requestedFolder = destination?.folder || request.folder || defaultFolder
  let folder = besideSource ? sourceDestination(video) : cache?.get(requestedFolder)
  if (!folder) {
    folder = await pathAuthority.restoreFolder('output', requestedFolder, { create: true })
    if (!folder) throw new Error('Selecciona una carpeta de salida desde NeonCompress.')
    cache?.set(requestedFolder, folder)
  }
  if (video.dvd && isDvdDestination(video.dvd, folder)) throw new Error('Elige una carpeta de salida fuera del DVD.')
  return { folder, requestedFolder, besideSource }
}

async function workflowFolder(folder) {
  return await pathAuthority.restoreFolder('output', folder) || (knownSourceDirectory(folder) ? folder : null)
}

async function logsFolder(preferred) {
  return await pathAuthority.restoreFolder('logs', preferred) || path.join(app.getPath('userData'), 'logs')
}

async function openFolder(folder) {
  const error = await shell.openPath(folder)
  if (error) throw new Error('No se pudo abrir la carpeta seleccionada.')
}

async function playAlert(preferred) {
  if (preferred) {
    const sound = await pathAuthority.restoreFile('sound', preferred)
    if (!sound) throw new Error('Selecciona el sonido WAV desde NeonCompress.')
    const stat = await fs.stat(sound)
    if (stat.size > 8 * 1024 * 1024) throw new Error('El sonido WAV debe pesar menos de 8 MB.')
    const data = await fs.readFile(sound)
    if (!['RIFF', 'RF64'].includes(data.subarray(0, 4).toString()) || data.subarray(8, 12).toString() !== 'WAVE') {
      throw new Error('El archivo elegido no contiene un sonido WAV válido.')
    }
    return `data:audio/wav;base64,${data.toString('base64')}`
  }
  shell.beep()
  return null
}

async function openVideo(item, preferredPlayer) {
  if (!knownFileIds.has(item) && !pathAuthority.isOutput(item)) throw new Error('Selecciona un video abierto o generado en NeonCompress.')
  const real = await fs.realpath(item).catch(() => null)
  if (real !== item || !(await fs.stat(real).catch(() => null))?.isFile()) throw new Error('No se pudo encontrar el video.')
  if (!preferredPlayer) {
    const error = await shell.openPath(real)
    if (error) throw new Error('No se pudo abrir el video.')
    return
  }
  const player = await pathAuthority.restoreFile('player', preferredPlayer)
  if (!player) throw new Error('Selecciona el reproductor desde NeonCompress.')
  await new Promise((resolve, reject) => {
    const child = spawn(player, [real], { detached: true, stdio: 'ignore' })
    child.once('error', () => reject(new Error('No se pudo iniciar el reproductor seleccionado.')))
    child.once('spawn', () => { child.unref(); resolve() })
  })
}

async function verifyImportedSource(video) {
  const version = await fileVersion(video.path)
  const unchanged = video.dvd ? await discVersion(video.dvd, fileVersion) === video.sourceVersion : version === video.sourceVersion
  if (!version || !unchanged) {
    throw new Error('El video de origen ha cambiado. Vuelve a añadirlo antes de comprimir.')
  }
  return version
}

function resultReceipts() {
  previewReceipts ??= createPreviewReceipts(app.getPath('userData'))
  return previewReceipts
}

async function previewLogReceipt(logPath) {
  if (!logPath || !path.isAbsolute(logPath) || path.extname(logPath).toLowerCase() !== '.log') return undefined
  const version = await fileVersion(logPath)
  return version ? { path: logPath, version } : undefined
}

async function rememberPreviewResult(id, video, sourceVersion, result, outputVersion, videoSelection) {
  try {
    await resultReceipts().save(id, {
      source: { path: video.path, version: sourceVersion, dvdTitle: video.dvd?.number, dvdIdentity: dvdIdentity(video) },
      output: { path: result.path, version: outputVersion, duration: result.verification?.durationSeconds, audioIndices: result.audioIndices, selection: videoSelection },
      log: await previewLogReceipt(result.logPath),
    }, rememberSourcePaths())
  } catch {
    // Saving a preview receipt must never turn a published output into a failure.
  }
}

async function rememberPreviewFailure(id, logPath) {
  try {
    const log = await previewLogReceipt(logPath)
    if (log) await resultReceipts().save(id, { log }, false)
  } catch {
    // Preserve the actual encoder error if the receipt cannot be saved.
  }
}

async function comparisonInput(resultId) {
  const receipt = await resultReceipts().get(resultId)
  if (!receipt?.source || !receipt.output || !pathAuthority.isOutput(receipt.output.path)) {
    throw new Error('No hay una pareja de original y salida disponible para comparar.')
  }
  const { source, output } = receipt
  if (!output.version || await fileVersion(output.path) !== output.version) {
    throw new Error('El archivo de salida ya no está disponible o ha cambiado.')
  }
  if (!source.version || await fileVersion(source.path) !== source.version) {
    throw new Error('El archivo original ya no está disponible o ha cambiado.')
  }
  let video = [...knownFiles.values()].find(item => item.path === source.path && item.dvd?.number === source.dvdTitle)
  if (!video) {
    const granted = await pathAuthority.findSources([source.path])
    if (!granted.some(item => item.path === source.path)) throw new Error('Vuelve a añadir el archivo original para compararlo.')
    if (source.dvdTitle) {
      const disc = await readDvd(path.dirname(source.path))
      const title = disc.titles.find(item => item.number === source.dvdTitle)
      if (!title) throw new Error('El título original del DVD ya no está disponible.')
      video = await probeVideo(source.path, { dvd: title })
      video.dvd = title
    } else {
      video = await probeVideo(source.path)
    }
  }
  if (source.dvdIdentity && source.dvdIdentity !== dvdIdentity(video)) {
    throw new Error('El archivo original ya no está disponible o ha cambiado.')
  }
  return { video, source, output }
}

async function withActivePreview(action) {
  if (jobs.size || quitting) throw new Error('Termina la compresión activa antes de generar una muestra.')
  activePreview?.abort()
  const controller = new AbortController()
  activePreview = controller
  try {
    return await action(controller.signal)
  } catch (error) {
    if (controller.signal.aborted) return null
    throw error
  } finally {
    if (activePreview === controller) activePreview = undefined
  }
}

async function recycleSource(videoId) {
  const video = knownFiles.get(videoId)
  const previous = completedJobs.get(videoId)
  if (!video || video.dvd || video.partialSource || !previous?.sourceVersion || !previous.outputSeal || previous.path === video.path) return false
  const unchanged = async () => {
    const [source, output] = await Promise.all([fileVersion(video.path), fileVersion(previous.path)])
    return source === previous.sourceVersion && output === previous.outputSeal.version &&
      completedJobs.get(videoId) === previous && ![...jobs.values()].some(job => job.videoId === videoId)
  }
  if (!await unchanged()) return false
  const confirmed = await dialog.showMessageBox(mainWindow, {
    type: 'warning', title: t('Mover original a la papelera'),
    message: t('¿Quieres mover «{name}» a la papelera?', { name: video.name }),
    detail: t('El video comprimido se conserva en su ubicación de salida.'),
    buttons: [t('Cancelar'), t('Mover a la papelera')], defaultId: 0, cancelId: 0, noLink: true,
  })
  if (confirmed.response !== 1 || !await unchanged()) return false
  const release = engine.lockOutput(previous.path)
  if (!release) return false
  try {
    const output = await sealFile(previous.path).catch(() => null)
    if (!samePublishedFile(previous.outputSeal, output) || output.version !== previous.outputSeal.version || !await unchanged()) return false
    await shell.trashItem(video.path)
  } finally { release() }
  knownFileIds.delete(video.path)
  knownFiles.delete(videoId)
  completedJobs.delete(videoId)
  await pathAuthority.forgetSource(video.path)
  return true
}

async function watchFolder(ingest) {
  const { clearWatchState, watchedMedia } = require('./runtime.cjs')
  const token = ++watcherRequest
  const profile = app.getPath('userData')
  const enabled = ['events', 'poll'].includes(ingest?.watchMode)
  const persist = enabled && ingest.watchCatchUp === true && rememberSourcePaths()
  watcherToken = token
  stopWatching?.()
  stopWatching = undefined
  if (!persist) await clearWatchState(profile)
  if (!enabled || token !== watcherRequest) return false
  const folder = await pathAuthority.restoreFolder('watch', ingest.watchFolder)
  if (token !== watcherRequest) return false
  if (!folder) throw new Error('Selecciona la carpeta vigilada desde NeonCompress.')
  const identity = await directoryIdentity(folder)
  const checkFolder = async () => {
    if (!identity || !await pathAuthority.restoreFolder('watch', ingest.watchFolder) ||
        (await directoryIdentity(folder).catch(() => null))?.version !== identity.version) {
      throw new Error('Selecciona la carpeta vigilada desde NeonCompress.')
    }
  }

  const scan = async () => {
    // A disconnected or redirected volume must not erase the baseline.
    await checkFolder()
    const paths = await selection.discoverVideos([folder], ingest)
    const entries = []
    for (let index = 0; index < paths.length && token === watcherToken; index += 32) {
      const batch = paths.slice(index, index + 32).filter(entry => !entry.dvd && watchedMedia(entry.path))
      const inspected = await Promise.all(batch.map(async entry => {
        const stat = await fs.lstat(entry.path, { bigint: true }).catch(() => null)
        if (!stat?.isFile() || !stat.size) return null
        const { version, identity } = describeFile(stat)
        const ownOutput = pathAuthority.isCurrentOutput(entry.path, version) || isPendingPublication(entry.path, identity)
        return { ...entry, output: ownOutput, signature: version, legacySignature: `${stat.ino}:${stat.size}:${stat.mtimeNs}` }
      }))
      entries.push(...inspected.filter(Boolean))
    }
    await checkFolder()
    return entries
  }
  const reportError = error => {
    if (token === watcherToken) sendToWindow('discovered', { videos: [], errors: [diagnostic(error.message)] })
  }
  const accept = async entries => {
    if (token !== watcherToken) return { failures: [] }
    await checkFolder()
    const result = await importEntries(entries, ingest, { watching: true })
    if (token === watcherToken && (result.videos.length || result.errors.length)) {
      sendToWindow('discovered', { videos: result.videos, errors: result.errors })
    }
    return { failures: result.failures }
  }
  const stop = await watchInputFolder(folder, ingest.watchMode, scan, accept, reportError, {
    cacheFolder: persist ? profile : undefined,
    active: () => token === watcherToken && (!persist || rememberSourcePaths()),
  })
  if (token !== watcherRequest) {
    stop()
    return false
  }
  stopWatching = stop
  return true
}

async function resolveConflict({ path: target }) {
  const { response } = await dialog.showMessageBox(mainWindow, {
    type: 'question', title: t('El archivo ya existe'),
    message: t('Ya existe un archivo llamado «{name}».', { name: path.basename(target) }),
    detail: path.dirname(target), buttons: [t('Guardar con otro nombre'), t('Omitir'), t('Reemplazar')],
    defaultId: 0, cancelId: 1, noLink: true,
  })
  return ['rename', 'skip', 'overwrite'][response] || 'skip'
}

function installBridge() {
  handle('command-reply', (id, value) => localRequests.get(id)?.(value))
  // The renderer owns the batch snapshot (including queued and completed
  // files). Use its single weighted total for both title and taskbar.
  ipcMain.on('framepress:queue-progress', (event, fraction) => {
    try { assertRenderer(event) } catch { return }
    if (!mainWindow || mainWindow.isDestroyed()) return
    batchActive = fraction !== -1
    if (fraction === null) mainWindow.setProgressBar(2, { mode: 'indeterminate' })
    else if (fraction === -1 || (Number.isFinite(fraction) && fraction >= 0 && fraction <= 1)) {
      mainWindow.setProgressBar(fraction, { mode: fraction === -1 ? 'none' : 'normal' })
    }
  })
  handle('select-files', async ingest => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: t('Seleccionar videos'),
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: t('Videos'), extensions: supportedExtensions }, { name: t('Todos los archivos'), extensions: ['*'] }],
    })
    return importFiles(result.filePaths, ingest)
  })

  handle('drop-files', (filePaths, ingest) => importFiles(filePaths, ingest))

  handle('select-directory-videos', async ingest => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: t('Añadir videos de una carpeta'), properties: ['openDirectory', 'multiSelections'],
    })
    return importFiles(result.filePaths, ingest)
  })

  handle('select-dvd', async ingest => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: t('Seleccionar carpeta de DVD sin cifrar'), properties: ['openDirectory'],
    })
    return result.canceled ? { videos: [], errors: [] } : foregroundScan((signal, report) => importDvd(result.filePaths[0], ingest, undefined, signal, report))
  })
  handle('cancel-scan', () => scanController?.abort())

  handle('thumbnail', async id => {
    const video = knownFiles.get(id)
    if (!video || jobs.size || quitting || await fs.realpath(video.path).catch(() => '') !== video.path) return
    await verifyImportedSource(video)
    return createThumbnail(video, video.duration)
  })
  handle('inspect-installer', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: t('Comprobar instalador local'), properties: ['openFile'], filters: [{ name: productName, extensions: ['exe'] }],
    })
    if (!result.canceled) return inspectInstaller(result.filePaths[0])
  })
  handle('import-queue', async () => {
    const choice = await dialog.showOpenDialog(mainWindow, { title: t('Importar cola'), properties: ['openFile'],
      filters: [{ name: productName, extensions: ['json'] }] })
    if (choice.canceled) return null
    const items = queueItems(await boundedJSON(choice.filePaths[0]))
    const paths = [...new Set(items.map(item => item.path))]
    const { response } = await dialog.showMessageBox(mainWindow, {
      type: 'question', buttons: [t('Cancelar'), t('Revisar en la cola')], defaultId: 0, cancelId: 0,
      message: t('¿Autorizar la lectura de {count} archivos locales?', { count: paths.length }),
      detail: paths.slice(0, 6).join('\n') + (paths.length > 6 ? '\n…' : '') + '\n\n' +
        t('Revisa el destino antes de comprimir. Se desactivan el inicio automático, el reemplazo y el reciclaje.'),
    })
    if (response !== 1) return null
    return foregroundScan(async (signal, report) => {
      const discs = new Set(items.filter(item => item.dvdTitle).map(item => item.path))
      const entries = paths.filter(file => !discs.has(file)).map(file => ({ path: file }))
      const result = await importEntries(entries, undefined, { restoring: true, signal, report })
      for (const marker of discs) {
        if (signal.aborted) break
        const part = await importDvd(path.dirname(marker), undefined, marker, signal, report)
        const chosen = part.videos.filter(v => items.some(item => item.path === v.path && item.dvdTitle === v.dvdTitle))
        result.videos.push(...chosen)
        result.errors.push(...part.errors)
      }
      if (rememberSourcePaths() && result.videos.length) await pathAuthority.rememberSources(result.videos)
      return { ...result, items }
    })
  })
  handle('restore-sources', async paths => {
    const approved = await pathAuthority.findSources(paths)
    const markers = approved.filter(entry => path.basename(entry.path).toUpperCase() === 'VIDEO_TS.IFO')
    const ordinary = approved.filter(entry => !markers.includes(entry))
    // Restore prior selections regardless of the filters for new imports.
    const result = await importEntries(ordinary, undefined, { restoring: true })
    for (const grant of markers) {
      const restored = await importDvd(path.dirname(grant.path), undefined, grant.path, undefined, undefined, grant)
      result.videos.push(...restored.videos)
      result.errors.push(...restored.errors)
    }
    return result
  })

  handle('select-folder', () => chooseFolder('output'))
  handle('choose-workflow-folder', chooseFolder)
  handle('choose-workflow-file', chooseWorkflowFile)
  handle('restore-output-folder', folder => pathAuthority.restoreFolder('output', folder))
  handle('default-folder', () => defaultFolder)
  handle('set-runtime-prefs', setRuntimePrefs)
  handle('watch-folder', watchFolder)
  handle('workflow-status', async (folder, processRules, sourceVideoId) => {
    const source = knownFiles.get(sourceVideoId)
    const target = source && !source.dvd ? sourceDestination(source) : await workflowFolder(folder) || defaultFolder
    const status = await workflowStatus(target, processRules, powerMonitor)
    return { ...status, pausedReason: diagnostic(status.pausedReason) }
  })
  handle('workflow-info', async () => {
    const info = await workflowInfo(appVersion)
    return { ...info, systemLanguages: app.getPreferredSystemLanguages() }
  })
  handle('filename-preview', (videoId, destination, format, profileName) => {
    if (!['mkv', 'mp4', 'webm'].includes(format)) throw new Error('Elige un contenedor válido.')
    const example = { path: '', name: 'Mi_video.mp4', duration: 0 }
    return selection.filenameFor(knownFiles.get(videoId) || example, { destination, format, profileName, sequence: 1 })
  })
  handle('open-logs', async () => {
    const advanced = runtimePreferences.advanced
    const folder = advanced?.logBeside && lastLogFolder ? lastLogFolder : await logsFolder(advanced?.logFolder)
    if (!advanced?.logBeside || !lastLogFolder) await fs.mkdir(folder, { recursive: true })
    await openFolder(folder)
  })
  handle('play-alert', playAlert)
  handle('open-video', openVideo)
  handle('recycle-source', recycleSource)
  handle('complete-queue', async (action, folder) => {
    if (action === 'output') {
      const target = lastOutputFolder || await workflowFolder(folder)
      if (!target) throw new Error('Selecciona una carpeta de salida desde NeonCompress.')
      await openFolder(target)
    } else if (action === 'notify' && Notification.isSupported()) {
      new Notification({ title: productName, body: t('La cola de compresión terminó.') }).show()
    }
  })
  handle('encoder-capabilities', async () => {
    const { available, tunes, levels, twoPass, message } = await getEncoderCapabilities()
    return { available, tunes, levels, twoPass, message: diagnostic(message) }
  })
  handle('track-plan', async (videoId, request) => {
    const video = knownFiles.get(videoId)
    if (!video) throw new Error('No se pudo encontrar el video.')
    if (!request || typeof request !== 'object' || Array.isArray(request)) throw new Error('Faltan los ajustes de compresión AV1.')
    const source = await fs.realpath(video.path).catch(() => null)
    if (source !== video.path) throw new Error('No se pudo encontrar el video en su ubicación original.')
    await verifyImportedSource(video)
    const plan = await getTrackPlan(video, request)
    // The encoder lists requested streams. Also show actual source tracks
    // left out by a filter, without treating that intentional choice as a loss.
    for (const [kind, sources] of [['audio', video.audioTracks], ['subtitles', video.subtitleTracks]]) {
      const rows = plan.tracks?.[kind]
      if (!rows || !sources) continue
      const represented = new Set(rows.filter(row => !row.external).map(row => row.sourceIndex))
      sources.forEach((source, i) => {
        if (represented.has(i + 1)) return
        rows.push({ action: 'omit', sourceIndex: i + 1, sourceCodec: source.codec, language: source.language,
          name: source.title, reason: t('No se incluye con la selección actual.'),
          flags: Object.keys(source.disposition || {}).filter(flag => source.disposition[flag] === 1) })
      })
    }
    if (plan.tracks) for (const list of Object.values(plan.tracks)) {
      for (const track of list) {
        if (track.reason) track.reason = diagnostic(track.reason)
        if (track.channelWarning) track.channelWarning = diagnostic(track.channelWarning)
      }
    }
    return { ...plan, errors: plan.errors?.map(diagnostic), warnings: plan.warnings.map(diagnostic) }
  })
  handle('preview', (videoId, picture, filters) => withActivePreview(async signal => {
    const video = knownFiles.get(videoId)
    if (!video) throw new Error('Añade el video antes de generar la vista previa.')
    await verifyImportedSource(video)
    const image = await previewFrame(video, picture, filters, { signal, previewCount: runtimePreferences.ingest?.previewCount })
    const target = await pathAuthority.restoreFolder('previews', runtimePreferences.advanced?.previewFolder)
    if (target && !signal.aborted) {
      const previewName = `${path.parse(video.name).name.slice(0, 100)}_${randomUUID().slice(0, 8)}.jpg`
      const buffer = Buffer.from(image.slice('data:image/jpeg;base64,'.length), 'base64')
      await fs.writeFile(path.join(target, previewName), buffer, { flag: 'wx', signal })
    }
    return image
  }))
  handle('cancel-preview', () => { activePreview?.abort() })
  handle('encoded-preview', (videoId, request, clip) => withActivePreview(async signal => {
    const video = knownFiles.get(videoId)
    if (!video) throw new Error('Añade el video antes de generar la vista previa.')
    if (!request?.settings?.video || !request?.selection?.video) throw new Error('Faltan los ajustes de compresión AV1.')
    await verifyImportedSource(video)
    return createEncodedPreview(video, request, clip, {
      signal, tempRoot: app.getPath('temp'), onProgress: (percent, details) => sendToWindow('preview-progress', { percent, ...details }),
    })
  }))
  handle('comparison-info', async resultId => {
    const { video, output } = await comparisonInput(resultId)
    const segment = selection.videoSegment(video, output.selection)
    const duration = output.duration > 0 ? Math.min(segment.duration || output.duration, output.duration) : segment.duration
    return { duration, audioTracks: video.audioTracks ?? [] }
  })
  handle('compare-output', (resultId, clip) => withActivePreview(async signal => {
    const { video, source, output } = await comparisonInput(resultId)
    const data = await createOutputComparison(video, output, clip, { signal, tempRoot: app.getPath('temp') })
    if (await fileVersion(source.path) !== source.version) throw new Error('El archivo original ya no está disponible o ha cambiado.')
    if (await fileVersion(output.path) !== output.version) throw new Error('El archivo de salida ya no está disponible o ha cambiado.')
    return data
  }))
  handle('open-result-log', async resultId => {
    const receipt = await resultReceipts().get(resultId)
    const log = receipt?.log
    if (!log?.version || typeof log.path !== 'string' || path.extname(log.path).toLowerCase() !== '.log' || await fileVersion(log.path) !== log.version) {
      throw new Error('El registro de este trabajo ya no está disponible.')
    }
    if (await shell.openPath(log.path)) throw new Error('No se pudo abrir el registro de este trabajo.')
  })

  handle('show-item', async item => {
    if (typeof item !== 'string' || !path.isAbsolute(item)) throw new Error('La ruta de salida no es válida.')
    if (!knownFileIds.has(item) && !pathAuthority.isOutput(item)) {
      const { response } = await dialog.showMessageBox(mainWindow, {
        type: 'question', title: t('Autorizar archivo del historial'),
        message: t('NeonCompress necesita tu autorización para mostrar este archivo.'),
        detail: item, buttons: [t('Cancelar'), t('Mostrar archivo')], defaultId: 0, cancelId: 0, noLink: true,
      })
      if (response !== 1) return
    }
    const resolved = await fs.realpath(item).catch(() => null)
    if (!resolved || !(await fs.stat(resolved).catch(() => null))?.isFile()) {
      throw new Error('No se encontró el archivo en la carpeta de salida.')
    }
    shell.showItemInFolder(resolved)
  })

  handle('pause-queue', async paused => {
    const result = await engine.pauseQueue(paused)
    queuePaused = paused && result !== false
    syncSleep()
    return result
  })
  handle('pause-job', async (id, paused) => {
    const job = jobs.get(id)
    if (!job) return
    const result = await job.control.pauseDisk(paused)
    job.diskPaused = paused && result !== false
    syncSleep()
    return result
  })
  handle('save-recovery', (items, options) => {
    if (rememberSourcePaths() && !quitting) return recovery.save(items, options)
  })
  handle('load-recovery', () => rememberSourcePaths() ? recovery.load({ tolerant: true }) : null)
  handle('clear-recovery', () => { if (!quitting) return recovery.clear() })
  handle('retire-recovery', items => { if (!quitting && rememberSourcePaths()) return recovery.retire(items) })
  handle('flush-local-storage', () => mainWindow.webContents.session.flushStorageData())
  handle('plan-destinations', async requests => {
    if (quitting || jobs.size || planningDestinations) throw new Error(invalidPlanMessage)
    planningDestinations = true
    destinationPlan = undefined
    try {
      const cache = new Map()
      destinationPlan = await planDestinations(requests, {
        getVideo: videoId => knownFiles.get(videoId),
        folderFor: async (video, request) => (await outputLocation(video, request, cache)).folder,
        protectedPaths, resolveConflict,
      })
      return destinationPlan.summary
    } finally { planningDestinations = false }
  })
  handle('compress', request => {
    if (quitting || !request || typeof request.id !== 'string' || !request.id || jobs.has(request.id)) {
      throw new Error('El trabajo de compresión no es válido.')
    }
    const video = knownFiles.get(request.videoId)
    if (!video) throw new Error('Agrega el video antes de comprimirlo.')
    if (planningDestinations || (request.destinationPlanId !== undefined && !destinationPlan)) throw new Error(invalidPlanMessage)
    const reservation = request.destinationPlanId === undefined ? undefined : destinationPlan.entry(request)
    const sourceKey = video.path + '\0' + (video.dvd?.number ?? '')
    if ([...jobs.values()].some(job => job.sourceKey === sourceKey)) {
      throw new Error('El trabajo de compresión no es válido.')
    }

    const window = mainWindow
    const job = { videoId: video.id, sourceKey, sequence: request.sequence,
      controller: new AbortController(), saving: false, stagedTargets: new Set() }
    const control = engine.open(video, request, job.controller.signal, details => {
      if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
        window.webContents.send('framepress:progress', { id: request.id, ...details })
      }
    })
    completedJobs.delete(video.id)
    job.control = control
    jobs.set(request.id, job)
    syncSleep()
    job.promise = (async () => {
      await control.checkpoint()
      const real = await fs.realpath(video.path).catch(() => null)
      if (real !== video.path) throw new Error('No se pudo encontrar el video en su ubicación original.')
      if (request.automatic === true && !video.autoEligible ||
          request.expectedSourceVersion !== undefined && request.expectedSourceVersion !== video.sourceVersion) {
        throw new Error('El video de origen ha cambiado. Vuelve a añadirlo antes de comprimir.')
      }
      const sourceVersion = await verifyImportedSource(video)
      const { folder, requestedFolder, besideSource } = await outputLocation(video, request)
      const approved = await directoryIdentity(folder)
      const verifyDestination = async () => {
        const restored = besideSource ? folder : await pathAuthority.restoreFolder('output', requestedFolder)
        if (!approved || !restored || path.relative(folder, restored) ||
            (await directoryIdentity(folder).catch(() => null))?.version !== approved.version) {
          throw new Error('La carpeta de salida cambió durante la compresión.')
        }
      }
      await verifyDestination()
      const runtime = { ...request.runtime, logFolder: await logsFolder(request.runtime?.logFolder) }
      if (!runtime.logBeside) await fs.mkdir(runtime.logFolder, { recursive: true })
      const result = await compressVideo(video, folder, { ...request, runtime, allowTrackOmissions: request.allowTrackOmissions === true }, {
        signal: job.controller.signal,
        control, onProgress: control.onProgress,
        onSaving: () => { job.saving = true },
        resolveConflict,
        verifyDestination,
        deferBackupCleanup: true,
        preparePublication: async (target, seal, previous, directory) => {
          await recovery.prepare(video, request.sequence, target, seal, previous, directory)
          if (!stagingOutputs.has(target)) stagingOutputs.set(target, new Map())
          stagingOutputs.get(target).set(request.id, seal.identity)
          job.stagedTargets.add(target)
        },
        protectedPaths, destinationPlan: reservation,
      })
      const warnings = [...(result.warnings || [])]
      // A fully verified excerpt still cannot replace the complete source.
      if (result.trimmed && result.verification) {
        result.verification.safeToRecycle = false
        warnings.push('Se conserva el original porque la salida solo contiene un recorte.')
      }
      const finishRecovery = async () => {
        try { await recovery.finish(video, request.sequence); return true }
        catch {
          if (result.verification) result.verification.safeToRecycle = false
          warnings.push('No se pudo actualizar la cola de recuperación.')
          return false
        }
      }
      if (result.skipped) await finishRecovery()
      if (!result.skipped) {
        if (control.unavailable()) warnings.push('Windows no permitió aplicar todos los controles de recursos.')
        const outputVersion = result.outputSeal?.version
        const checkOutput = async () => {
          if (outputVersion && await fileVersion(result.path) === outputVersion) return
          const error = new Error('La salida cambió después de la verificación. Se conservó el original.')
          error.logPath = result.logPath
          error.displacedPath = result.displaced?.path
          throw error
        }
        await checkOutput()
        await pathAuthority.rememberOutput(result.path, outputVersion).catch(() => {})
        await rememberPreviewResult(request.id, video, sourceVersion, result, outputVersion, request.selection?.video).catch(() => {})
        await checkOutput()
        const release = result.displaced ? engine.lockOutput(result.path) : null
        try {
          await checkOutput()
          const recorded = await finishRecovery()
          if (result.displaced && (!release || !recorded || !await removeVerifiedBackup(result.displaced).catch(() => false))) {
            warnings.push(t('Se conservó una copia del destino anterior en {path}.', { path: result.displaced.path }))
          }
        } finally { release?.() }
        if (result.verification?.verified && result.verification.safeToRecycle && !job.controller.signal.aborted &&
            !result.trimmed && !video.dvd && !video.partialSource) {
          completedJobs.set(video.id, { path: result.path, sourceVersion, outputSeal: result.outputSeal })
        }
        lastOutputFolder = path.dirname(result.path)
        lastLogFolder = result.logPath ? path.dirname(result.logPath) : runtime.logBeside ? lastOutputFolder : runtime.logFolder
      }
      const { outputSeal: _seal, displaced: _displaced, ...details } = result
      return { ...details, resultId: request.id, warnings: warnings.map(diagnostic), passSeconds: control.passSeconds, stageSeconds: control.stageSeconds,
        encodedWidth: result.verification?.width, encodedHeight: result.verification?.height,
        peakMemoryBytes: control.peakMemoryBytes() }
    })().catch(async error => {
      if (error.partialPath) await pathAuthority.rememberOutput(error.partialPath).catch(() => {})
      await rememberPreviewFailure(request.id, error.logPath).catch(() => {})
      if (job.controller.signal.aborted) {
        const cancelled = t('Se canceló la compresión.')
        const partial = error.partialPath ? ' ' + t('Se ha conservado una copia sin verificar en {path}.', { path: error.partialPath }) : ''
        throw new Error(cancelled + partial)
      }
      const prefix = !job.saving && ['EBUSY', 'ETIMEDOUT', 'EINTR', 'EAGAIN', 'WORKER_CRASH'].includes(error.code) ? 'NC_TRANSIENT:'
        : error.code === 'ENOSPC' ? 'NC_DISK:' : error.code === 'OUTPUT_VERIFICATION_FAILED' ? 'NC_INTEGRITY:' : ''
      let message = diagnostic(error.message)
      if (error.code === 'OUTPUT_VERIFICATION_FAILED') {
        message += ' ' + (error.partialPath
          ? t('Se ha conservado una copia sin verificar en {path}.', { path: error.partialPath })
          : t('No se ha guardado la salida. El original se conserva.'))
      }
      if (error.displacedPath) message += ' ' + t('Se conservó una copia del destino anterior en {path}.', { path: error.displacedPath })
      throw new Error(prefix + message)
    }).finally(() => {
      for (const target of job.stagedTargets) {
        const candidates = stagingOutputs.get(target)
        candidates?.delete(request.id)
        if (!candidates?.size) stagingOutputs.delete(target)
      }
      control.close()
      jobs.delete(request.id)
      syncSleep()
    })
    return job.promise
  })

  handle('cancel', async id => {
    const job = jobs.get(id)
    if (!job || job.saving) return false
    try {
      if (!quitting && rememberSourcePaths() && Number.isSafeInteger(job.sequence) && job.sequence > 0) {
        await recovery.retire([{ videoId: job.videoId, sequence: job.sequence }])
      }
    } finally { if (!job.saving) job.controller.abort() }
    if (job.saving) return false
    return true
  })

  handle('window-expanded', () => isExpanded(mainWindow))
  ipcMain.on('framepress:window-action', (event, action) => {
    try {
      assertRenderer(event)
    } catch {
      return
    }
    if (action === 'minimize') mainWindow.minimize()
    if (action === 'maximize') {
      if (mainWindow.isFullScreen()) mainWindow.setFullScreen(false)
      else if (mainWindow.isMaximized()) mainWindow.unmaximize()
      else mainWindow.maximize()
    }
    if (action === 'close') mainWindow.close()
  })
}

const firstInstance = !app.isPackaged || app.requestSingleInstanceLock()
if (!firstInstance) app.quit()
else if (app.isPackaged) {
  app.setAppUserModelId('local.neoncompress.desktop')
  app.on('second-instance', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return
    mainWindow.setSkipTaskbar(false)
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.show()
    mainWindow.focus()
  })
}

if (firstInstance) app.whenReady().then(async () => {
  if (identityError) throw identityError
  defaultFolder = app.getPath('videos')
  pathAuthority = await createPathAuthority(app.getPath('userData'), defaultFolder)
  engine = createEngine()
  recovery = createRecovery(app.getPath('userData'), { knownFiles, authority: pathAuthority, fileVersion, readDvd })
  if (!devUrl) {
    const { defaultSession } = require('electron').session
    const allowed = (contents, permission) => contents === mainWindow?.webContents &&
      permission === 'notifications' && validRendererUrl(contents.getURL())
    defaultSession.setPermissionCheckHandler(allowed)
    defaultSession.setPermissionRequestHandler((contents, permission, callback) => callback(allowed(contents, permission)))
    await installAppProtocol()
  }
  installBridge()
  await createWindow()
  app.on('activate', () => {
    if (!mainWindow) createWindow().catch(showStartupError)
  })
}).catch(showStartupError)

function showStartupError(error) {
  console.error(error)
  dialog.showErrorBox(t('No se pudo abrir NeonCompress'), t('No se pudo cargar la aplicación.'))
  app.quit()
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

app.on('before-quit', event => {
  if (!confirmExit()) { event.preventDefault(); return }
  quitting = true
  scanController?.abort()
  stopLocal?.()
  stopLocal = undefined
  syncSleep()
  activePreview?.abort()
  if (exitReady || (!jobs.size && !recovery)) return
  event.preventDefault()
  if (finalizingExit) return
  finalizingExit = true
  const active = [...jobs.values()]
  for (const job of active) {
    if (!job.saving) job.controller.abort()
  }
  Promise.allSettled(active.map(job => job.promise)).then(() => recovery?.drain()).finally(() => {
    exitReady = true
    app.quit()
  })
})
