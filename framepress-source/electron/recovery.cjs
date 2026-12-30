const fs = require('node:fs/promises')
const path = require('node:path')
const { createHash, randomUUID } = require('node:crypto')
const { fileIdentity, directoryIdentity, isSeal, replaceJSON, samePublishedFile, sealFile } = require('./file-identity.cjs')
const { restoreDisplaced } = require('./selection.cjs')
const invalid = 'La cola de recuperación está dañada o no es válida.'
const changedSource = 'El video de origen ha cambiado. Vuelve a añadirlo antes de comprimir.'
const limit = 8 * 1024 * 1024

function sourceKey(source) {
  return source.path + '\0' + (source.dvdTitle ?? '')
}

function sourceRef(item) {
  return { path: item.path, ...(item.dvdTitle !== undefined && { dvdTitle: item.dvdTitle }) }
}

function validRef(item) {
  return typeof item?.path === 'string' && path.isAbsolute(item.path) &&
    (item.dvdTitle === undefined || (Number.isSafeInteger(item.dvdTitle) && item.dvdTitle >= 1))
}

function validIntent(intent) {
  if (!validRef(intent) || !isSeal(intent.seal)) return false
  if (intent.directory !== undefined && (!validRef(intent.directory) ||
      typeof intent.directory.version !== 'string' || path.dirname(intent.path) !== intent.directory.path)) return false
  const previous = intent.previous
  return previous === undefined || validRef(previous) && isSeal(previous.seal) &&
    path.dirname(previous.path) === path.dirname(intent.path) &&
    /^\.NeonCompress-previous-[0-9a-f-]{36}$/i.test(path.basename(previous.path))
}

function validItem(item) {
  return validRef(item) && Number.isSafeInteger(item.sequence) && item.sequence >= 1 &&
    typeof item.version === 'string' && Boolean(item.version) &&
    (item.retired === undefined || item.retired === true) &&
    (item.intent === undefined || validIntent(item.intent))
}

const isRecord = value => Boolean(value && typeof value === 'object' && !Array.isArray(value))

async function discVersion(dvd, fileVersion) {
  const digest = createHash('sha256')
  for (const name of [...dvd.protectedPaths].sort()) {
    const version = await fileVersion(name)
    if (!version) throw new Error(invalid)
    digest.update(name + '\0' + version + '\0')
  }
  return digest.digest('hex')
}

