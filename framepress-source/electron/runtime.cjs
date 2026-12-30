const { execFile } = require('node:child_process')
const { createHash, randomUUID } = require('node:crypto')
const { existsSync, mkdirSync, watch } = require('node:fs')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const { promisify } = require('node:util')
const { fileVersion, directoryIdentity, replaceJSON } = require('./file-identity.cjs')

const run = promisify(execFile)
const productName = 'NeonCompress'
const folderKinds = ['output', 'logs', 'previews', 'watch']
const fileKinds = ['player', 'sound']
const isAbsolute = value => typeof value === 'string' && path.isAbsolute(value)
const cleanPath = value => isAbsolute(value) ? path.normalize(value) : undefined
let workflowInfoCheck

function setDesktopIdentity(app) {
  const appData = app.getPath('appData')
  const defaultProfile = path.join(appData, app.getName())
  const currentProfile = app.getPath('userData')
  const currentSession = app.getPath('sessionData')
  const useDefaultProfile = !path.relative(defaultProfile, currentProfile)
  const useDefaultSession = !path.relative(defaultProfile, currentSession) || !path.relative(currentProfile, currentSession)

  // Keep old queue, preference and path grants in the same profile after renaming.
  const legacyProfile = path.join(appData, 'Framepress')
  const profile = useDefaultProfile
    ? (existsSync(legacyProfile) ? legacyProfile : path.join(appData, productName))
    : currentProfile
  app.setName(productName)
  mkdirSync(profile, { recursive: true })
  app.setPath('userData', profile)
  if (useDefaultSession) app.setPath('sessionData', profile)
}

function workflowInfo(appVersion) {
  if (!workflowInfoCheck) {
    const executable = process.env.FRAMEPRESS_FFMPEG || 'ffmpeg'
    const options = { windowsHide: true, timeout: 5000, maxBuffer: 128 * 1024 }
    workflowInfoCheck = Promise.allSettled([
      run(executable, ['-version'], options),
      run(executable, ['-hide_banner', '-hwaccels'], options),
    ]).then(([version, hardware]) => ({
      appVersion,
      dvdAvailable: version.status === 'fulfilled' && /^ffmpeg version\s+\S+/.test(version.value.stdout),
      hardwareAcceleration: hardware.status === 'fulfilled' && hardware.value.stdout.split(/\r?\n/)
        .some(line => /^[a-z0-9_]+$/.test(line.trim())),
    }))
  }
  return workflowInfoCheck
}

async function readPathPermissions(file) {
  let saved
  try {
    saved = JSON.parse(await fs.readFile(file, 'utf8'))
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error
  }
  const folders = new Map(folderKinds.map(kind => {
    const grants = new Map()
    for (const grant of Array.isArray(saved?.folders?.[kind]) ? saved.folders[kind] : []) {
      if (isAbsolute(grant)) grants.set(grant, null)
      else if (isAbsolute(grant?.path) && typeof grant.version === 'string') grants.set(grant.path, grant.version)
    }
    return [kind, grants]
  }))
  const files = new Map(fileKinds.map(kind => [kind, new Set((Array.isArray(saved?.files?.[kind]) ? saved.files[kind] : []).filter(isAbsolute))]))
  const sources = new Map((Array.isArray(saved?.sources) ? saved.sources : [])
    .filter(source => isAbsolute(source?.path))
    .map(source => [source.path, { path: source.path, importRoot: cleanPath(source.importRoot),
      sourceVersion: typeof source.sourceVersion === 'string' ? source.sourceVersion : undefined }]))
  const outputFiles = new Map()
  for (const output of Array.isArray(saved?.outputs) ? saved.outputs : []) {
    if (isAbsolute(output)) outputFiles.set(output, null)
    else if (isAbsolute(output?.path) && typeof output.version === 'string') outputFiles.set(output.path, output.version)
  }
  return { folders, files, sources, outputFiles }
}

