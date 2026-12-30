const { randomUUID } = require('node:crypto')
const fs = require('node:fs/promises')
const path = require('node:path')
const { discoverDvdFolder, isDvdDestination } = require('./dvd.cjs')
const { abortable } = require('./abort.cjs')
const { isStagingMedia, watchedMedia } = require('./runtime.cjs')
const { fileIdentity, sealFile, samePublishedFile, removeVerifiedBackup } = require('./file-identity.cjs')

const videoExtensions = require('../shared/video-extensions.json')
const textSubtitles = new Set(['subrip', 'ass', 'ssa', 'mov_text', 'webvtt', 'text', 'srt', 'sami', 'microdvd', 'mpl2', 'subviewer', 'subviewer1', 'ttml'])
const mkvSubtitles = new Set(['subrip', 'ass', 'ssa', 'webvtt', 'hdmv_pgs_subtitle', 'dvd_subtitle', 'dvb_subtitle'])
const preservedTrackFlags = [
  'dub', 'original', 'comment', 'lyrics', 'karaoke', 'hearing_impaired', 'visual_impaired',
  'clean_effects', 'non_diegetic', 'dependent',
]
const languageAliases = new Map(Object.entries({
  aa: 'aar', ab: 'abk', ae: 'ave', af: 'afr', ak: 'aka', am: 'amh', an: 'arg', ar: 'ara',
  as: 'asm', av: 'ava', ay: 'aym', az: 'aze', ba: 'bak', be: 'bel', bg: 'bul', bh: 'bih',
  bi: 'bis', bm: 'bam', bn: 'ben', bo: 'bod', br: 'bre', bs: 'bos', ca: 'cat', ce: 'che',
  ch: 'cha', co: 'cos', cr: 'cre', cs: 'ces', cu: 'chu', cv: 'chv', cy: 'cym', da: 'dan',
  de: 'deu', dv: 'div', dz: 'dzo', ee: 'ewe', el: 'ell', en: 'eng', eo: 'epo', es: 'spa',
  et: 'est', eu: 'eus', fa: 'fas', ff: 'ful', fi: 'fin', fj: 'fij', fo: 'fao', fr: 'fra',
  fy: 'fry', ga: 'gle', gd: 'gla', gl: 'glg', gn: 'grn', gu: 'guj', gv: 'glv', ha: 'hau',
  he: 'heb', hi: 'hin', ho: 'hmo', hr: 'hrv', ht: 'hat', hu: 'hun', hy: 'hye', hz: 'her',
  ia: 'ina', id: 'ind', ie: 'ile', ig: 'ibo', ii: 'iii', ik: 'ipk', io: 'ido', is: 'isl',
  it: 'ita', iu: 'iku', ja: 'jpn', jv: 'jav', ka: 'kat', kg: 'kon', ki: 'kik', kj: 'kua',
  kk: 'kaz', kl: 'kal', km: 'khm', kn: 'kan', ko: 'kor', kr: 'kau', ks: 'kas', ku: 'kur',
  kv: 'kom', kw: 'cor', ky: 'kir', la: 'lat', lb: 'ltz', lg: 'lug', li: 'lim', ln: 'lin',
  lo: 'lao', lt: 'lit', lu: 'lub', lv: 'lav', mg: 'mlg', mh: 'mah', mi: 'mri', mk: 'mkd',
  ml: 'mal', mn: 'mon', mr: 'mar', ms: 'msa', mt: 'mlt', my: 'mya', na: 'nau', nb: 'nob',
  nd: 'nde', ne: 'nep', ng: 'ndo', nl: 'nld', nn: 'nno', no: 'nor', nr: 'nbl', nv: 'nav',
  ny: 'nya', oc: 'oci', oj: 'oji', om: 'orm', or: 'ori', os: 'oss', pa: 'pan', pi: 'pli',
  pl: 'pol', ps: 'pus', pt: 'por', qu: 'que', rm: 'roh', rn: 'run', ro: 'ron', ru: 'rus',
  rw: 'kin', sa: 'san', sc: 'srd', sd: 'snd', se: 'sme', sg: 'sag', si: 'sin', sk: 'slk',
  sl: 'slv', sm: 'smo', sn: 'sna', so: 'som', sq: 'sqi', sr: 'srp', ss: 'ssw', st: 'sot',
  su: 'sun', sv: 'swe', sw: 'swa', ta: 'tam', te: 'tel', tg: 'tgk', th: 'tha', ti: 'tir',
  tk: 'tuk', tl: 'tgl', tn: 'tsn', to: 'ton', tr: 'tur', ts: 'tso', tt: 'tat', tw: 'twi',
  ty: 'tah', ug: 'uig', uk: 'ukr', ur: 'urd', uz: 'uzb', ve: 'ven', vi: 'vie', vo: 'vol',
  wa: 'wln', wo: 'wol', xh: 'xho', yi: 'yid', yo: 'yor', za: 'zha', zh: 'zho', zu: 'zul',
  alb: 'sqi', arm: 'hye', baq: 'eus', bur: 'mya', chi: 'zho', cze: 'ces', dut: 'nld',
  fre: 'fra', geo: 'kat', ger: 'deu', gre: 'ell', ice: 'isl', mac: 'mkd', mao: 'mri',
  may: 'msa', per: 'fas', rum: 'ron', slo: 'slk', tib: 'bod', wel: 'cym',
  in: 'ind', iw: 'heb', ji: 'yid', jw: 'jav', mo: 'ron',
}))

