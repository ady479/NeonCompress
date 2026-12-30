const fs = require('node:fs/promises')
const path = require('node:path')

const encodings = new Set(['auto', 'utf-8', 'windows-1252', 'iso-8859-1', 'utf-16le', 'utf-16be'])
const western = new Set('afr cat cym dan deu eng eus fin fra gle glg isl ita nld nor nob nno por spa swe'.split(' '))
const maximumBytes = 8 * 1024 * 1024
const fmtSrt = /^(\d{2,}:\d{2}:\d{2}[,.]\d{3})(\s+-->\s+)(\d{2,}:\d{2}:\d{2}[,.]\d{3})(.*)$/
const fmtAss = /^(\d+:\d{2}:\d{2}[.]\d{2})$/

function subtitleOptions(preferences = {}) {
  const encoding = preferences.encoding ?? 'auto'
  const offsetMs = preferences.offsetMs ?? 0
  if (!encodings.has(encoding)) throw new Error('Selecciona una codificación de subtítulos válida.')
  if (!Number.isSafeInteger(offsetMs) || Math.abs(offsetMs) > 600000) {
    throw new Error('El desfase de subtítulos debe estar entre −600000 y 600000 ms.')
  }
  return { encoding, offsetMs }
}

function decodeSubtitle(data, requested, language) {
  const decode = encoding => new TextDecoder(encoding, { fatal: true }).decode(data)
  let encoding = requested
  if (requested === 'auto') {
    if (data[0] === 255 && data[1] === 254) encoding = 'utf-16le'
    else if (data[0] === 254 && data[1] === 255) encoding = 'utf-16be'
    else {
      try { return { text: decode('utf-8'), encoding: 'utf-8' } }
      catch {
        // Without a BOM there is no general way to distinguish every legacy
        // encoding. Restrict the automatic fallback to tagged Western text.
        if (!western.has(language) || data.some(byte => [0x81, 0x8d, 0x8f, 0x90, 0x9d].includes(byte))) throw new Error()
        encoding = 'windows-1252'
      }
    }
  }
  const text = encoding === 'iso-8859-1' ? data.toString('latin1') : decode(encoding)
  return { text, encoding }
}

function milliseconds(value) {
  const parts = value.trim().replace(',', '.').split(':').map(Number)
  return Math.round((parts[0] * 3600 + parts[1] * 60 + parts[2]) * 1000)
}

function timecode(value, ass) {
  const second = Math.floor(value / 1000)
  const pad = (part, size = 2) => String(part).padStart(size, '0')
  const hour = ass ? Math.floor(second / 3600) : pad(Math.floor(second / 3600))
  const fraction = ass ? `.${pad(Math.floor(value % 1000 / 10))}` : `,${pad(value % 1000, 3)}`
  return `${hour}:${pad(Math.floor(second / 60) % 60)}:${pad(second % 60)}${fraction}`
}

