const { randomUUID } = require('node:crypto')
const path = require('node:path')
const { directoryIdentity } = require('./file-identity.cjs')
const { destinationFolder, filenameFor, collisionMode, resolveOutput, pathKey,
  existingOutput, numberedPath, sameFileState } = require('./selection.cjs')

const invalid = 'La cola cambió después de revisar los destinos. Vuelve a iniciar la compresión.'
const invalidJob = 'El trabajo de compresión no es válido.'
const missing = 'Agrega el video antes de comprimirlo.'

function requestedFilename(video, request) {
  return filenameFor(video, {
    destination: request.selection?.destination, format: request.settings?.container?.format,
    profileName: request.profileName, sequence: request.sequence,
  })
}

// Plans never create a placeholder or grant write access. The main process
// retains all paths and overwrite approvals. The UI can only refer to the ID.
async function planDestinations(requests, { getVideo, folderFor, protectedPaths, resolveConflict }) {
  if (!Array.isArray(requests) || !requests.length) throw new Error(invalidJob)
  const pending = new Map()
  const directories = new Map()
  const requested = new Set()
  const reserved = new Set()
  const originals = new Set(protectedPaths().map(pathKey))
  const next = new Map()
  const rows = []
  const identity = async folder => {
    const key = pathKey(folder)
    if (!directories.has(key)) directories.set(key, await directoryIdentity(folder))
    return directories.get(key)
  }

  // First collect the preferred names AND the folders required by keepTree.
  // Never take a sibling's unique preferred name as a duplicate's suffix.
  for (const request of requests) {
    if (!request || typeof request.videoId !== 'string' || pending.has(request.videoId) ||
        !Number.isSafeInteger(request.sequence) || request.sequence < 1 ||
        !Number.isSafeInteger(request.batchSize) || request.batchSize < 1) throw new Error(invalidJob)
    const video = getVideo(request.videoId)
    if (!video) throw new Error(missing)
    const folder = await folderFor(video, request)
    const root = await identity(folder)
    if (!root || path.relative(folder, root.path)) throw new Error(invalid)
    const target = await destinationFolder(video, folder, request, { create: false })
    const directory = await identity(target)
    if (directory && path.relative(target, directory.path)) throw new Error(invalid)
    const preferred = path.join(target, requestedFilename(video, request))
    requested.add(pathKey(preferred))
    for (let dir = target; ; dir = path.dirname(dir)) {
      reserved.add(pathKey(dir))
      if (dir === folder || dir === path.dirname(dir)) break
    }
    pending.set(video.id, { preferred, root, directory, request, source: video.path })
  }

  async function availableName(file) {
    const key = pathKey(file)
    for (let i = next.get(key) || 1; i < 1000; i++) {
      const candidate = numberedPath(file, i)
      const name = pathKey(candidate)
      if (reserved.has(name) || requested.has(name) || originals.has(name) || await existingOutput(candidate)) continue
      next.set(key, i + 1)
      return candidate
    }
    throw new Error('La carpeta tiene demasiados videos con el mismo nombre.')
  }

  const entries = new Map()
  for (const [videoId, { preferred, root, directory, request, source }] of pending) {
    const { sequence } = request
    const key = pathKey(preferred)
    const mode = collisionMode(request)
    let reason = originals.has(key) ? 'source' : reserved.has(key) ? 'queue' : null
    let decision
    if (reason) {
      // An overwrite policy is never permission to destroy a sibling's
      // output or a loaded source. Skip is deterministic in queue order.
      decision = { action: mode === 'skip' ? 'skip' : 'rename' }
    } else {
      decision = await resolveOutput(preferred, mode, protectedPaths, resolveConflict)
      if (decision.action !== 'create') reason = 'disk'
      if (decision.action === 'changed') decision = { action: 'rename' }
    }
    const { action } = decision
    const file = action === 'rename' ? await availableName(preferred) : preferred
    const own = pathKey(file)
    reserved.add(own)
    rows.push({ videoId, sequence, path: file, action, reason })
    entries.set(videoId, {
      file, preferred, action,
      reservedByOther: candidate => {
        const name = pathKey(candidate)
        return originals.has(name) || name !== own && reserved.has(name)
      },
      check(video, job, base, currentRoot, currentDirectory) {
        if (video.id !== videoId || video.path !== source || job.sequence !== sequence ||
            mode !== collisionMode(job) || pathKey(base) !== key || root.version !== currentRoot.version ||
            (directory && currentDirectory && directory.version !== currentDirectory.version)) throw new Error(invalid)
      },
      async approvedOverwrite() {
        if (action !== 'overwrite') return null
        // Never transfer a preflight approval to an intervening replacement.
        return sameFileState(decision.stat, await existingOutput(file)) ? decision : { action: 'rename' }
      },
    })
  }
  const id = randomUUID()
  return {
    summary: { id, rows },
    entry(job) {
      if (job.destinationPlanId !== id || !entries.has(job.videoId)) throw new Error(invalid)
      return entries.get(job.videoId)
    },
  }
}

module.exports = { planDestinations, requestedFilename, invalidPlanMessage: invalid }