function mediaRules(ingest) {
  return ingest?.selection?.video ?? ingest?.selection ?? ingest?.video ?? ingest ?? {}
}

function extensionRules(list) {
  if (typeof list !== 'string' || !list.trim()) return new Set(videoExtensions)
  const parsed = list.toLowerCase().split(/[\s,;|]+/).filter(Boolean).map(value => value.replace(/^\*?\./, ''))
  if (parsed.includes('*')) return new Set(videoExtensions)
  const allowed = parsed.filter(value => /^[a-z0-9]{1,12}$/.test(value))
  if (!allowed.length) throw new Error('Introduce al menos una extensión de video válida.')
  return new Set(allowed)
}

function threshold(value) {
  return Number.isFinite(value) && value > 0 ? value : 0
}

async function discoverVideos(paths, ingest, { signal, discard } = {}) {
  signal?.throwIfAborted()
  const rules = mediaRules(ingest)
  const extensions = extensionRules(rules.extensions)
  const minimumSize = threshold(rules.minimumMB) * 1_000_000
  const discovered = new Map()
  const visited = new Set()
  const queue = [...new Set(paths)].map(entry => ({ entry, importRoot: null }))

  for (let cursor = 0; cursor < queue.length; cursor++) {
    signal?.throwIfAborted()
    const { entry, importRoot } = queue[cursor]
    if (typeof entry !== 'string' || !path.isAbsolute(entry)) continue
    if (isStagingMedia(entry) || (importRoot && !watchedMedia(entry))) continue
    const stat = await abortable(signal, () => fs.lstat(entry).catch(() => null))
    if (!stat || stat.isSymbolicLink()) { discard?.('unavailable'); continue }
    if (stat.isDirectory()) {
      const directory = await abortable(signal, () => fs.realpath(entry).catch(() => null))
      if (!directory || visited.has(directory)) continue
      visited.add(directory)
      const items = await abortable(signal, () => fs.readdir(directory, { withFileTypes: true }).catch(() => []))
      signal?.throwIfAborted()
      const dvd = await abortable(signal, () => discoverDvdFolder(directory, items))
      if (dvd) {
        discovered.set(dvd, { path: dvd, dvd, importRoot: importRoot || undefined })
        continue
      }
      items.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))
      for (const item of items) {
        if (item.isDirectory() || item.isFile() && extensions.has(path.extname(item.name).slice(1).toLowerCase())) {
          queue.push({ entry: path.join(directory, item.name), importRoot: importRoot || directory })
        }
      }
      continue
    }

    if (!stat.isFile()) continue
    const nominalExtension = path.extname(entry).slice(1).toLowerCase()
    const afterExtension = !importRoot && /\.([a-z0-9]{1,12})(?:_\d+)?\.part$/i.exec(path.basename(entry))
    const extension = afterExtension ? afterExtension[1].toLowerCase() : nominalExtension
    if (extension === 'vob' || /^video_ts\.ifo$/i.test(path.basename(entry))) {
      const directory = await abortable(signal, () => fs.realpath(path.dirname(entry)).catch(() => null))
      const items = directory ? await abortable(signal, () => fs.readdir(directory, { withFileTypes: true }).catch(() => [])) : []
      const dvd = directory && await abortable(signal, () => discoverDvdFolder(directory, items))
      if (dvd) {
        discovered.set(dvd, { path: dvd, dvd, importRoot: importRoot || undefined })
        continue
      }
    }
    if (!extensions.has(extension)) { discard?.('format'); continue }
    if (stat.size < minimumSize) { discard?.('size'); continue }
    const file = await abortable(signal, () => fs.realpath(entry).catch(() => null))
    if (!file) continue
    if (!discovered.has(file) || (!discovered.get(file).importRoot && importRoot)) {
      discovered.set(file, { path: file, importRoot: importRoot || undefined, ...(!watchedMedia(file) && { partialSource: true }) })
    }
  }
  return [...discovered.values()]
}