function subtitleTimeline(text, codec, offset = 0, segment) {
  const ass = codec === 'ass' || codec === 'ssa'
  const cues = []
  const cut = (segment?.start ?? 0) * 1000
  const stop = segment?.end === undefined ? Infinity : segment.end * 1000
  function interval(start, end) {
    const first = milliseconds(start) + offset
    const rawEnd = Math.min(stop, milliseconds(end) + offset)
    if (!(rawEnd > Math.max(cut, first))) return undefined
    // At output-side -ss an earlier packet is discarded. Round the cut
    // forward to a representable tick, keeping short cues at least one tick.
    const tick = ass ? 10 : 1
    const begin = Math.max(Math.ceil(cut / tick - 1e-8), Math.round(first / tick)) * tick
    const last = Math.max(begin + tick, Math.round(rawEnd / tick) * tick)
    cues.push({ start: begin, end: last })
    return [timecode(begin, ass), timecode(last, ass)]
  }

  if (!ass) {
    const result = text.split(/\r?\n\s*\r?\n/).flatMap(block => {
      const lines = block.split(/\r?\n/)
      const index = lines.findIndex(line => fmtSrt.test(line.trim()))
      if (index < 0) return [block]
      const [, start, arrow, end, extra] = fmtSrt.exec(lines[index].trim())
      const moved = interval(start, end)
      if (!moved) return []
      if (offset || segment) lines[index] = `${moved[0]}${arrow}${moved[1]}${extra}`
      return [lines.join('\n')]
    })
    return { text: offset || segment ? result.join('\n\n') : text, cues }
  }

  let events = false
  let startColumn = 1
  let endColumn = 2
  const result = text.split(/\r?\n/).flatMap(line => {
    if (/^\s*\[/.test(line)) events = /^\s*\[Events\]\s*$/i.test(line)
    if (events && /^\s*Format:/i.test(line)) {
      const fields = line.slice(line.indexOf(':') + 1).split(',').map(field => field.trim().toLowerCase())
      startColumn = fields.indexOf('start')
      endColumn = fields.indexOf('end')
    }
    if (!events || !/^\s*Dialogue:/i.test(line) || startColumn < 0 || endColumn < 0) return [line]
    const fields = line.split(',')
    if (!fmtAss.test(fields[startColumn]?.trim() || '') || !fmtAss.test(fields[endColumn]?.trim() || '')) return [line]
    const moved = interval(fields[startColumn], fields[endColumn])
    if (!moved) return []
    if (!offset && !segment) return [line]
    fields[startColumn] = moved[0]
    fields[endColumn] = moved[1]
    return [fields.join(',')]
  })
  return { text: offset || segment ? result.join('\n') : text, cues }
}

function overlapsSegment(cues, segment) {
  const start = (segment.start ?? 0) * 1000
  const end = segment.end === undefined ? Infinity : segment.end * 1000
  const within = cues
    .map(cue => ({ start: Math.max(cue.start, start), end: Math.min(cue.end, end) }))
    .filter(cue => cue.end > cue.start)
    .sort((left, right) => left.start - right.start)
  let last = 0
  for (const cue of within) {
    if (cue.start < last) return true
    last = cue.end
  }
  return false
}

async function inspectSidecar(track, options) {
  const source = await fs.lstat(track.file)
  if (!source.isFile() || source.isSymbolicLink()) throw new Error('El archivo de subtítulos cambió durante la revisión.')
  const file = await fs.open(track.file, 'r')
  let data
  try {
    const info = await file.stat()
    if (!info.isFile() || info.dev !== source.dev || info.ino !== source.ino || info.mtimeMs !== source.mtimeMs) {
      throw new Error('El archivo de subtítulos cambió durante la revisión.')
    }
    if (info.size > maximumBytes) {
      throw new Error('El archivo de subtítulos supera el tamaño admitido para la revisión.')
    }
    data = Buffer.alloc(info.size + 1)
    let read = 0
    while (read <= info.size) {
      const { bytesRead } = await file.read(data, read, data.length - read, read)
      if (!bytesRead) break
      read += bytesRead
    }
    const updated = await file.stat()
    if (read !== info.size || info.mtimeMs !== updated.mtimeMs || info.size !== updated.size) {
      throw new Error('El archivo de subtítulos cambió durante la revisión.')
    }
    data = data.subarray(0, read)
  } finally { await file.close() }

  let decoded
  try {
    decoded = decodeSubtitle(data, options.encoding, track.language)
    if (decoded.text.includes('\0')) throw new Error()
  } catch {
    throw new Error(`Selecciona la codificación de este subtítulo: ${path.basename(track.file)}.`)
  }
  const timeline = subtitleTimeline(decoded.text, track.codec, options.offsetMs)
  return {
    ...track, external: true, sourceCodec: track.codec, sidecarText: timeline.text, cues: timeline.cues,
    normalized: decoded.encoding !== 'utf-8' || options.offsetMs !== 0,
  }
}

async function materializeSidecars(tracks, workingFolder) {
  const prepared = []
  for (const [index, track] of tracks.entries()) {
    if (track.sidecarText === undefined) {
      prepared.push(track)
      continue
    }
    const file = path.join(workingFolder, `sidecar-${index}${path.extname(track.file).toLowerCase()}`)
    await fs.writeFile(file, track.sidecarText, 'utf8')
    prepared.push({ ...track, file })
  }
  return prepared
}

module.exports = { subtitleOptions, inspectSidecar, subtitleTimeline, overlapsSegment, materializeSidecars }