async function removeOrphanedLock(folder) {
  const entries = await fs.readdir(folder).catch(() => [])
  if (!entries.length) {
    await fs.rmdir(folder).catch(() => {})
    return
  }
  if (entries.length !== 1) return
  const [owner] = entries
  const pid = Number(owner.match(/^(\d+)-[0-9a-f-]+\.owner$/)?.[1])
  if (!Number.isInteger(pid) || pid <= 0) return
  try { process.kill(pid, 0); return } catch (error) {
    if (error.code !== 'ESRCH') return
  }
  await fs.unlink(path.join(folder, owner)).catch(() => {})
  await fs.rmdir(folder).catch(() => {})
}

async function withPermissionLock(profileFolder, update) {
  await fs.mkdir(profileFolder, { recursive: true })
  const lock = path.join(profileFolder, '.workflow-paths.lock')
  const claim = path.join(profileFolder, '.workflow-paths-claim-' + randomUUID())
  await fs.mkdir(claim)
  const owner = `${process.pid}-${randomUUID()}.owner`
  let directory = claim
  try {
    // Prepare the nonempty directory before publishing the lock.
    await fs.writeFile(path.join(claim, owner), '', { flag: 'wx', mode: 0o600 })
    const deadline = Date.now() + 8000
    let nextOwnerCheck = 0
    let wait = 25
    while (true) {
      try {
        await fs.rename(claim, lock)
        directory = lock
        break
      } catch (error) {
        if (!['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES'].includes(error.code)) throw error
        const now = Date.now()
        if (now >= deadline) throw new Error('No se pudieron guardar los permisos del perfil. Inténtalo otra vez.')
        if (now >= nextOwnerCheck) {
          await removeOrphanedLock(lock)
          nextOwnerCheck = now + 250
        }
        await delay(wait + Math.floor(Math.random() * 50))
        wait = Math.min(120, wait + 15)
      }
    }
    return await update()
  } finally {
    await fs.unlink(path.join(directory, owner)).catch(() => {})
    await fs.rmdir(directory).catch(() => {})
  }
}