function matchesVideo(video, ingest) {
  const rules = mediaRules(ingest)
  const minimumSize = threshold(rules.minimumMB) * 1_000_000
  if (minimumSize && !(video.size >= minimumSize)) return false
  const minimumSeconds = threshold(ingest?.minDuration)
  if (minimumSeconds && !(video.duration >= minimumSeconds)) return false
  const minimum = threshold(rules.minimumMinutes) * 60
  const maximum = threshold(rules.maximumMinutes) * 60
  if (minimum && (!video.duration || video.duration < minimum)) return false
  if (maximum && (!video.duration || video.duration > maximum)) return false
  const dimension = (value, limit, operator) => !threshold(limit) || (operator === 'lte' ? value <= limit : value >= limit)
  return dimension(video.width, rules.width, rules.widthOp) && dimension(video.height, rules.height, rules.heightOp)
}

const { videoSegment } = require('../shared/video-segment.cjs')

function language(code) {
  const first = String(code || '').trim().toLowerCase().split(/[-_]/)[0]
  return /^[a-z]{2,3}$/.test(first) && first !== 'und' ? languageAliases.get(first) ?? first : ''
}

const { indexList } = require('../shared/track-indices.cjs')
const { planFlags } = require('./track-policy.cjs')

function languageList(value, required = false) {
  if (!required && (value == null || typeof value === 'string' && !value.trim())) return []
  const tokens = typeof value === 'string' ? value.trim().split(/[\s,;]+/).filter(Boolean) : []
  if (!tokens.length || tokens.some(token => !/^[a-z]{2,3}(?:[-_][a-z0-9]{1,8})*$/i.test(token))) {
    throw new Error('Introduce códigos de idioma válidos como spa, eng o jpn.')
  }
  return [...new Set(tokens.map(token => language(token) || 'und'))]
}

function preferredOrder(tracks, preferences) {
  if (!preferences.length) return tracks
  const rank = track => {
    const index = preferences.indexOf(language(track.language) || 'und')
    return index >= 0 ? index : preferences.length
  }
  return tracks.toSorted((a, b) => rank(a) - rank(b))
}

function trackSelection(tracks, preferences, lastIndices) {
  const { mode, indices, languages, prioritize } = preferences
  let selected
  let unavailableIndices = []
  let unavailableLanguages = []
  if (mode === 'none') return { selected: [], unavailableIndices, unavailableLanguages }
  else if (mode === 'first') selected = tracks.slice(0, 1)
  else if (mode === 'all') selected = tracks
  else if (mode === 'language') {
    const wanted = languageList(languages, true)
    const first = preferences.languageMatches === 'first'
    const found = new Set()
    selected = tracks.filter(track => {
      const code = language(track.language) || 'und'
      if (!wanted.includes(code) || (first && found.has(code))) return false
      found.add(code)
      return true
    })
    unavailableLanguages = wanted.filter(code => !found.has(code))
  } else if (mode === 'last' || mode === 'index') {
    const requested = mode === 'last' ? indexList(lastIndices) : indexList(indices)
    if (mode === 'index' && !requested.length) throw new Error('Introduce índices de pista como 1, 3 o 4-6.')
    selected = requested.map(index => tracks.find(track => track.ordinal === index)).filter(Boolean)
    unavailableIndices = requested.filter(index => !tracks.some(track => track.ordinal === index))
  } else {
    throw new Error('El modo de selección de pistas no es válido.')
  }
  return { selected: preferredOrder(selected, languageList(prioritize)), unavailableIndices, unavailableLanguages }
}

function trackNames(value) {
  if (typeof value !== 'string') return []
  return value.slice(0, 10_400).split(/[,;]|\r\n?|\n/).slice(0, 64).map(safeTrackName)
}

