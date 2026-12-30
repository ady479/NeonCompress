const os = require('node:os')
const path = require('node:path')
const { readFileSync } = require('node:fs')
const { createHash } = require('node:crypto')
const { estimatedPixels } = require('./media-options.cjs')
const MiB = 1024 ** 2

// The packager embeds the digest of the x64 binding in the protected bundle.
function loadWorkerApi() {
  if (process.platform !== 'win32') return null
  const hash = '__ENGINE_BINDING_SHA256__'
  const file = path.resolve(__dirname, hash.length === 64 ? '../../engine.node' : '../native/engine.node')
  if (hash.length === 64 && createHash('sha256').update(readFileSync(file)).digest('hex') !== hash) {
    throw new Error('No se pudo verificar el módulo de recursos de NeonCompress.')
  }
  return require(file)
}

function lockFile(api, file, move = false) {
  const acquire = move ? api?.lockMove : api?.lockRead
  if (!acquire || !path.isAbsolute(file)) return null
  const handle = acquire(path.toNamespacedPath(file))
  if (!handle) return null
  let active = true
  return {
    release() {
      if (active) api(7, handle, 0)
      active = false
    },
    ...(move && { move: target => api.moveLocked(handle, path.toNamespacedPath(target)) }),
  }
}

function lockStagedFile(file) {
  const api = loadWorkerApi()
  return api?.moveLocked ? lockFile(api, file, true) : null
}

// Reserve space for lookahead before the first memory sample. This is an
// admission estimate, never a hard memory cap that can kill a running job.
function estimateMemory(video, settings) {
  let pixels
  try { pixels = estimatedPixels(video, settings?.picture) }
  catch { pixels = Math.max(1920 * 1080, (video.width || 0) * (video.height || 0)) }
  const depth = settings?.video?.bitDepth === 8 ? 0.75 : 1
  const cost = settings?.video?.preset <= 3 ? 1400 : 850
  return Math.ceil(192 * MiB + pixels * cost * depth)
}