async function createPathAuthority(profileFolder, defaultFolder) {
  const file = path.join(profileFolder, 'workflow-paths.json')
  let state = await readPathPermissions(file)
  let pendingWrite = Promise.resolve()
  const defaultName = cleanPath(defaultFolder)
  let defaultTurn = Promise.resolve()
  const initialDefault = defaultName && await directoryIdentity(defaultName).catch(() => null)
  let defaultAnchor
  if (defaultName && !initialDefault && !state.folders.get('output').get(defaultName)) {
    let parent = path.dirname(defaultName)
    while (true) {
      const directory = await directoryIdentity(parent).catch(() => null)
      if (directory) {
        defaultAnchor = { parent, ...directory }
        break
      }
      if (parent === path.dirname(parent)) break
      parent = path.dirname(parent)
    }
  }

  function change(mutate) {
    pendingWrite = pendingWrite.catch(() => {}).then(() => withPermissionLock(profileFolder, async () => {
      const current = await readPathPermissions(file)
      if (mutate(current)) {
        const { folders, files, sources, outputFiles } = current
        await replaceJSON(file, {
          folders: Object.fromEntries([...folders].map(([key, values]) => [key,
            [...values].map(([target, version]) => version ? { path: target, version } : target)])),
          files: Object.fromEntries([...files].map(([key, values]) => [key, [...values]])),
          sources: [...sources.values()],
          outputs: [...outputFiles].map(([target, version]) => version ? { path: target, version } : target),
        })
      }
      state = current
    }))
    return pendingWrite
  }

  async function bindFolder(kind, target, version, { implicit = false } = {}) {
    await change(({ folders }) => {
      const grants = folders.get(kind)
      if ((!implicit && !grants.has(target)) || grants.get(target)) return false
      grants.set(target, version)
      return true
    })
    return state.folders.get(kind).get(target) === version
  }

  async function useDefault(create) {
    const saved = (await readPathPermissions(file)).folders.get('output').get(defaultName)
    let current = await directoryIdentity(defaultName).catch(() => null)
    if (saved) return current?.version === saved ? current.path : null
    if (initialDefault) {
      if (current?.version !== initialDefault.version) return null
    } else {
      if (!create || !defaultAnchor || (await directoryIdentity(defaultAnchor.parent).catch(() => null))?.version !== defaultAnchor.version) return null
      const expectedPath = path.resolve(defaultAnchor.path, path.relative(defaultAnchor.parent, defaultName))
      if (current) return null
      let next = defaultAnchor.parent
      for (const piece of path.relative(defaultAnchor.parent, defaultName).split(path.sep)) {
        next = path.join(next, piece)
        try { await fs.mkdir(next) }
        catch (error) {
          if (error.code === 'EEXIST') return null
          throw error
        }
      }
      current = await directoryIdentity(defaultName).catch(() => null)
      if (!current || path.relative(expectedPath, current.path) ||
          (await directoryIdentity(defaultAnchor.parent).catch(() => null))?.version !== defaultAnchor.version) return null
    }
    if (!await bindFolder('output', defaultName, current.version, { implicit: true })) return null
    return (await directoryIdentity(defaultName).catch(() => null))?.version === current.version ? current.path : null
  }

  function restoreDefault(create) {
    const next = defaultTurn.then(() => useDefault(create))
    defaultTurn = next.catch(() => {})
    return next
  }

  return {
    async grantFolder(kind, target) {
      if (!folderKinds.includes(kind)) throw new Error('Elige un tipo de carpeta válido.')
      const accepted = await directoryIdentity(target)
      if (!accepted) throw new Error('Selecciona una carpeta válida.')
      const defaultSelection = kind === 'output' && defaultName &&
        (await directoryIdentity(defaultName).catch(() => null))?.version === accepted.version
      await change(({ folders }) => {
        const grants = folders.get(kind)
        if (grants.get(accepted.path) === accepted.version && (!defaultSelection || grants.get(defaultName) === accepted.version)) return false
        grants.set(accepted.path, accepted.version)
        if (defaultSelection) grants.set(defaultName, accepted.version)
        return true
      })
      if ((await directoryIdentity(accepted.path).catch(() => null))?.version !== accepted.version) {
        throw new Error('Selecciona una carpeta válida.')
      }
      return accepted.path
    },
    async restoreFolder(kind, target, { create = false } = {}) {
      if (!isAbsolute(target)) return null
      if (kind === 'output' && cleanPath(target) === defaultName) return restoreDefault(create)
      const { folders } = await readPathPermissions(file)
      const grants = folders.get(kind)
      if (!grants?.has(target)) return null
      const current = await directoryIdentity(target).catch(() => null)
      if (!current || path.relative(target, current.path)) return null
      const saved = grants.get(target)
      if (saved) return saved === current.version ? current.path : null
      if (!await bindFolder(kind, target, current.version)) return null
      return (await directoryIdentity(target).catch(() => null))?.version === current.version ? current.path : null
    },
    async grantFile(kind, target) {
      if (!fileKinds.includes(kind)) throw new Error('Elige un tipo de archivo válido.')
      const real = await fs.realpath(target)
      if (!(await fs.stat(real)).isFile()) throw new Error('Selecciona un archivo válido.')
      await change(({ files }) => {
        const grants = files.get(kind)
        if (grants.has(real)) return false
        grants.add(real)
        return true
      })
      return real
    },
    async restoreFile(kind, target) {
      const { files } = await readPathPermissions(file)
      if (!files.get(kind)?.has(target)) return null
      const real = await fs.realpath(target).catch(() => null)
      if (real !== target) return null
      const stat = await fs.stat(real).catch(() => null)
      return stat?.isFile() ? real : null
    },
    async rememberSources(videos) {
      if (!videos.length) return
      await change(({ sources }) => {
        let changed = false
        for (const { path: target, importRoot, sourceVersion } of videos) {
          const previous = sources.get(target)
          const nextRoot = importRoot || previous?.importRoot
          const nextVersion = sourceVersion || previous?.sourceVersion
          if (previous && nextRoot === previous.importRoot && nextVersion === previous.sourceVersion) continue
          sources.set(target, { path: target, importRoot: nextRoot, sourceVersion: nextVersion })
          changed = true
        }
        return changed
      })
    },
    async findSources(paths) {
      if (!Array.isArray(paths)) return []
      const { sources } = await readPathPermissions(file)
      return [...new Set(paths)].slice(0, 1000).map(target => sources.get(target)).filter(Boolean)
    },
    async forgetSource(target) {
      await change(({ sources }) => sources.delete(target))
    },
    async clearSources() {
      await change(({ sources }) => {
        if (!sources.size) return false
        sources.clear()
        return true
      })
    },
    async rememberOutput(target, version) {
      if (!isAbsolute(target)) return
      version ??= await fileVersion(target).catch(() => null)
      if (!version) return
      await change(({ outputFiles }) => {
        if (outputFiles.get(target) === version) return false
        outputFiles.delete(target)
        outputFiles.set(target, version)
        if (outputFiles.size > 2000) outputFiles.delete(outputFiles.keys().next().value)
        return true
      })
    },
    isCurrentOutput(target, version) { return Boolean(version) && state.outputFiles.get(target) === version },
    isOutput(target) { return state.outputFiles.has(target) },
  }
}