function safeTrackName(value) {
  return typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 160) : ''
}

// Return the exact name that verification should find. Copy native titles
// through map_metadata, but explicitly translate named handlers across muxers.
function writeTrackTitle(args, specifier, format, source, override, keepMetadata) {
  const custom = safeTrackName(override)
  const inherited = keepMetadata && source.title
  const write = custom || ((format === 'mp4' || source.titleFromHandler) && safeTrackName(inherited))
  if (write) {
    args.push(`-metadata:s:${specifier}`, `title=${write}`)
    if (format === 'mp4') args.push(`-metadata:s:${specifier}`, `handler_name=${write}`)
  }
  return write || inherited || undefined
}

function trackDispositions(track, isDefault = track.default) {
  const marks = [
    isDefault && 'default', (track.forced || track.disposition?.forced) && 'forced',
    ...preservedTrackFlags.filter(flag => track.disposition?.[flag]),
  ].filter(Boolean)
  return marks.join('+') || '0'
}

function selectAudio(video, preferences, lastIndices) {
  const names = trackNames(preferences?.names)
  if (!preferences?.mode || preferences.mode === 'rules') return { names }
  const tracks = (video.audioTracks || []).map((track, ordinal) => ({ ...track, ordinal: ordinal + 1 }))
  const previous = preferences.mode === 'last' && !indexList(lastIndices).length && tracks.length ? [1] : lastIndices
  const result = trackSelection(tracks, preferences, previous)
  return {
    names, indices: result.selected.map(track => track.ordinal),
    unavailableIndices: result.unavailableIndices, unavailableLanguages: result.unavailableLanguages,
  }
}

async function findSidecars(video) {
  const folder = path.dirname(video.path)
  const prefix = path.parse(video.path).name.toLowerCase()
  const allowed = { srt: 'subrip', ass: 'ass', ssa: 'ssa' }
  const items = await fs.readdir(folder, { withFileTypes: true }).catch(() => {
    throw new Error('No se pudo revisar la carpeta de subtítulos externos.')
  })
  const sidecars = []
  for (const item of items.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!item.isFile()) continue
    const parsed = path.parse(item.name)
    const codec = allowed[parsed.ext.toLowerCase().slice(1)]
    if (!codec) continue
    const basename = parsed.name.toLowerCase()
    if (basename !== prefix && !basename.startsWith(`${prefix}.`)) continue
    const attributes = basename === prefix ? [] : basename.slice(prefix.length + 1).split('.')
    const flags = new Set(['forced', 'default', 'sdh', 'cc'])
    const primary = attributes.filter(value => !flags.has(value))
    if (primary.length > 1 || primary.some(value => !/^[a-z]{2,3}(?:[-_][a-z0-9]+)*$/.test(value))) continue
    sidecars.push({
      file: path.join(folder, item.name), codec, language: language(primary[0]),
      forced: attributes.includes('forced'), default: attributes.includes('default'),
      disposition: { hearing_impaired: attributes.includes('sdh') || attributes.includes('cc') },
    })
    if (sidecars.length > 32) throw new Error('Hay más de 32 archivos de subtítulos externos para este vídeo.')
  }
  return sidecars
}

async function planSubtitles(video, preferences = {}, selectedAudio = [], audio, lastIndices) {
  const mode = preferences.mode ?? 'none'
  if (mode === 'none') return { tracks: [], unavailableIndices: [], unavailableLanguages: [] }
  const embedded = (video.subtitleTracks || []).map((track, ordinal) => ({ ...track, ordinal: ordinal + 1 }))
  const sidecars = preferences.external && !video.dvd ? await findSidecars(video) : []
  const eligible = track => !preferences.forced || track.forced
  const available = embedded.filter(eligible)
  const eligibleSidecars = sidecars.filter(eligible)
  const languageMode = mode === 'language'
  const choice = trackSelection(languageMode ? [...available, ...eligibleSidecars] : available,
    { ...preferences, mode }, lastIndices)
  let selected = languageMode ? choice.selected : preferredOrder([...choice.selected, ...eligibleSidecars], languageList(preferences.prioritize))

  if (preferences.foreign) {
    // Visible priority takes precedence. Ignore values left by hidden selection modes.
    const preferred = languageList(preferences.prioritize)[0] ||
      (languageMode && languageList(preferences.languages)[0]) ||
      (audio?.mode !== 'none' && audio?.mode !== 'rules' && languageList(audio?.prioritize)[0]) ||
      (audio?.mode === 'language' && languageList(audio.languages)[0])
    const primary = language(video.audioTracks?.[(selectedAudio[0] || 0) - 1]?.language)
    if (preferred && primary && preferred !== primary) {
      const preferredSubs = [...available, ...eligibleSidecars].filter(track => language(track.language) === preferred)
      const candidate = preferredSubs.find(track => track.forced) || preferredSubs[0]
      if (candidate && !selected.includes(candidate)) selected.push(candidate)
      if (!candidate && !choice.unavailableLanguages.includes(preferred)) choice.unavailableLanguages.push(preferred)
    }
  }
  if (selected.length > 64) throw new Error('Selecciona un máximo de 64 pistas de subtítulos.')
  const names = trackNames(preferences.names)
  return {
    tracks: selected.map((track, index) => ({ ...track, name: names[index] || '' })),
    unavailableIndices: choice.unavailableIndices, unavailableLanguages: choice.unavailableLanguages,
  }
}