function createRecovery(root, { knownFiles, authority, fileVersion, readDvd }) {
  const file = path.join(root, 'recovery-v1.json')
  const quarantined = file + '.quarantine'
  let pending = Promise.resolve()
  let snapshot
  const serial = fn => {
    const next = pending.then(fn)
    pending = next.catch(() => {})
    return next
  }

  function safeOptions(options) {
    if (![options, options?.settings?.video, options?.selection?.destination, options?.selection?.automation, options?.runtime].every(isRecord) ||
        typeof options.folder !== 'string' || !Number.isSafeInteger(options.batchSize) || options.batchSize < 1 || options.batchSize > 1000 ||
        !Array.isArray(options.lastAudioIndices) || !Array.isArray(options.lastSubtitleIndices))
      throw new Error(invalid)
    const result = structuredClone(options)
    Object.assign(result.selection.destination, { single: 'rename', batch: 'rename' })
    Object.assign(result.selection.automation, { after: 'none', sourceAction: 'keep', autoStart: false, autoQueue: false })
    result.allowTrackOmissions = false
    return result
  }

  async function write(data) {
    if (Buffer.byteLength(JSON.stringify(data)) > limit) throw new Error(invalid)
    await replaceJSON(file, data)
    snapshot = data
  }

  function save(items, options) {
    return serial(async () => {
      if (!Array.isArray(items) || !items.length || items.length > 1000) throw new Error(invalid)
      const settings = safeOptions(options)
      const entries = [], discs = new Map(), unique = new Set(), active = new Set()
      for (const { videoId, sequence, jobEdit } of items) {
        const video = knownFiles.get(videoId)
        if (!video || unique.has(videoId) || !Number.isSafeInteger(sequence) || sequence < 1) throw new Error(invalid)
        unique.add(videoId)
        const source = sourceRef({ path: video.path, dvdTitle: video.dvd?.number })
        if (active.has(sourceKey(source))) throw new Error(invalid)
        active.add(sourceKey(source))
        if (video.dvd && !discs.has(video.path)) discs.set(video.path, await discVersion(video.dvd, fileVersion))
        const version = video.dvd ? discs.get(video.path) : await fileVersion(video.path).catch(() => null)
        if (!version || version !== video.sourceVersion) throw new Error(changedSource)
        entries.push({ ...source, version, sequence, jobEdit })
      }
      await authority.rememberSources([...unique].map(id => knownFiles.get(id)))
      const committed = (snapshot?.committed ?? []).filter(entry => !active.has(sourceKey(entry))).slice(-1000)
      const terminal = (snapshot?.terminal ?? []).filter(entry => !active.has(sourceKey(entry))).slice(-1000)
      await write({ version: 2, items: entries, committed, terminal, options: settings })
      await fs.rm(quarantined, { force: true })
    })
  }

  function find(video, sequence) {
    return snapshot?.items.findIndex(item => item.path === video.path && item.dvdTitle === video.dvd?.number &&
      item.sequence === sequence) ?? -1
  }

  function prepare(video, sequence, target, seal, previous, directory) {
    return serial(async () => {
      const index = find(video, sequence)
      if (index < 0) return
      if (!validIntent({ path: target, seal, previous, directory })) throw new Error(invalid)
      const items = snapshot.items.slice()
      const { identity, sha256, size, version } = seal
      items[index] = { ...items[index], intent: { path: target, seal: { identity, sha256, size, version }, previous, directory } }
      await write({ ...snapshot, items })
    })
  }

  function retire(items) {
    return serial(async () => {
      if (!Array.isArray(items) || items.length > 1000 || items.some(item =>
        !knownFiles.has(item?.videoId) || !Number.isSafeInteger(item.sequence) || item.sequence < 1)) throw new Error(invalid)
      if (!snapshot) return
      const positions = new Set(items.map(item => find(knownFiles.get(item.videoId), item.sequence)).filter(index => index >= 0))
      if (!positions.size) return
      const remaining = snapshot.items.map((item, index) => positions.has(index) && !item.retired ? { ...item, retired: true } : item)
      if (remaining.some((item, index) => item !== snapshot.items[index])) await write({ ...snapshot, items: remaining })
    })
  }

  function finish(video, sequence) {
    return serial(async () => {
      const index = find(video, sequence)
      if (index < 0) return
      const items = snapshot.items.slice()
      const [complete] = items.splice(index, 1)
      const committed = [...(snapshot.committed ?? []), sourceRef(complete)].slice(-1000)
      await write({ ...snapshot, items, committed })
    })
  }

  function clear() {
    return serial(async () => {
      await fs.rm(file, { force: true })
      await fs.rm(file + '.tmp', { force: true })
      await fs.rm(quarantined, { force: true })
      snapshot = undefined
    })
  }

  async function quarantine() {
    const marker = { invalid: true, items: [], changed: 0, committed: [], affected: [] }
    // Keep a durable marker so a second interrupted launch still requires
    // manual review, even if the damaged journal was already moved away.
    // If writing the marker fails, leave the original damaged journal in
    // place so a second launch still knows not to resume automatically.
    const marked = await replaceJSON(quarantined, { invalid: true }).then(() => true, () => false)
    if (marked) await fs.rename(file, file + '.corrupt-' + randomUUID()).catch(() => {})
    snapshot = undefined
    return marker
  }

  async function restorePrevious(intent, item, options, approvedSources) {
    const previous = intent.previous
    if (!isSeal(previous.seal) || path.dirname(previous.path) !== path.dirname(intent.path) ||
        !/^\.NeonCompress-previous-[0-9a-f-]{36}$/i.test(path.basename(previous.path))) return false
    const selected = options.selection.destination
    const root = selected.sourceFolder && !item.dvdTitle && approvedSources.has(item.path)
      ? path.dirname(item.path) : await authority.restoreFolder?.('output', selected.folder || options.folder)
    if (!root || await fs.realpath(path.dirname(intent.path)) !== path.dirname(intent.path)) return false
    const relative = path.relative(root, path.dirname(intent.path))
    if (path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep)) return false
    if (!samePublishedFile(previous.seal, await sealFile(previous.path))) return false
    await restoreDisplaced(previous.path, intent.path)
    return true
  }

  async function reconcile(intent, item, options, approvedSources) {
    if (!intent || typeof intent.path !== 'string' || !path.isAbsolute(intent.path) || !isSeal(intent.seal)) return 'pending'
    try {
      if (intent.directory && (await directoryIdentity(intent.directory.path))?.version !== intent.directory.version) return 'changed'
      const current = await fileIdentity(intent.path)
      if (!current) {
        if (intent.previous && typeof intent.previous.path === 'string' && path.isAbsolute(intent.previous.path) &&
            await fileIdentity(intent.previous.path)) {
          return await restorePrevious(intent, item, options, approvedSources) ? 'pending' : 'changed'
        }
        return 'pending'
      }
      if (current.identity !== intent.seal.identity) {
        // It can be the still-unmodified previous file, from a shutdown
        // before displacement. Otherwise require manual review.
        return isSeal(intent.previous?.seal) && current.version === intent.previous.seal.version ? 'pending' : 'changed'
      }
      const actual = await sealFile(intent.path)
      return samePublishedFile(intent.seal, actual) ? 'committed' : 'changed'
    } catch { return 'changed' }
  }

  function load({ tolerant = false } = {}) {
    return serial(async () => {
      const damaged = async () => {
        const result = await quarantine()
        if (!tolerant) throw new Error(invalid)
        return result
      }
      if (await fs.lstat(quarantined).catch(() => null)) {
        if (!tolerant) throw new Error(invalid)
        return { invalid: true, items: [], changed: 0, committed: [], affected: [] }
      }
      const stat = await fs.lstat(file).catch(error => {
        if (error.code !== 'ENOENT') throw error
      })
      if (!stat) return null
      if (!stat.isFile() || stat.size > limit) return damaged()
      let data, options
      try {
        data = JSON.parse(await fs.readFile(file, 'utf8'))
        if (![1, 2].includes(data?.version) || !Array.isArray(data.items) ||
            data.items.length > 1000 || data.items.some(item => !validItem(item))) return damaged()
        if (data.version === 2 && (!Array.isArray(data.committed) || data.committed.length > 1000 ||
            data.committed.some(item => !validRef(item)))) return damaged()
        if (data.terminal !== undefined && (!Array.isArray(data.terminal) || data.terminal.length > 1000 ||
            data.terminal.some(item => !validRef(item)))) return damaged()
        options = safeOptions(data.options)
      } catch { return damaged() }
      const approved = new Set((await authority.findSources(data.items.map(item => item.path))).map(item => item.path))
      const committed = new Map((data.committed ?? []).filter(validRef).map(item => [sourceKey(item), sourceRef(item)]))
      const terminal = new Map((data.terminal ?? []).map(item => [sourceKey(item), sourceRef(item)]))
      const discs = new Map(), keys = new Set(), items = [], affected = new Map()
      for (const item of [...data.items, ...committed.values(), ...terminal.values()]) affected.set(sourceKey(item), sourceRef(item))
      let changed = 0
      for (const item of data.items) {
        const outcome = await reconcile(item.intent, item, options, approved)
        const key = sourceKey(item)
        if (outcome === 'committed') {
          committed.set(key, sourceRef(item))
          terminal.delete(key)
          continue
        }
        if (item.retired) { terminal.set(key, sourceRef(item)); continue }
        const { path: target, dvdTitle, sequence } = item
        if (outcome === 'changed' || !approved.has(target) || keys.has(key)) { changed++; continue }
        try {
          if (await fs.realpath(target) !== target) { changed++; continue }
          let version
          if (dvdTitle !== undefined) {
            if (path.basename(target).toUpperCase() !== 'VIDEO_TS.IFO') { changed++; continue }
            if (!discs.has(target)) discs.set(target, await readDvd(path.dirname(target)))
            const disc = discs.get(target)
            const title = disc.titles.find(entry => entry.number === dvdTitle)
            if (disc.marker !== target || !title) { changed++; continue }
            version = disc.version ??= await discVersion(title, fileVersion)
          } else version = await fileVersion(target)
          if (!version || version !== item.version) { changed++; continue }
          keys.add(key)
          items.push({ ...sourceRef(item), sourceVersion: version, sequence, ...(item.jobEdit && { jobEdit: item.jobEdit }) })
        } catch { changed++ }
      }
      // Preserve certificates and terminal keys if a restored batch is
      // interrupted a second time before its renderer clears the journal.
      const committedItems = [...committed.values()].slice(-1000)
      const terminalItems = [...terminal.values()].slice(-1000)
      snapshot = { ...data, version: 2, committed: committedItems, terminal: terminalItems }
      return { options, items, changed, committed: committedItems, terminal: terminalItems, affected: [...affected.values()] }
    })
  }
  return { save, load, clear, prepare, finish, retire, drain: () => pending }
}
module.exports = { createRecovery, discVersion }
