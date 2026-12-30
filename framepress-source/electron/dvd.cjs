const fs = require('node:fs/promises')
const path = require('node:path')

const sectorSize = 2048
const maxIfoSize = 8 * 1024 * 1024
const manager = 'VIDEO_TS.IFO'

function requireDvd(valid) {
  if (!valid) throw new Error('La estructura del DVD está incompleta o no es válida.')
}

function requireSequential(valid) {
  if (!valid) throw new Error('Este título utiliza varios ángulos, navegación o celdas no secuenciales.')
}

function supportedPath(value) {
  return typeof value === 'string' && path.isAbsolute(value) && !/^[\\/]{2}/.test(value) && !/[|\x00-\x1f]/.test(value)
}

async function localFolder(selected) {
  if (!supportedPath(selected)) {
    throw new Error('Selecciona una carpeta local de DVD-Video.')
  }
  const stat = await fs.lstat(selected).catch(() => null)
  if (!stat?.isDirectory() || stat.isSymbolicLink()) throw new Error('Selecciona una carpeta local de DVD-Video.')
  const root = await fs.realpath(selected)
  if (!supportedPath(root)) throw new Error('Selecciona una carpeta local de DVD-Video.')
  const entries = await fs.readdir(root, { withFileTypes: true })
  if (entries.some(item => item.isFile() && item.name.toUpperCase() === manager)) return { folder: root, entries }
  const child = entries.find(item => item.isDirectory() && item.name.toUpperCase() === 'VIDEO_TS')
  if (!child) throw new Error('No se encontró la carpeta VIDEO_TS de un DVD-Video.')
  const expected = path.join(root, child.name)
  const folder = await fs.realpath(expected)
  if (!supportedPath(folder) || path.relative(expected, folder)) throw new Error('Selecciona una carpeta local de DVD-Video.')
  return { folder, entries: await fs.readdir(folder, { withFileTypes: true }) }
}

// Directory discovery only recognizes the structure. Reading titles always
// goes through readDvd and the existing protection and sequence checks.
async function discoverDvdFolder(directory, entries) {
  const markerEntry = entry => entry.isFile() && entry.name.toUpperCase() === manager
  if (entries.some(markerEntry)) return directory
  const child = entries.find(entry => entry.isDirectory() && entry.name.toUpperCase() === 'VIDEO_TS')
  if (!child) return undefined
  const member = path.join(directory, child.name)
  const files = await fs.readdir(member, { withFileTypes: true }).catch(() => [])
  return files.some(markerEntry) ? member : undefined
}

function plainFiles(folder, entries) {
  const files = new Map()
  for (const entry of entries) {
    const name = entry.name.toUpperCase()
    if (!/^(?:VIDEO_TS\.IFO|VTS_\d{2}_(?:0\.IFO|[1-9]\.VOB))$/.test(name)) continue
    requireDvd(entry.isFile() && !files.has(name))
    files.set(name, path.join(folder, entry.name))
  }
  return files
}

async function readIfo(file, magic) {
  requireDvd(file)
  const stat = await fs.lstat(file)
  requireDvd(stat.isFile() && stat.size >= sectorSize && stat.size <= maxIfoSize && stat.size % sectorSize === 0)
  const saved = snapshot(stat)
  const handle = await fs.open(file, 'r')
  try {
    requireDvd(sameSnapshot(saved, snapshot(await handle.stat())))
    const bytes = await handle.readFile()
    requireDvd(bytes.length === stat.size && bytes.subarray(0, 12).toString('ascii') === magic)
    requireDvd(sameSnapshot(saved, snapshot(await handle.stat())))
    return bytes
  } finally {
    await handle.close()
  }
}

function table(bytes, pointer) {
  const start = bytes.readUInt32BE(pointer) * sectorSize
  requireDvd(start >= sectorSize && start + 8 <= bytes.length)
  const end = start + bytes.readUInt32BE(start + 4) + 1
  requireDvd(end > start + 8 && end <= bytes.length)
  return { start, end, count: bytes.readUInt16BE(start) }
}