async function selectSubtitles(...args) {
  const { tracks } = await planSubtitles(...args)
  return tracks
}

function subtitleCodec(track, format) {
  if (format === 'mkv' && mkvSubtitles.has(track.codec)) return 'copy'
  if (!textSubtitles.has(track.codec)) return null
  if (format === 'mp4') return track.codec === 'mov_text' ? 'copy' : 'mov_text'
  if (format === 'webm') return track.codec === 'webvtt' ? 'copy' : 'webvtt'
  return 'srt'
}

function clipAss(text, segment) {
  return require('./subtitle-input.cjs').subtitleTimeline(text, 'ass', 0, segment).text
}

function subtitleOutput(tracks, format, preferences = {}, { keepMetadata = true } = {}) {
  const inputs = []
  const expected = []
  const args = []
  const indices = []
  const omitted = []
  const rows = []
  let burn
  if (preferences.burn === 'first' && tracks.length) {
    burn = tracks[0]
    if (!textSubtitles.has(burn.codec)) throw new Error('Para incrustar un subtítulo en la imagen, selecciona primero una pista de texto.')
  }
  let outputIndex = 0
  for (const [sourcePosition, track] of tracks.entries()) {
    const row = { sourceIndex: track.ordinal, sourceCodec: track.sourceCodec || track.codec,
      language: language(track.language) || undefined, name: safeTrackName(track.name || track.title) || undefined,
      external: Boolean(track.external || !track.ordinal && track.file) }
    rows.push(row)
    if (track.ordinal && track === burn) indices.push(track.ordinal)
    if (track === burn) {
      row.action = 'burn'
      continue
    }
    const codec = subtitleCodec(track, format)
    if (!codec) {
      omitted.push(track.title || track.codec || 'subtítulo')
      row.action = 'omit'
      row.reason = 'El contenedor no admite esta pista de subtítulos.'
      continue
    }
    if (track.ordinal) indices.push(track.ordinal)
    const mapped = track.file ? `${inputs.push(track.file)}:s:0` : `0:${track.index}`
    const specifier = `s:${outputIndex}`
    const marks = planFlags(trackDispositions(track, preferences.default ? outputIndex === 0 : track.default), format, row)
    Object.assign(row, {
      action: codec === 'copy' && !track.normalized ? 'copy' : 'encode',
      outputIndex: outputIndex + 1, targetCodec: codec === 'copy' ? track.codec : codec === 'srt' ? 'subrip' : codec,
    })
    args.push('-map', mapped, `-c:${specifier}`, codec, `-disposition:${specifier}`, marks)
    // Output-side seeking rebases copied packets. When encoding text,
    // FFmpeg instead retains the cue's absolute timestamp, so offset the
    // encoded packet only after it has passed the input cut boundary.
    if (codec !== 'copy' && track.clipStart > 0) {
      args.push(`-bsf:${specifier}`, `setts=ts=TS-round(${track.clipStart.toFixed(6)}/TB)`)
    }
    if (keepMetadata && Number.isInteger(track.index)) args.push(`-map_metadata:s:${specifier}`, `0:s:${track.index}`)
    if (track.language) args.push(`-metadata:s:${specifier}`, `language=${language(track.language) || 'und'}`)
    const title = writeTrackTitle(args, specifier, format, track, track.name, keepMetadata)
    expected.push({ sourcePosition, codec: row.targetCodec, language: track.language, flags: row.flags, title,
      copied: codec === 'copy' })
    row.name = safeTrackName(title) || undefined
    outputIndex++
  }
  return { inputs, args, indices, burn, omitted, count: outputIndex, rows, expected }
}