function createEngine({ api = loadWorkerApi(), clock = () => performance.now() / 1000,
  free = os.freemem, total = os.totalmem, cores = os.cpus().length || 1 } = {}) {
  const active = new Set()
  let queuePaused = false
  let timer
  const live = worker => worker.child.exitCode === null && worker.child.signalCode === null
  function freeze(worker, pause) {
    if (!live(worker) || worker.frozen === pause) return true
    let ok
    if (api) ok = worker.bound && api(pause ? 1 : 2, worker.child.pid, 0) === 1
    else ok = worker.child.kill(pause ? 'SIGSTOP' : 'SIGCONT')
    if (ok) worker.frozen = pause
    return ok
  }
  function rebalance() {
    if (!api) return
    const workers = [...active].filter(j => j.smart && !j.paused() && !j.cancelled).flatMap(j => [...j.workers].filter(live))
    for (const w of workers) {
      const percent = Math.max(1, Math.floor(w.job.cpu / workers.length))
      if (w.bound && api(5, w.child.pid, percent) !== 1) w.job.weakLimit = true
    }
  }
  function measure(job) {
    let bytes = 0, cpu = 0, measured = false, cpuKnown = false
    const stamp = clock()
    for (const w of job.workers) {
      if (!w.bound || !live(w)) continue
      const used = api(3, w.child.pid, 0)
      const seconds = api(4, w.child.pid, 0)
      if (used > 0) { bytes += used; measured = true }
      if (seconds >= 0) {
        if (w.sample && stamp > w.sample.stamp) {
          cpu += (seconds - w.sample.seconds) / (stamp - w.sample.stamp)
          cpuKnown = true
        }
        w.sample = { stamp, seconds }
      }
    }
    job.memoryBytes = measured ? bytes : null
    job.peak = Math.max(job.peak, bytes)
    job.cpuPercent = cpuKnown ? Math.max(0, Math.min(100, 100 * cpu / cores)) : null
  }
  function permit(job, freeBytes) {
    job.waitingFor = undefined
    // A drive can read only one title efficiently. VIDEO_TS on a hard disk
    // carries no physicalDrive flag and can use all available queue lanes.
    if (job.drive && [...active].some(other => other !== job && other.started && other.drive === job.drive)) {
      job.waitingFor = 'drive'
      return false
    }
    if (!job.smart) return true
    const reserve = Math.min(2048 * MiB, total() * 0.1)
    let outstanding = 0, running = 0
    for (const other of active) {
      if (!other.started) continue
      running++
      outstanding += Math.max(0, other.expected - (other.memoryBytes || 0))
    }
    // A small PC may have less total memory than our conservative estimate.
    // Require real headroom even for the first job and flag reduced headroom.
    job.minimum = running ? reserve + outstanding + job.expected
      : Math.min(total() * 0.4, job.expected + Math.min(512 * MiB, reserve))
    if (freeBytes < job.minimum) {
      job.waitingFor = 'memory'
      return false
    }
    job.lowHeadroom = job.expected > freeBytes
    return true
  }
  function tick() {
    const freeBytes = free()
    for (const job of active) {
      measure(job)
      if (job.cancelled) continue
      if (!job.paused() && (job.started || permit(job, freeBytes))) {
        job.started = true
        job.wake()
      }
      job.report()
    }
  }
  function setPause(value, diskJob) {
    if (typeof value !== 'boolean') throw new TypeError('El estado de pausa no es válido.')
    if ((diskJob ? diskJob.diskPaused : queuePaused) === value) return
    const changed = []
    const jobs = diskJob ? [diskJob] : [...active]
    for (const job of jobs) {
      if (job.cancelled) continue
      const desired = diskJob ? queuePaused || value : job.diskPaused || value
      if (job.paused() === desired) continue
      for (const worker of job.workers) {
        if (!freeze(worker, desired)) {
          for (const item of changed.reverse()) freeze(item, !desired)
          throw new Error('No se pudo cambiar la pausa del trabajo activo.')
        }
        changed.push(worker)
      }
    }
    if (diskJob) diskJob.diskPaused = value
    else queuePaused = value
    const stamp = clock()
    for (const job of jobs) job.updatePause(queuePaused || job.diskPaused, stamp)
    rebalance()
    tick()
  }
  function open(video, request, signal, send) {
    // Global and destination-specific pauses can overlap. Account for the
    // union of paused intervals exactly once in this job's monotonic clock.
    let pausedAt = queuePaused ? clock() : null
    let pausedTime = 0
    function now() { return (pausedAt ?? clock()) - pausedTime }
    const paused = () => pausedAt !== null
    let last = { phase: 'waiting', percent: 0, pass: 1, passes: request.settings?.video?.twoPass ? 2 : 1,
      frame: 0, encodingFps: null, speed: null, etaSeconds: null, elapsedSeconds: 0 }
    const waiters = new Set()
    const passSeconds = []
    const stageSeconds = {}
    let savePrompt = false
    let sampledAt = now()
    let advancedAt = sampledAt
    let writingAt = sampledAt
    let phaseStart = sampledAt
    let stageBaseline
    let passStart
    const job = {
      drive: video.dvd?.physicalDrive?.toUpperCase(), diskPaused: false, paused,
      updatePause(value, stamp) {
        if (value === paused()) return
        if (value) pausedAt = stamp
        else { pausedTime += stamp - pausedAt; pausedAt = null }
      },
      workers: new Set(), smart: request.runtime?.smartResources !== false, started: false,
      expected: estimateMemory(video, request.settings), peak: 0, cancelled: false,
      cpu: Number.isFinite(request.runtime?.cpuPercent) ? Math.min(100, Math.max(1, request.runtime.cpuPercent)) : 100,
      report() {
        if (job.cancelled || !active.has(job)) return
        const stamp = now()
        const age = Math.max(0, stamp - sampledAt)
        const quiet = Math.max(0, stamp - advancedAt)
        const stale = quiet >= 8 || paused()
        const precise = last.etaExactSeconds ?? last.etaSeconds
        const etaExactSeconds = stale || !(precise > quiet) ? null : precise - quiet
        const etaSeconds = etaExactSeconds === null ? null : last.etaSeconds - quiet
        const measuring = ['encoding', 'verifying', 'quality', 'preparing'].includes(last.phase)
        send({ ...last, paused: paused(), memoryBytes: job.memoryBytes ?? null,
          waitingFor: job.diskPaused ? 'disk' : savePrompt && last.phase === 'saving' ? 'conflict' : job.waitingFor, lowHeadroom: job.lowHeadroom,
          requiredBytes: job.minimum ?? job.expected, cpuPercent: job.cpuPercent ?? null, availableBytes: free(),
          // Audio may still be flushing while video timing is stale. Bytes
          // count as activity but never as evidence of a faster video rate.
          quietSeconds: measuring && !paused() ? Math.max(0, stamp - Math.max(advancedAt, writingAt)) : 0,
          // A ticking countdown is not a new speed observation.
          etaBasisSeconds: stale ? null : precise,
          etaExactSeconds,
          etaAge: quiet,
          stageElapsed: stamp - phaseStart,
          elapsedSeconds: (last.elapsedSeconds || 0) + (last.phase === 'waiting' || last.phase === 'done' ? 0 : age),
          encodingFps: stale ? null : last.encodingFps, speed: stale ? null : last.speed, etaSeconds })
      },
      wake() { for (const wake of waiters) wake(); waiters.clear() },
    }
    function onProgress(percent, details) {
      sampledAt = now()
      if (last.phase !== details.phase || last.pass !== details.pass) {
        if (last.phase === 'quality' || last.phase === 'verifying' ||
            (last.phase === 'saving' && details.phase === 'done' && !savePrompt)) {
          stageSeconds[last.phase] = Math.max(0, sampledAt - phaseStart)
        }
        advancedAt = phaseStart = sampledAt
        stageBaseline = undefined
      } else if (percent > last.percent || details.frame > last.frame ||
                 details.preparedFrames > (last.preparedFrames ?? 0)) advancedAt = sampledAt
      if (details.muxBytes > (last.muxBytes ?? 0)) writingAt = sampledAt
      if (last.phase === 'encoding' && (details.phase !== 'encoding' || details.pass !== last.pass)) {
        passSeconds[last.pass - 1] = Math.max(0, now() - passStart)
        passStart = undefined
      }
      if (details.phase === 'encoding') passStart ??= now()
      last = { percent, ...details }
      // The final progress block can be buffered while a disk pause races
      // the encoder's exit. Checks and publication don't write another copy
      // of the movie, so never hold them waiting for that disk threshold.
      if (job.diskPaused && finishedWriting()) {
        try { setPause(false, job) }
        catch { job.weakLimit = true }
      }
      job.report()
    }
    function finishedWriting() {
      return last.encodingComplete || ['verifying', 'quality', 'saving', 'done'].includes(last.phase)
    }
    function track(child) {
      if (!child.pid || !live({ child })) return
      const w = { child, job, frozen: false, bound: Boolean(api && api(0, child.pid, 0) === 1) }
      if (api && !w.bound && job.smart) job.weakLimit = true
      job.workers.add(w)
      child.once('close', () => {
        if (w.bound) api(6, child.pid, 0)
        job.workers.delete(w)
        rebalance()
      })
      rebalance()
      if (paused() && !job.cancelled && !freeze(w, true)) child.kill()
    }
    function stageProgress(frames) {
      if (!Number.isSafeInteger(frames) || frames < 1 || frames <= (last.stageFrames || 0)) return
      const stamp = now()
      advancedAt = stamp
      stageBaseline ??= { frames, stamp }
      const span = stamp - stageBaseline.stamp
      const rate = span >= 0.5 ? (frames - stageBaseline.frames) / span : 0
      const etaExactSeconds = rate > 0 && last.frame > frames ? (last.frame - frames) / rate : null
      last = { ...last, stageFrames: frames, stageTotalFrames: last.frame || undefined,
        etaExactSeconds, etaSeconds: etaExactSeconds === null ? null : Math.ceil(etaExactSeconds),
        elapsedSeconds: (last.elapsedSeconds || 0) + Math.max(0, stamp - sampledAt) }
      sampledAt = stamp
      job.report()
    }
    async function checkpoint() {
      while (!job.cancelled && (!job.started || paused())) await new Promise(resolve => waiters.add(resolve))
      signal.throwIfAborted()
    }
    function cancel() {
      job.cancelled = true
      for (const w of job.workers) if (w.frozen) freeze(w, false)
      job.wake()
    }
    function close() {
      signal.removeEventListener('abort', cancel)
      active.delete(job)
      if (!active.size) { clearInterval(timer); timer = undefined }
      else tick()
    }
    signal.addEventListener('abort', cancel, { once: true })
    active.add(job)
    if (signal.aborted) cancel()
    if (!timer) timer = setInterval(tick, 1000)
    if (!paused() && permit(job, free())) job.started = true
    else job.report()
    return { now, track, checkpoint, onProgress, stageProgress, close, passSeconds, stageSeconds,
      excludeSaveTiming: () => { savePrompt = true; job.report() },
      pauseDisk: value => value && finishedWriting() ? false : setPause(value, job),
      unavailable: () => job.weakLimit,
      peakMemoryBytes: () => job.peak }
  }
  function lockOutput(file) {
    return lockFile(api, file)?.release ?? null
  }
  return { open, pauseQueue: value => setPause(value), tick, lockOutput }
}

module.exports = { createEngine, estimateMemory, loadWorkerApi, lockStagedFile }