function titleEntries(bytes) {
  const { start, end, count } = table(bytes, 0xc4)
  requireDvd(count >= 1 && count <= 99 && start + 8 + count * 12 <= end)
  return Array.from({ length: count }, (_, index) => {
    const offset = start + 8 + index * 12
    const set = bytes[offset + 6]
    const entry = bytes[offset + 7]
    requireDvd(set >= 1 && set <= 99 && entry >= 1 && entry <= 99)
    return {
      number: index + 1, set, entry,
      flags: bytes[offset], angles: bytes[offset + 1],
      chapters: bytes.readUInt16BE(offset + 2), parental: bytes.readUInt16BE(offset + 4),
    }
  })
}

function parts(bytes, title) {
  const { start, end, count } = table(bytes, 0xc8)
  requireDvd(count >= title.entry && count <= 99 && start + 8 + count * 4 <= end)
  const offset = start + 8 + (title.entry - 1) * 4
  const first = start + bytes.readUInt32BE(offset)
  const limit = title.entry < count ? start + bytes.readUInt32BE(offset + 4) : end
  requireDvd(title.chapters >= 1 && title.chapters <= 99 && first >= start + 8 + count * 4
    && first + title.chapters * 4 <= limit && limit <= end)
  return Array.from({ length: title.chapters }, (_, index) => ({
    chain: bytes.readUInt16BE(first + index * 4),
    program: bytes.readUInt16BE(first + index * 4 + 2),
  }))
}

function dvdTime(bytes, offset) {
  const decode = (value) => {
    requireDvd((value >> 4) <= 9 && (value & 15) <= 9)
    return (value >> 4) * 10 + (value & 15)
  }
  const hours = decode(bytes[offset])
  const minutes = decode(bytes[offset + 1])
  const seconds = decode(bytes[offset + 2])
  const frames = decode(bytes[offset + 3] & 0x3f)
  const rate = bytes[offset + 3] >> 6
  const fps = rate === 1 ? 25 : rate === 3 ? 30000 / 1001 : 0
  requireDvd(minutes < 60 && seconds < 60 && (frames === 0 || frames < fps))
  return hours * 3600 + minutes * 60 + seconds + (fps ? frames / fps : 0)
}

function streamLanguages(bytes, chain) {
  const audio = new Map()
  const subtitles = new Map()
  const audioIds = new Map([[0, 0x80], [2, 0x1c0], [3, 0x1c0], [4, 0xa0], [6, 0x88], [7, 0x90]])
  const codeAt = (offset) => {
    const code = bytes.subarray(offset, offset + 2).toString('ascii')
    return /^[a-z]{2}$/.test(code) ? code : undefined
  }
  const audioCount = bytes.readUInt16BE(0x202)
  const subtitleCount = bytes.readUInt16BE(0x254)
  requireDvd(audioCount <= 8 && subtitleCount <= 32)
  for (let index = 0; index < audioCount; index++) {
    const control = bytes[chain + 0x0c + index * 2]
    const attributes = 0x204 + index * 8
    const baseId = audioIds.get(bytes[attributes] >> 5)
    if (control & 0x80 && baseId !== undefined) {
      audio.set(baseId + (control & 7), { language: codeAt(attributes + 2), default: audio.size === 0 })
    }
  }
  const wide = (bytes[0x200] >> 2 & 3) === 3
  for (let index = 0; index < subtitleCount; index++) {
    const control = chain + 0x1c + index * 4
    if (!(bytes[control] & 0x80)) continue
    const attributes = 0x256 + index * 6
    const streamId = 0x20 + (bytes[control + Number(wide)] & 0x1f)
    subtitles.set(streamId, { language: codeAt(attributes + 2), forced: bytes[attributes + 5] === 9 })
  }
  return { audio, subtitles }
}