function cleanSource(name, destination) {
  const separator = { space: ' ', underscore: '_', dot: '.', hyphen: '-' }[destination.separator]
  const breaks = typeof destination.breaks === 'string' ? [...destination.breaks] : destination.breaks
  const characters = new Set(Array.isArray(breaks) ? breaks.filter(char => typeof char === 'string' && [...char].length === 1) : [])
  const isBreak = char => characters.has(char) || /[\s._-]/.test(char)
  let result = separator
    ? [...name].map(char => isBreak(char) ? ' ' : char).join('').trim().replace(/ +/g, separator)
    : name
  if (destination.uniformCase) result = result.toLocaleLowerCase('es')
  if (destination.capitalization === 'words') {
    let wordStart = true
    result = [...result].map(char => {
      if (isBreak(char)) {
        wordStart = true
        return char
      }
      if (!wordStart) return char
      wordStart = false
      return char.toLocaleUpperCase('es')
    }).join('')
  } else if (destination.capitalization === 'sentence') {
    result = result.replace(/\p{L}/u, letter => letter.toLocaleUpperCase('es'))
  }
  return result
}

function outputStem(video, format, request) {
  const destination = request.selection?.destination || {}
  const values = {
    source: cleanSource(path.parse(video.name).name, destination),
    index: Number.isInteger(request.sequence) && request.sequence > 0 ? String(request.sequence) : '1',
    format,
    profile: typeof request.profileName === 'string' ? request.profileName.slice(0, 160) : '',
  }
  const template = typeof destination.template === 'string' ? destination.template.trim().slice(0, 300) : ''
  if (template && /\{[^{}]*\}/g.test(template.replace(/\{(?:source|index|format|profile)\}/g, ''))) {
    throw new Error('La plantilla de nombre contiene un campo desconocido.')
  }
  const name = (template || '{source}_comprimido').replace(/\{(source|index|format|profile)\}/g, (_, key) => values[key])
  const clean = name.toWellFormed().replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim()
  let budget = 220
  let stem = ''
  for (const point of [...clean].slice(0, 170)) {
    const units = process.platform === 'win32' ? point.length : Buffer.byteLength(point)
    if (units > budget) break
    stem += point
    budget -= units
  }
  stem = stem.replace(/[ .]+$/g, '')
  if (!stem) stem = 'video_comprimido'
  if (/^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(stem)) stem = `_${stem}`
  return stem
}

function filenameFor(video, { destination, format, profileName, sequence }) {
  if (!['mkv', 'mp4', 'webm'].includes(format)) throw new Error('Elige un contenedor de salida válido.')
  const stem = outputStem(video, format, { selection: { destination }, profileName, sequence })
  return stem.toLowerCase().endsWith(`.${format}`) ? stem : `${stem}.${format}`
}

async function destinationFolder(video, folder, request, { create = true } = {}) {
  const destination = request.selection?.destination
  if (!destination?.keepTree || destination.sourceFolder && !video.dvd || !video.importRoot) return folder
  const sourceFolder = path.dirname(video.path)
  const relative = path.relative(video.importRoot, video.dvd && path.basename(sourceFolder).toUpperCase() === 'VIDEO_TS'
    ? path.dirname(sourceFolder) : sourceFolder)
  if (!relative || path.isAbsolute(relative) || relative === '..' || relative.startsWith(`..${path.sep}`)) return folder
  if (video.dvd && isDvdDestination(video.dvd, path.join(folder, relative))) {
    throw new Error('Elige una carpeta de salida fuera del DVD.')
  }
  let result = folder
  for (const piece of relative.split(path.sep)) {
    result = path.join(result, piece)
    if (create) await fs.mkdir(result).catch(error => { if (error.code !== 'EEXIST') throw error })
    const stat = await fs.lstat(result).catch(error => {
      if (!create && error.code === 'ENOENT') return null
      throw error
    })
    if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) throw new Error('La ruta relativa de salida no es una carpeta segura.')
  }
  return result
}