async function availableGB(directory) {
  let current = cleanPath(directory)
  while (current) {
    try {
      const { bsize, bavail } = await fs.statfs(current, { bigint: true })
      return Number(bsize * bavail) / 1_000_000_000
    } catch (error) {
      if (error.code !== 'ENOENT') return null
      const parent = path.dirname(current)
      if (parent === current) return null
      current = parent
    }
  }
  return null
}

function normalizedProcess(name) {
  return name.trim().replace(/\.exe$/i, '').toLowerCase()
}

let processes
let processesCheckedAt = 0
let chargeCheck
let chargeCheckedAt = 0

function processNames() {
  const now = Date.now()
  if (processes && now - processesCheckedAt < 2500) return processes
  processesCheckedAt = now
  const windows = process.platform === 'win32'
  const command = windows ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tasklist.exe') : '/bin/ps'
  const args = windows ? ['/fo', 'csv', '/nh'] : ['-A', '-o', 'comm=']
  processes = run(command, args, { windowsHide: true, timeout: 4000, maxBuffer: 2 * 1024 * 1024 }).then(({ stdout }) => {
    const names = stdout.split(/\r?\n/).map(line => windows ? line.match(/^"((?:[^"]|"")*)"/)?.[1] : path.basename(line.trim()))
    return new Set(names.filter(Boolean).map(normalizedProcess))
  }).catch(() => new Set())
  return processes
}

async function readBatteryCharge() {
  let numbers = []
  if (process.platform === 'win32') {
    const system = process.env.SystemRoot || 'C:\\Windows'
    const powershell = path.join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const { stdout } = await run(powershell, [
      '-NoProfile', '-NonInteractive', '-Command', 'Get-CimInstance -ClassName Win32_Battery | Select-Object -ExpandProperty EstimatedChargeRemaining',
    ], { windowsHide: true, timeout: 5000 })
    numbers = stdout.trim().split(/\s+/).filter(Boolean).map(Number)
  } else if (process.platform === 'darwin') {
    const { stdout } = await run('/usr/bin/pmset', ['-g', 'batt'], { timeout: 3000 })
    numbers = [...stdout.matchAll(/\b(\d{1,3})%/g)].map(match => Number(match[1]))
  } else if (process.platform === 'linux') {
    const root = '/sys/class/power_supply'
    for (const entry of await fs.readdir(root)) {
      const supply = path.join(root, entry)
      const type = await fs.readFile(path.join(supply, 'type'), 'utf8').catch(() => '')
      if (type.trim() !== 'Battery') continue
      const capacity = await fs.readFile(path.join(supply, 'capacity'), 'utf8').catch(() => '')
      if (capacity.trim()) numbers.push(Number(capacity))
    }
  }
  const valid = numbers.filter(value => Number.isFinite(value) && value >= 0 && value <= 100)
  return valid.length ? Math.min(...valid) : null
}

