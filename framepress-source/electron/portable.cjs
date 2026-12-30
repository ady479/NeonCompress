const path = require('node:path')
const fs = require('node:fs/promises')
const crypto = require('node:crypto')
const { createReadStream } = require('node:fs')

async function boundedJSON(file) {
  const sizeLimit = 8 * 1024 * 1024
  const handle = await fs.open(file, 'r')
  try {
    const stat = await handle.stat()
    if (stat.size > sizeLimit || !stat.isFile()) throw new Error('El archivo supera el límite de 8 MB.')
    return JSON.parse((await handle.readFile('utf8')).replace(/^\uFEFF/, ''))
  } finally { await handle.close() }
}
function queueItems(data) {
  const invalid = 'La cola no es válida o se guardó con una versión incompatible.'
  if (data?.kind !== 'NeonCompress.Queue' || data.version !== 1 || !Array.isArray(data.items) ||
      !data.items.length || data.items.length > 1000) throw new Error(invalid)
  const seen = new Set()
  return data.items.map(item => {
    const { path: file, dvdTitle, jobEdit } = item || {}
    if (typeof file !== 'string' || !path.isAbsolute(file) || path.normalize(file) !== file ||
        file.length > 32000 || /[\u0000-\u001f]/.test(file) || /^\\\\[.?]\\/.test(file) ||
        (process.platform === 'win32' && (!/^[a-z]:\\/i.test(file) || file.slice(2).includes(':'))) ||
        (dvdTitle !== undefined && (!Number.isInteger(dvdTitle) || dvdTitle < 1 || dvdTitle > 99 ||
          path.basename(file).toUpperCase() !== 'VIDEO_TS.IFO')) ||
        !jobEdit?.settings?.video || !jobEdit?.video || !jobEdit?.audio || !jobEdit?.subtitles) throw new Error(invalid)
    const key = file.toLowerCase() + '\0' + (dvdTitle || 0)
    if (seen.has(key)) throw new Error(invalid)
    seen.add(key)
    return { path: file, dvdTitle, queued: item.queued !== false, manual: true, jobEdit }
  })
}
async function inspectInstaller(file) {
  const name = path.basename(file)
  const version = /^NeonCompress-(\d+\.\d+\.\d+)-Instalador-x64\.exe$/i.exec(name)?.[1]
  if (!version) throw new Error('Selecciona un instalador de NeonCompress para Windows x64.')
  const sha = crypto.createHash('sha256')
  for await (const chunk of createReadStream(file)) sha.update(chunk)
  const hash = sha.digest('hex')
  const files = [file + '.sha256', file + '.sha256.txt', file.replace(/\.exe$/i, '.sha256.txt'), file.replace(/\.exe$/i, '-SHA256.txt')]
  for (const candidate of files) {
    const info = await fs.stat(candidate).catch(() => undefined)
    if (!info?.isFile() || info.size > 4096) continue
    const expected = /\b[a-f0-9]{64}\b/i.exec(await fs.readFile(candidate, 'utf8'))?.[0]
    if (expected) return { version, hash, matches: hash === expected.toLowerCase() }
  }
  return { version, hash, matches: null }
}
module.exports = { queueItems, boundedJSON, inspectInstaller }