function collisionMode(request) {
  const destination = request.selection?.destination
  const mode = request.batchSize > 1 ? destination?.batch : destination?.single
  return ['ask', 'overwrite', 'rename', 'skip'].includes(mode) ? mode : 'rename'
}

function pathKey(value) {
  const resolved = path.resolve(value)
  return process.platform === 'win32' || process.platform === 'darwin' ? resolved.toLowerCase() : resolved
}

async function existingOutput(file) {
  return fs.lstat(file, { bigint: true }).catch(error => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null
    throw error
  })
}

async function isProtected(file, stat, protectedFiles) {
  if (typeof protectedFiles === 'function') protectedFiles = protectedFiles()
  if (protectedFiles.some(source => pathKey(source) === pathKey(file))) return true
  if (!stat || !stat.isFile() || !stat.ino) return false
  for (const source of protectedFiles) {
    const original = await fs.stat(source, { bigint: true }).catch(() => null)
    if (original?.ino === stat.ino && original?.dev === stat.dev) return true
  }
  return false
}

async function resolveOutput(file, mode, protectedFiles, resolveConflict) {
  const stat = await existingOutput(file)
  if (!stat) return { action: 'create' }
  if (mode === 'rename' || mode === 'skip') return { action: mode }
  if (!stat.isFile() || await isProtected(file, stat, protectedFiles)) return { action: 'rename' }
  const choice = await resolveConflict?.({ path: file, mode })
  if (choice !== 'overwrite') return { action: choice === 'skip' ? choice : 'rename' }
  const current = await existingOutput(file)
  if (!current?.isFile() || !sameFileState(stat, current)) return { action: 'changed' }
  let seal
  try { seal = await sealFile(file) }
  catch (error) {
    if (!sameFileState(stat, await existingOutput(file))) return { action: 'changed' }
    throw error
  }
  if (seal.version !== (await fileIdentity(file))?.version ||
      !sameFileState(stat, await existingOutput(file))) return { action: 'changed' }
  return { action: 'overwrite', stat, seal }
}

async function moveWithoutReplacing(source, output) {
  if (process.platform !== 'win32') {
    throw new Error('El sistema de archivos no permite publicar el video de forma segura.')
  }
  const api = require('./engine.cjs').loadWorkerApi()
  const code = await api.moveNew(path.toNamespacedPath(source), path.toNamespacedPath(output))
  await checkMove(code, output)
}

async function checkMove(code, output) {
  if (code === 0) return
  if (code === 80 || code === 183 || await existingOutput(output)) {
    const collision = new Error('El archivo de destino ya existe.')
    collision.code = 'EEXIST'
    throw collision
  }
  const failure = new Error('No se pudo mover el archivo de salida.')
  failure.code = new Map([[2, 'ENOENT'], [3, 'ENOENT'], [5, 'EACCES'], [17, 'EXDEV'], [32, 'EBUSY'],
    [33, 'EBUSY'], [39, 'ENOSPC'], [112, 'ENOSPC']]).get(code) ?? 'EIO'
  failure.win32 = code
  throw failure
}

async function claimVerified(tempFile, output, validate) {
  const lock = require('./engine.cjs').lockStagedFile(tempFile)
  if (!lock) {
    const error = new Error('No se pudo mover el archivo de salida.')
    error.code = 'EBUSY'
    throw error
  }
  try {
    await validate()
    await checkMove(await lock.move(output), output)
  } finally { lock.release() }
}

async function claim(tempFile, output) {
  try {
    await fs.link(tempFile, output)
  } catch (error) {
    if (!['EPERM', 'ENOSYS', 'ENOTSUP', 'UNKNOWN'].includes(error.code)) throw error
    await moveWithoutReplacing(tempFile, output)
  }
}

function numberedPath(file, index) {
  const parsed = path.parse(file)
  return path.join(parsed.dir, `${parsed.name}${index ? '_' + (index + 1) : ''}${parsed.ext}`)
}

async function claimRenamed(tempFile, file, signal, first = 0, publish = candidate => claim(tempFile, candidate), reservedByOther) {
  for (let index = first; index < 1000; index++) {
    signal?.throwIfAborted()
    const candidate = numberedPath(file, index)
    if (reservedByOther?.(candidate)) continue
    try {
      await publish(candidate)
      return candidate
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
    }
  }
  throw new Error('La carpeta tiene demasiados videos con el mismo nombre.')
}