function batteryCharge() {
  const now = Date.now()
  if (chargeCheck && now - chargeCheckedAt < 15_000) return chargeCheck
  chargeCheckedAt = now
  chargeCheck = readBatteryCharge().catch(() => null)
  return chargeCheck
}

async function workflowStatus(directory, rules = {}, powerMonitor) {
  let onBattery = null
  try { onBattery = powerMonitor?.isOnBatteryPower() ?? null } catch {}
  const watched = Array.isArray(rules?.pauseProcesses)
    ? rules.pauseProcesses.filter(name => typeof name === 'string' && name.trim() && name.length <= 128).slice(0, 64)
    : []
  const checkCharge = rules?.pauseOnBattery === true && onBattery === true
  const [freeGB, running, batteryPercent] = await Promise.all([
    availableGB(directory), watched.length ? processNames() : null, checkCharge ? batteryCharge() : null,
  ])
  const active = watched.find(name => running?.has(normalizedProcess(name)))
  const diskLimit = Number(rules?.pauseDiskGB)
  let pausedReason = null
  if (checkCharge && batteryPercent === null) pausedReason = 'El equipo funciona con batería y no se pudo consultar la carga.'
  else if (checkCharge && batteryPercent <= 20) pausedReason = `La batería está al ${batteryPercent} %.`
  else if (diskLimit > 0 && freeGB !== null && freeGB < diskLimit) pausedReason = 'El disco está por debajo del espacio libre configurado.'
  else if (active) pausedReason = `Proceso activo: ${active.trim()}.`
  return {
    freeGB, onBattery, pausedReason, cpus: os.availableParallelism(), platform: process.platform,
    ...(batteryPercent !== null ? { batteryPercent } : {}),
  }
}

// The watch ledger is never a source of paths or permissions. Re-scan the
// authorized folder first, then compare fingerprints of current files only.
const watchHash = value => createHash('sha256').update(value).digest('hex')
const watchFile = profile => path.join(profile, 'watch-state-v1.json')
const fingerprint = (target, signature) => watchHash(target + '\0' + signature)
let watchWrite = Promise.resolve()
function updateWatchState(operation) {
  watchWrite = watchWrite.catch(() => {}).then(operation)
  return watchWrite
}
async function retryWatchWrite(operation) {
  // Windows can briefly deny replacing a file while a reader has it open.
  // Retry the same atomic operation, never unlink the previous valid ledger.
  for (let attempt = 0; ; attempt++) {
    try { return await operation() }
    catch (error) {
      if (attempt >= 8 || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) throw error
      await delay(12 * 2 ** attempt + Math.floor(Math.random() * 20))
    }
  }
}
function clearWatchState(profile) {
  return updateWatchState(() => retryWatchWrite(() => fs.rm(watchFile(profile), { force: true })))
}
function isStagingMedia(target) {
  return /(?:^|[\\/])\.(?:neoncompress|framepress)-/i.test(target)
}

