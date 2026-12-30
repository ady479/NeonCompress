const { createHash, randomUUID } = require('node:crypto')
const fs = require('node:fs/promises')
const path = require('node:path')

const changed = 'El archivo cambió durante la operación. Se conservó el original.'

function describeFile(stat) {
  if (!stat?.isFile()) return null
  const identity = [stat.dev, stat.ino, stat.birthtimeNs, stat.mtimeNs, stat.size].join(':')
  return { identity, version: identity + ':' + stat.ctimeNs, size: Number(stat.size) }
}

async function fileIdentity(file) {
  return describeFile(await fs.lstat(file, { bigint: true }).catch(error => {
    if (['ENOENT', 'ENOTDIR'].includes(error.code)) return null
    throw error
  }))
}

async function fileVersion(file) {
  return (await fileIdentity(file))?.version ?? null
}

async function directoryIdentity(file) {
  const missing = error => {
    if (['ENOENT', 'ENOTDIR'].includes(error.code)) return null
    throw error
  }
  const resolved = await fs.realpath(file).catch(missing)
  if (!resolved) return null
  const stat = await fs.lstat(resolved, { bigint: true }).catch(missing)
  if (!stat?.isDirectory() || await fs.realpath(file).catch(missing) !== resolved) return null
  return { path: resolved, version: [stat.dev, stat.ino, stat.birthtimeNs, resolved].join(':') }
}

async function sealFile(file, signal) {
  signal?.throwIfAborted()
  const before = await fileIdentity(file)
  if (!before) throw new Error(changed)
  const handle = await fs.open(file, 'r')
  try {
    if (describeFile(await handle.stat({ bigint: true }))?.version !== before.version) throw new Error(changed)
    const hash = createHash('sha256')
    for await (const chunk of handle.createReadStream({ autoClose: false, highWaterMark: 1024 * 1024, signal })) {
      hash.update(chunk)
    }
    if (describeFile(await handle.stat({ bigint: true }))?.version !== before.version ||
        (await fileIdentity(file))?.version !== before.version) throw new Error(changed)
    return { ...before, sha256: hash.digest('hex') }
  } finally { await handle.close() }
}

function samePublishedFile(staged, actual) {
  // Moving or linking a file can legitimately change ctime. Its native
  // identity and exact bytes must still agree with the sealed staging file.
  return Boolean(staged && actual && staged.identity === actual.identity && staged.sha256 === actual.sha256)
}

function isSeal(value) {
  return typeof value?.identity === 'string' && typeof value.version === 'string' &&
    Number.isSafeInteger(value.size) && value.size > 0 && /^[a-f0-9]{64}$/.test(value.sha256)
}

async function removeVerifiedBackup(backup) {
  const current = await fileIdentity(backup.path)
  if (!current) return true
  if (current.version !== backup.version) return false
  await fs.unlink(backup.path)
  return true
}

async function replaceJSON(file, value) {
  const temporary = path.join(path.dirname(file), `.${path.basename(file)}-${randomUUID()}.tmp`)
  try {
    await fs.writeFile(temporary, JSON.stringify(value), { mode: 0o600, flag: 'wx', flush: true })
    await fs.rename(temporary, file)
  } finally { await fs.rm(temporary, { force: true }).catch(() => {}) }
}

module.exports = {
  describeFile, fileIdentity, fileVersion, directoryIdentity, sealFile, samePublishedFile, isSeal, removeVerifiedBackup, replaceJSON,
}