function sameFileState(a, b) {
  return Boolean(a && b && ['dev', 'ino', 'birthtimeNs', 'size', 'mtimeNs', 'ctimeNs'].every(key => a[key] === b[key]))
}

async function restoreDisplaced(backup, output) {
  await claim(backup, output)
  await fs.unlink(backup).catch(error => { if (error.code !== 'ENOENT') throw error })
}

async function publishOutput(tempFile, outputFile, mode, initial, protectedFiles, resolveConflict, signal, verifySource, transaction) {
  const checkBefore = async () => {
    signal?.throwIfAborted()
    await verifySource?.()
    await transaction?.check()
    signal?.throwIfAborted()
  }
  const publish = async (target, prepared = false) => {
    if (!prepared) await transaction?.prepare(target)
    await checkBefore()
    if (transaction?.claim) await transaction.claim(target)
    else await claim(tempFile, target)
    if (transaction) {
      // Remove the staging name before sealing the final version. Unlinking
      // the extra name of a hard link changes ctime on some file systems.
      try {
        await fs.unlink(tempFile).catch(error => { if (error.code !== 'ENOENT') throw error })
        await transaction.commit(target)
      } catch (error) {
        error.publishedPath = target
        throw error
      }
    }
  }
  // Include not-yet-started siblings in the exclusive claim, even when
  // a file appeared after planning and publication needs a new suffix.
  const rename = () => claimRenamed(tempFile, transaction?.renameBase || outputFile, signal, 1, publish, transaction?.reservedByOther)
  let decision = initial
  for (let attempt = 0; attempt < 3; attempt++) {
    signal?.throwIfAborted()
    if (decision.action === 'skip') return null
    if (decision.action === 'rename') return rename()
    if (decision.action === 'overwrite') {
      const latest = await existingOutput(outputFile)
      if (latest?.isFile() && sameFileState(latest, decision.stat) && !await isProtected(outputFile, latest, protectedFiles)) {
        // Move the existing target without deleting its bytes. A process
        // synchronizing the destination can change it after the last lstat.
        // Compare the displaced file to the one actually approved before
        // letting a replacement claim the destination.
        const displaced = path.join(path.dirname(outputFile), `.NeonCompress-previous-${randomUUID()}`)
        await transaction?.prepare(outputFile, { path: displaced, seal: decision.seal })
        await checkBefore()
        const ready = await existingOutput(outputFile)
        if (!sameFileState(ready, decision.stat) || await isProtected(outputFile, ready, protectedFiles)) {
          decision = await resolveOutput(outputFile, mode, protectedFiles, resolveConflict)
          continue
        }
        await fs.rename(outputFile, displaced)
        const restore = async () => {
          try { await restoreDisplaced(displaced, outputFile) }
          catch (cause) {
            const error = new Error('No se pudo devolver el archivo previo a su nombre. Consulta la ruta de respaldo en el registro.', { cause })
            error.displacedPath = displaced
            throw error
          }
        }
        let moved
        try { moved = await sealFile(displaced, signal) }
        catch (error) { await restore(); throw error }
        if (samePublishedFile(decision.seal, moved) && !await isProtected(outputFile, await existingOutput(displaced), protectedFiles)) {
          const previous = { path: displaced, version: moved.version }
          transaction?.retainDisplaced?.(previous)
          try { await publish(outputFile, true) }
          catch (error) {
            if (!error.publishedPath) await restore()
            else error.displacedPath = displaced
            throw error
          }
          if (!transaction?.retainDisplaced) await removeVerifiedBackup(previous).catch(() => {})
          return outputFile
        }
        await restore()
      }
    } else if (decision.action === 'create') {
      try {
        await publish(outputFile)
        return outputFile
      } catch (error) {
        if (error.code !== 'EEXIST') throw error
      }
    }
    decision = await resolveOutput(outputFile, mode, protectedFiles, resolveConflict)
  }
  if (decision.action === 'skip') return null
  return rename()
}

module.exports = {
  discoverVideos, matchesVideo, videoSegment, selectAudio, selectSubtitles, planSubtitles, subtitleOutput,
  clipAss, textSubtitles, normalizeLanguage: language, safeTrackName, writeTrackTitle, trackDispositions, outputStem, filenameFor,
  destinationFolder, collisionMode, resolveOutput, publishOutput, claimRenamed, claimVerified, restoreDisplaced,
  pathKey, existingOutput, numberedPath, sameFileState,
}