function watchedMedia(target) {
  return !isStagingMedia(target) &&
    !/\.(?:part|partial|tmp|crdownload)(?:_\d+)?(?:\.[^.\\/]+)?$/i.test(target)
}
async function openWatchState(profile, folder) {
  const file = watchFile(profile)
  const scope = watchHash(path.resolve(folder))
  await watchWrite.catch(() => {})
  let previous
  try {
    const saved = JSON.parse(await fs.readFile(file, 'utf8'))
    if (saved?.scope === scope && Array.isArray(saved.files) &&
        saved.files.every(value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value))) {
      previous = new Set(saved.files)
    }
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error
  }
  return {
    baseline(current, legacy) {
      if (!previous) return current
      const restored = new Map([...current].filter(([target, signature]) =>
        previous.has(fingerprint(target, signature)) ||
        (legacy.has(target) && previous.has(fingerprint(target, legacy.get(target))))))
      previous = undefined
      return restored
    },
    save(seen, active) {
      return updateWatchState(async () => {
        if (!active()) return
        const files = [...seen].map(([target, signature]) => fingerprint(target, signature))
        const staged = file + '.' + randomUUID() + '.tmp'
        await fs.mkdir(profile, { recursive: true })
        try {
          await fs.writeFile(staged, JSON.stringify({ scope, files }), { flag: 'wx', mode: 0o600 })
          await retryWatchWrite(() => active() ? fs.rename(staged, file) : undefined)
        } finally {
          await fs.rm(staged, { force: true }).catch(() => {})
        }
      })
    },
  }
}

async function watchInputFolder(folder, mode, scan, ingest, onError, options = {}) {
  const { settleTime = 650, pollInterval = 2000, cacheFolder, active = () => true } = options
  const maxAttempts = 3
  let stopped = false
  let initialized = false
  let running = false
  let pending = false
  let timer
  let scheduledAt = Infinity
  let watcher
  let scanFailures = 0
  let seen = new Map()
  let candidates = new Map()
  let dirty = false
  const ledger = cacheFolder ? await openWatchState(cacheFolder, folder) : undefined
  const currentWatcher = () => !stopped && active()

  function schedule(milliseconds) {
    if (!currentWatcher()) return
    const time = performance.now() + milliseconds
    if (timer && scheduledAt <= time) return
    clearTimeout(timer)
    scheduledAt = time
    timer = setTimeout(() => {
      timer = undefined
      scheduledAt = Infinity
      void tick()
    }, milliseconds)
    timer.unref()
  }

  async function tick() {
    if (!currentWatcher()) return
    if (running) { pending = true; return }
    running = true
    try {
      const entries = (await scan()).filter(entry => watchedMedia(entry.path))
      if (!currentWatcher()) return
      const current = new Map(entries.map(entry => [entry.path, entry.signature]))
      if (!initialized) {
        const legacy = new Map(entries.filter(entry => typeof entry.legacySignature === 'string').map(entry => [entry.path, entry.legacySignature]))
        seen = ledger ? ledger.baseline(current, legacy) : current
        initialized = true
        dirty = true
      }

      const now = performance.now()
      const found = []
      const nextCandidates = new Map()
      for (const [target, signature] of seen) {
        if (current.get(target) !== signature) {
          seen.delete(target)
          dirty = true
        }
      }
      for (const entry of entries) {
        if (seen.get(entry.path) === entry.signature) continue
        if (entry.output) {
          seen.set(entry.path, entry.signature)
          dirty = true
          continue
        }
        const previous = candidates.get(entry.path)
        if (previous?.signature !== entry.signature) {
          nextCandidates.set(entry.path, { signature: entry.signature, availableAt: now + settleTime, attempts: 0 })
        } else if (now >= previous.availableAt) {
          found.push(entry)
        } else {
          nextCandidates.set(entry.path, previous)
        }
      }

      if (found.length) {
        let failed
        try {
          const result = await ingest(found)
          failed = new Set(Array.isArray(result?.failures) ? result.failures : [])
        } catch (error) {
          failed = new Set(found.map(entry => entry.path))
          if (!stopped) onError(error)
        }
        if (!currentWatcher()) return
        for (const { path: target, signature } of found) {
          const attempts = candidates.get(target).attempts + 1
          if (!failed.has(target) || attempts >= maxAttempts) {
            seen.set(target, signature)
            dirty = true
          } else {
            nextCandidates.set(target, {
              signature, attempts, availableAt: performance.now() + settleTime * 2 ** (attempts - 1),
            })
          }
        }
      }
      candidates = nextCandidates
      if (dirty && ledger) await ledger.save(seen, currentWatcher)
      dirty = false
      scanFailures = 0
    } catch (error) {
      scanFailures++
      if (currentWatcher()) onError(error)
    } finally {
      running = false
      if (currentWatcher()) {
        if (pending) schedule(settleTime)
        if (mode === 'poll') schedule(pollInterval)
        if (scanFailures >= maxAttempts) schedule(30_000)
        if (scanFailures > 0 && scanFailures < maxAttempts) schedule(settleTime * 2 ** (scanFailures - 1))
        if (candidates.size && scanFailures < maxAttempts) {
          const firstAvailable = [...candidates.values()].reduce((earliest, item) => Math.min(earliest, item.availableAt), Infinity)
          schedule(Math.max(scanFailures ? settleTime : 0, Math.ceil(firstAvailable - performance.now())))
        }
      }
      pending = false
    }
  }

  if (mode === 'events') {
    const fallback = error => {
      if (!currentWatcher()) return
      watcher?.close()
      mode = 'poll'
      schedule(pollInterval)
      onError(error)
    }
    try {
      watcher = watch(folder, { recursive: true, persistent: false }, () => {
        if (running) pending = true
        else schedule(settleTime)
      })
      watcher.on('error', fallback)
    } catch (error) {
      fallback(error)
    }
  }
  await tick()
  return () => {
    stopped = true
    clearTimeout(timer)
    watcher?.close()
  }
}

