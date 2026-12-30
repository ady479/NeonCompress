const fs = require('node:fs/promises')
const path = require('node:path')
const { replaceJSON } = require('./file-identity.cjs')

const maxEntries = 160
const validId = id => typeof id === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)

function createPreviewReceipts(profile) {
  const file = path.join(profile, 'preview-receipts-v1.json')
  const transient = new Map()
  let reading
  let writing = Promise.resolve()

  function read() {
    reading ??= fs.readFile(file, 'utf8').then(json => {
      const entries = JSON.parse(json)
      return new Map(Array.isArray(entries)
        ? entries.slice(-maxEntries).filter(entry => Array.isArray(entry) && validId(entry[0]) && entry[1] && typeof entry[1] === 'object')
        : [])
    }).catch(() => new Map())
    return reading
  }

  function trim(map) {
    if (map.size > maxEntries) map.delete(map.keys().next().value)
  }
  function update(mutate) {
    writing = writing.catch(() => undefined).then(async () => {
      const stored = new Map(await read())
      if (mutate(stored)) {
        await replaceJSON(file, [...stored])
        reading = Promise.resolve(stored)
      }
    })
    return writing
  }

  async function save(id, receipt, persistSource) {
    if (!validId(id)) return
    transient.delete(id)
    transient.set(id, receipt)
    trim(transient)
    return update(stored => {
      stored.delete(id)
      stored.set(id, persistSource ? receipt : { ...receipt, source: undefined })
      trim(stored)
      return true
    })
  }

  function forgetSources() {
    return update(stored => {
      let changed = false
      for (const [id, receipt] of stored) {
        if (!receipt.source) continue
        stored.set(id, { ...receipt, source: undefined })
        changed = true
      }
      return changed
    })
  }

  async function get(id) {
    if (!validId(id)) return undefined
    return transient.get(id) ?? (await read()).get(id)
  }

  return { save, get, forgetSources }
}

function dvdIdentity(video) {
  return video.dvd ? JSON.stringify(video.dvd.ranges.map(({ file, start, end, saved }) => [file, start, end, saved])) : undefined
}

module.exports = { createPreviewReceipts, dvdIdentity }