function titleLayout(bytes, title) {
  requireSequential(!(title.flags & 0x40) && title.angles === 1)
  if (title.parental) throw new Error('El título tiene una restricción de reproducción.')
  const chapters = parts(bytes, title)
  const { chain } = chapters[0]
  requireSequential(chapters.every(part => part.chain === chain))
  const index = table(bytes, 0xcc)
  requireDvd(chain >= 1 && chain <= index.count && index.start + 8 + index.count * 8 <= index.end)
  const pointer = index.start + 8 + (chain - 1) * 8
  const pgc = index.start + bytes.readUInt32BE(pointer + 4)
  requireDvd(pgc >= index.start + 8 + index.count * 8 && pgc + 0xec <= index.end)
  if (bytes.readUInt16BE(pointer + 2)) throw new Error('El título tiene una restricción de reproducción.')
  requireSequential(bytes[pgc + 0xa2] === 0 && bytes[pgc + 0xa3] === 0)
  const programs = bytes[pgc + 2]
  const cells = bytes[pgc + 3]
  const programMap = pgc + bytes.readUInt16BE(pgc + 0xe6)
  const playback = pgc + bytes.readUInt16BE(pgc + 0xe8)
  requireDvd(programs > 0 && cells > 0 && programMap >= pgc + 0xec && programMap + programs <= index.end
    && playback >= pgc + 0xec && playback + cells * 24 <= index.end)
  const chapterCells = chapters.map(({ program }) => {
    requireDvd(program >= 1 && program <= programs)
    const cell = bytes[programMap + program - 1]
    requireDvd(cell >= 1 && cell <= cells)
    return cell
  })
  requireSequential(chapterCells.every((cell, chapter) => chapter === 0 || cell > chapterCells[chapter - 1]))

  const starts = new Map()
  let first = null
  let seconds = 0
  let nextSector = null
  for (let cell = chapterCells[0]; cell <= cells; cell++) {
    const offset = playback + (cell - 1) * 24
    const flags = bytes[offset]
    requireSequential(!(flags & 0xf5) && (first === null || !(flags & 2)) && bytes[offset + 2] === 0 && bytes[offset + 3] === 0)
    const start = bytes.readUInt32BE(offset + 8)
    const end = bytes.readUInt32BE(offset + 20)
    requireDvd(end >= start)
    requireSequential(nextSector === null || nextSector === start)
    first ??= start
    nextSector = end + 1
    starts.set(cell, seconds)
    seconds += dvdTime(bytes, offset + 4)
  }
  requireDvd(seconds > 0 && nextSector > first)
  const chaptersInfo = chapterCells.map((cell, number) => ({
    number: number + 1, start: starts.get(cell),
    end: number + 1 < chapterCells.length ? starts.get(chapterCells[number + 1]) : seconds,
    title: '',
  })).filter(chapter => chapter.end > chapter.start)
  return { first, end: nextSector, duration: seconds, chapters: chaptersInfo, ...streamLanguages(bytes, pgc) }
}

function verifyPack(buffer, start) {
  const end = start + sectorSize
  requireDvd(buffer.readUInt32BE(start) === 0x000001ba && (buffer[start + 4] & 0xc0) === 0x40)
  let cursor = start + 14 + (buffer[start + 13] & 7)
  while (cursor < end) {
    requireDvd(cursor + 4 <= end && buffer.readUIntBE(cursor, 3) === 1)
    const stream = buffer[cursor + 3]
    if (stream === 0xb9) {
      requireDvd(buffer.subarray(cursor + 4, end).every(byte => byte === 0 || byte === 0xff))
      return
    }
    requireDvd(cursor + 6 <= end)
    const length = buffer.readUInt16BE(cursor + 4)
    const next = cursor + 6 + length
    requireDvd(length > 0 && next <= end)
    if (stream === 0xbd || stream >= 0xc0 && stream <= 0xef) {
      requireDvd(length >= 3 && (buffer[cursor + 6] & 0xc0) === 0x80)
      if (buffer[cursor + 6] & 0x30) throw new Error('El DVD contiene sectores cifrados o protegidos.')
    } else {
      requireDvd([0xbb, 0xbc, 0xbe, 0xbf].includes(stream))
    }
    cursor = next
  }
}

function snapshot(stat) {
  return { size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, ino: stat.ino, dev: stat.dev }
}

function sameSnapshot(a, b) {
  return Object.keys(a).every(key => a[key] === b[key])
}

async function readTitleVob(file, signal) {
  signal?.throwIfAborted()
  const before = await fs.lstat(file)
  const saved = snapshot(before)
  requireDvd(before.isFile() && before.size >= sectorSize && before.size % sectorSize === 0)
  const handle = await fs.open(file, 'r')
  const buffer = Buffer.allocUnsafe(sectorSize * 512)
  try {
    requireDvd(sameSnapshot(saved, snapshot(await handle.stat())))
    for (let offset = 0; offset < before.size;) {
      signal?.throwIfAborted()
      const length = Math.min(buffer.length, before.size - offset)
      const { bytesRead } = await handle.read(buffer, 0, length, offset)
      requireDvd(bytesRead === length)
      for (let sector = 0; sector < length; sector += sectorSize) verifyPack(buffer, sector)
      offset += length
    }
    requireDvd(sameSnapshot(saved, snapshot(await handle.stat())))
  } finally {
    await handle.close()
  }
  return { file, saved }
}