function trayBitmap(nativeImage) {
  const width = 24
  const pixels = Buffer.alloc(width * width * 4)
  for (let y = 2; y < 22; y++) {
    for (let x = 2; x < 22; x++) {
      if ((x < 4 || x > 19) && (y < 4 || y > 19)) continue
      const offset = (y * width + x) * 4
      const white = (x === 7 || x === 16) && y >= 9 && y <= 16
        || (y === 9 || y === 16) && x >= 7 && x <= 16
        || y === 7 && x >= 8 && x <= 15
      pixels.set(white ? [255, 255, 255, 255] : [232, 73, 116, 255], offset)
    }
  }
  return nativeImage.createFromBitmap(pixels, { width, height: width })
}

function createMinimizeController({ nativeImage, Tray, Menu, translate = text => text }) {
  let tray
  let policy = 'taskbar'
  let window
  const showWindow = () => {
    if (!window || window.isDestroyed()) return
    window.setSkipTaskbar(false)
    if (window.isMinimized()) window.restore()
    window.show()
    window.focus()
  }
  const translateMenu = () => {
    tray?.setContextMenu(Menu.buildFromTemplate([{ label: translate('Abrir NeonCompress'), click: showWindow }]))
  }

  return {
    attach(next) {
      window = next
      window.on('minimize', () => {
        if (policy !== 'tray') return
        if (!tray) {
          tray = new Tray(trayBitmap(nativeImage))
          tray.setToolTip(productName)
          translateMenu()
          tray.on('click', showWindow)
        }
        window.setSkipTaskbar(true)
        window.hide()
      })
      window.on('closed', () => {
        tray?.destroy()
        tray = undefined
        window = undefined
      })
    },
    setPolicy(next) {
      policy = next === 'tray' ? 'tray' : 'taskbar'
      if (policy === 'taskbar' && tray) {
        showWindow()
        tray.destroy()
        tray = undefined
      }
      if (policy === 'tray' && tray) translateMenu()
    },
  }
}

module.exports = { productName, setDesktopIdentity, createPathAuthority, workflowStatus, workflowInfo, watchInputFolder,
  watchedMedia, isStagingMedia, clearWatchState, createMinimizeController }