function vobList(files, prefix) {
  const result = []
  for (let index = 1; index <= 9; index++) {
    const file = files.get(`${prefix}_${index}.VOB`)
    if (file) {
      requireDvd(result.length === index - 1)
      result.push(file)
    }
  }
  requireDvd(result.length > 0)
  return result
}

function titleVobRanges(files, layout) {
  let next = 0
  const ranges = []
  const first = layout.first * sectorSize
  const end = layout.end * sectorSize
  for (const entry of files) {
    const base = next
    next += entry.saved.size
    const start = Math.max(first, base)
    const limit = Math.min(end, next)
    if (limit > start) ranges.push({ ...entry, start: start - base, end: limit - base })
  }
  requireDvd(end <= next && ranges.length > 0)
  return ranges
}

async function readDvd(selected, { signal } = {}) {
  signal?.throwIfAborted()
  const { folder, entries } = await localFolder(selected)
  const files = plainFiles(folder, entries)
  const marker = files.get(manager)
  const metadata = await readIfo(marker, 'DVDVIDEO-VMG')
  if (metadata[0x23]) throw new Error('El DVD tiene una restricción de región.')
  const name = path.basename(path.basename(folder).toUpperCase() === 'VIDEO_TS' ? path.dirname(folder) : folder)
    || 'DVD'
  const sets = new Map()
  const titles = []
  const errors = []
  for (const title of titleEntries(metadata)) {
    signal?.throwIfAborted()
    try {
      const prefix = `VTS_${String(title.set).padStart(2, '0')}`
      if (!sets.has(prefix)) {
        const ifo = readIfo(files.get(`${prefix}_0.IFO`), 'DVDVIDEO-VTS')
        sets.set(prefix, { ifo: await ifo.catch(error => error), files: null })
      }
      const set = sets.get(prefix)
      if (set.ifo instanceof Error) throw set.ifo
      const layout = titleLayout(set.ifo, title)
      if (!set.files) {
        try {
          set.files = []
          for (const file of vobList(files, prefix)) set.files.push(await readTitleVob(file, signal))
        } catch (error) {
          set.files = error
        }
      }
      if (set.files instanceof Error) throw set.files
      const ranges = titleVobRanges(set.files, layout)
      const size = ranges.reduce((sum, range) => sum + range.end - range.start, 0)
      titles.push({
        ...layout, number: title.number, name, marker, ranges, size,
        protectedPaths: [...files.values()],
      })
    } catch (error) {
      signal?.throwIfAborted()
      errors.push({ title: title.number, message: error.message })
    }
  }
  return { titles, errors, marker }
}

async function verifyDvdTitle(title, { signal } = {}) {
  for (const entry of title.ranges) {
    signal?.throwIfAborted()
    const stat = await fs.lstat(entry.file).catch(() => null)
    if (!stat?.isFile() || !sameSnapshot(entry.saved, snapshot(stat))) {
      throw new Error('Los archivos del DVD cambiaron. Vuelve a abrir la carpeta.')
    }
  }
}

function dvdInputArgs(title, extra = []) {
  const protocol = title.ranges.length > 1 ? 'file,subfile,concat' : 'file,subfile'
  const ranges = title.ranges.map(({ file, start, end }) => `subfile,,start,${start},end,${end},,:${file}`)
  const input = ranges.length > 1 ? `concat:${ranges.join('|')}` : ranges[0]
  return ['-protocol_whitelist', protocol, ...extra, '-f', 'mpeg', '-i', input]
}

function mediaInputArgs(video, extra = []) {
  if (video.dvd) return dvdInputArgs(video.dvd, extra)
  return ['-protocol_whitelist', 'file', ...extra, '-i', video.path]
}

function isDvdDestination(title, destination) {
  const folder = path.dirname(title.marker)
  const root = path.basename(folder).toUpperCase() === 'VIDEO_TS' ? path.dirname(folder) : folder
  const contains = (parent, entry) => {
    const relative = path.relative(parent, entry)
    return !relative || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  }
  return contains(folder, destination) || (root !== path.parse(root).root ? contains(root, destination)
    : path.relative(root, destination) === '')
}

module.exports = { readDvd, discoverDvdFolder, dvdInputArgs, mediaInputArgs, verifyDvdTitle, isDvdDestination }
