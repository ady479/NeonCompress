const { spawn } = require('node:child_process')
const { createInterface } = require('node:readline')
const { normalizeLanguage, textSubtitles } = require('./selection.cjs')

const messages = {
  probe: 'No se pudo verificar el archivo de salida.',
  format: 'La salida verificada tiene un formato distinto del previsto.',
  aspect: 'La relación de aspecto de la salida no coincide con la prevista.',
  audioCopy: 'El contenido de una pista de audio copiada no coincide con el origen.',
  subtitleDefault: 'MP4 ha marcado el primer subtítulo como predeterminado. Se conservará el origen.',
  duration: 'La salida verificada tiene una duración distinta de la prevista.',
  tracks: 'La salida verificada tiene pistas distintas de las previstas.',
  chapters: 'La salida verificada no conserva los capítulos previstos.',
  attachments: 'La salida verificada no conserva los adjuntos previstos.',
  timing: 'La salida verificada no conserva la sincronización prevista.',
  decode: 'No se pudo decodificar por completo la salida verificada.',
  burn: 'No se pudo confirmar visualmente el subtítulo incrustado. Se conservará el origen.',
  timingLimited: 'No se pudo confirmar toda la información temporal de la salida. Se conservará el origen.',
  subtitleLimited: 'No se pudo confirmar el contenido completo de los subtítulos. Se conservará el origen.',
  orderLimited: 'No se pudo confirmar de forma inequívoca el orden de todas las pistas. Se conservará el origen.',
  attachmentLimited: 'No se pudo confirmar el contenido de todos los adjuntos. Se conservará el origen.',
  colorLimited: 'No se pudo confirmar que se conservaran el color y los metadatos HDR. Se conservará el origen.',
  metadataLimited: 'No se conservaron todas las etiquetas o pistas de datos del origen. Se conservará el origen.',
}

const flacIntegrity = 'El audio FLAC recortado no coincide con las muestras del origen.'
const subtitleIntegrity = 'El contenido o la sincronización de los subtítulos no coincide con el origen.'
const { supportedFlags } = require('./track-policy.cjs')

function failure(message, detail, cause) {
  const error = new Error(message, { cause })
  error.code = 'OUTPUT_VERIFICATION_FAILED'
  error.verificationDetail = detail
  return error
}

function time(value) {
  const parts = typeof value === 'string' && value.includes(':') ? value.split(':').map(Number) : null
  const seconds = parts?.length === 3 ? parts[0] * 3600 + parts[1] * 60 + parts[2] : Number(value)
  return value == null || value === '' || !Number.isFinite(seconds) ? undefined : seconds
}

function streamTiming(stream) {
  const start = time(stream.start_time)
  const duration = time(stream.duration)
  const end = duration > 0 && start !== undefined ? start + duration : time(stream.tags?.DURATION)
  return { start, end }
}

function trackTitle(tags, format) {
  // A generic HANDLER_NAME in MKV/WebM must never hide a lost track title.
  return format === 'mp4' ? tags?.handler_name ?? tags?.HANDLER_NAME : tags?.title ?? tags?.TITLE
}

// Ignore muxer implementation details, per-encode statistics and the track
// titles/languages already compared separately after applying user overrides.
function metadataTags(tags, stream = false) {
  const result = []
  for (const [key, value] of Object.entries(tags ?? {})) {
    const name = key.toLowerCase()
    if (/^(?:encoder|encoding_tool|major_brand|compatible_brands|minor_version|vendor_id|handler_name|duration|bps|number_of_bytes|number_of_frames|_statistics_\w+)(?:-[a-z]{3})?$/.test(name)) continue
    if (stream && (name === 'language' || name === 'title')) continue
    if (name === 'language' && value === 'und') continue
    result.push([name, value])
  }
  return result
}

function metadataChanged(source, expected, probe, picture, audio, subtitles) {
  if (!source) return false
  const changed = (tags, output) => {
    if (!tags?.length) return false
    const actual = new Map(metadataTags(output?.tags))
    return tags.some(([key, value]) => actual.get(key) !== value)
  }
  return source.otherStreams || changed(source.format, probe.format) || changed(source.picture, picture) ||
    expected.audio.some((track, i) => changed(source.tracks[track.sourceIndex], audio[i])) ||
    expected.subtitles.some((track, i) => changed(source.tracks[track.sourceIndex], subtitles[i]))
}

const hdrData = /mastering[ _]display|content[ _]light[ _]level|ambient[ _]viewing|hdr10|dynamic[ _]hdr|hdr[ _]dynamic|smpte[ _-]?2094|dolby[ _]vision|dovi/i
const dynamicHdr = /hdr10|dynamic[ _]hdr|hdr[ _]dynamic|smpte[ _-]?2094|dolby[ _]vision|dovi/i
function hdrSource(stream) {
  const metadata = (stream.side_data_list || []).filter(item => hdrData.test(item.side_data_type))
  // HEVC can expose PQ/HLG or mastering data on decoded frames even when
  // the demuxer reports only the wide-gamut matrix on the stream.
  if (!metadata.length && !['smpte2084', 'arib-std-b67'].includes(stream.color_transfer) &&
      !/^bt2020/.test(stream.color_space) && stream.color_primaries !== 'bt2020') return undefined
  return {
    color_primaries: stream.color_primaries, color_transfer: stream.color_transfer,
    color_space: stream.color_space, color_range: stream.color_range,
    precision: Number(/(?:p|gbrp)(\d+)(?:le|be)$/.exec(stream.pix_fmt)?.[1]) || 8, metadata,
  }
}

const colorFields = ['color_primaries', 'color_transfer', 'color_space', 'color_range']

// FFprobe may expose the same mastering value as 256000/256 in the
// bitstream and 1000/1 on the stream. Reduce fractions without rounding.
function hdrFraction(value) {
  if (!/^-?\d+(?:\/\d+)?$/.test(value)) throw new Error('Invalid HDR value')
  const [n, d = 1] = String(value).split('/').map(Number)
  if (!Number.isSafeInteger(n) || !Number.isSafeInteger(d) || !d) throw new Error('Invalid HDR fraction')
  let a = Math.abs(n), b = d
  while (b) [a, b] = [b, a % b]
  return [n / a, d / a]
}

function staticHdr(records) {
  const signatures = new Map()
  for (const { side_data_type: type, ...fields } of records) {
    if (!type || dynamicHdr.test(type)) throw new Error('Unconfirmed HDR metadata')
    if (!hdrData.test(type)) continue
    const keys = Object.keys(fields).sort()
    if (!keys.length) throw new Error('Empty HDR metadata')
    const value = JSON.stringify(keys.map(key => [key, hdrFraction(fields[key])]))
    if (signatures.has(type) && signatures.get(type) !== value) throw new Error('Conflicting HDR metadata')
    signatures.set(type, value)
  }
  return Array.from(signatures.keys()).sort().map(type => [type, signatures.get(type)])
}

async function hdrPreserved(source, file, picture, options) {
  if (!source.hdrSource) return true
  const original = source.hdrSource
  const output = hdrSource(picture)
  if (!output || original.precision > output.precision) return false
  for (const key of colorFields) {
    if (original[key] && original[key] !== 'unknown' && original[key] !== output[key]) return false
  }
  // Compare frame records independently first: a constant container tag
  // must not conceal a change or disappearance in the middle of the video.
  async function inspect(input, stream) {
    await options.control?.checkpoint()
    let frame = -1, lines = [], previous, frameSignature, combined
    function finishFrame() {
      if (frame < 0) return
      const raw = lines.join('\n')
      if (raw === previous) return
      if (dynamicHdr.test(raw)) throw new Error('Dynamic frame HDR metadata')
      previous = raw
      const colors = new Map(), records = new Map()
      for (const field of lines) {
        const [, index, key, text] = /^(?:side_data_list\.side_data\.(\d+)\.)?(\w+)=(.+)$/.exec(field)
        const value = JSON.parse(text)
        if (index === undefined) colors.set(key, value)
        else {
          if (!records.has(index)) records.set(index, Object.create(null))
          records.get(index)[key] = value
        }
      }
      const color = colorFields.map(key => colors.get(key))
      if (color.some(value => !value)) throw new Error('Incomplete frame color data')
      const metadata = [...records.values()]
      const signature = JSON.stringify([color, staticHdr(metadata)])
      frameSignature ??= signature
      if (signature !== frameSignature) throw new Error('Changing frame HDR metadata')
      // Collapse identical stream copies but still require all decoded frame
      // records to survive. A header alone cannot replace missing frame data.
      combined ??= JSON.stringify([signature, staticHdr([...stream.metadata, ...metadata])])
    }
    await run(options.ffprobe, [
      '-v', 'error', '-threads', '1', '-select_streams', 'V:0', '-show_frames',
      '-show_entries', 'frame=color_range,color_space,color_transfer,color_primaries:frame_side_data',
      '-of', 'flat', ...input,
    ], {
      ...options, cwd: options.probeCwd,
      onLine(line) {
        const [, number, field] = /^frames\.frame\.(\d+)\.(.+)$/.exec(line)
        if (Number(number) !== frame) {
          if (Number(number) !== frame + 1) throw new Error('Unexpected frame index')
          finishFrame()
          frame++
          lines = []
        }
        lines.push(field)
      },
    })
    finishFrame()
    return combined
  }
  try {
    const before = await inspect(source.sourceArgs, original)
    if (!before) return false
    const after = await inspect(['-i', file], output)
    return before === after
  } catch {
    options.signal?.throwIfAborted()
    return false
  }
}

function run(program, args, { cwd, signal, control, onLine, satisfied, maxBytes = 8 * 1024 * 1024 } = {}) {
  signal?.throwIfAborted()
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { cwd, signal, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    const stdout = []
    let bytes = 0
    let stderr = ''
    let diagnostic = false
    let error
    let enough = false
    if (onLine) {
      const reader = createInterface({ input: child.stdout })
      reader.on('line', line => {
        if (enough) return
        try {
          onLine(line)
          if (satisfied?.()) {
            enough = true
            child.kill()
          }
        } catch (reason) {
          error = reason
          enough = true
          child.kill()
        }
      })
    } else {
      child.stdout.on('data', chunk => {
        bytes += chunk.length
        if (bytes <= maxBytes) stdout.push(chunk)
        else if (!error) {
          error = new Error('Verification output exceeded the buffer limit.')
          child.kill()
        }
      })
    }
    child.stderr.setEncoding('utf8')
    // Both tools run at -v error. A decoder or demuxer can report corrupt
    // media and still exit successfully. Remember the error even if the
    // bounded diagnostic buffer is later overwritten.
    child.stderr.on('data', chunk => {
      if (chunk.trim()) diagnostic = true
      stderr = (stderr + chunk).slice(-4096)
    })
    child.on('error', reason => { error ??= reason })
    child.on('close', code => {
      if (signal?.aborted) return reject(signal.reason)
      if (error || !enough && code !== 0 || diagnostic) return reject(error || new Error(stderr || `Exit code ${code}`))
      resolve(Buffer.concat(stdout).toString('utf8'))
    })
    // A controller can abort synchronously during registration.
    // Attach error and close handlers before handing the child to it.
    try { control?.track(child) }
    catch (cause) { error = cause; child.kill() }
  })
}

function muxerMatches(format, names) {
  const containers = names?.split(',') ?? []
  return format === 'mp4' ? containers.includes('mp4') : containers.includes('matroska')
}

function compareTrack(track, wanted, kind, format, index, subtitleDefaultSpecified) {
  const label = `${kind} ${index + 1}`
  if (track.codec_name !== wanted.codec) throw failure(messages.tracks, `${label}: codec ${track.codec_name} != ${wanted.codec}`)
  if (normalizeLanguage(track.tags?.language) !== normalizeLanguage(wanted.language)) {
    throw failure(messages.tracks, `${label}: language ${track.tags?.language} != ${wanted.language}`)
  }
  if (wanted.title && trackTitle(track.tags, format) !== wanted.title) {
    const message = kind === 'audio'
      ? `El título de la pista de audio ${index + 1} no coincide con el previsto.`
      : `El título de la pista de subtítulos ${index + 1} no coincide con el previsto.`
    throw failure(message, `${label}: unexpected track title`)
  }
  if (wanted.channels && track.channels !== wanted.channels) {
    throw failure(messages.tracks, `${label}: ${track.channels} channels != ${wanted.channels}`)
  }
  if (wanted.layout && track.channel_layout !== wanted.layout) {
    throw failure(messages.tracks, `${label}: channel layout ${track.channel_layout} != ${wanted.layout}`)
  }
  if (wanted.sampleRate && Number(track.sample_rate) !== wanted.sampleRate) {
    throw failure(messages.tracks, `${label}: sample rate ${track.sample_rate} != ${wanted.sampleRate}`)
  }
  if (wanted.bitsPerSample && Number(track.bits_per_raw_sample) !== wanted.bitsPerSample) {
    throw failure(messages.tracks, `${label}: ${track.bits_per_raw_sample} bits != ${wanted.bitsPerSample}`)
  }

  for (const flag of supportedFlags[format]) {
    // MOV can promote the first subtitle if the chosen streams have no default.
    if (format === 'mp4' && kind === 'subtitle' && flag === 'default' && !subtitleDefaultSpecified && index === 0) continue
    if (Boolean(track.disposition?.[flag]) !== wanted.flags.includes(flag)) {
      throw failure(messages.tracks, `${label}: unexpected ${flag} disposition`)
    }
  }
}

function trackTolerance(track, format) {
  const sampleRate = Number(track.sample_rate) || 48000
  const samples = { aac: 2048, ac3: 1536, eac3: 1536, dts: 2048, flac: 4096, mp3: 1152, vorbis: 4096 }
  const codecPacket = (samples[track.codec_name] ?? 960) / sampleRate
  // Codec priming, packet selection on a stream copy, and mux quantization
  // can shift the observed boundaries by an encoded audio packet.
  return Math.min(0.35, 2 * codecPacket + (format === 'mp4' ? 0.035 : 0.025))
}

// A stream without reliable duration or start metadata must not be excluded
// merely because it lacks tags. Scan packets up to the end of the range,
// stopping as soon as every ambiguous track has a packet in that interval.
async function packetOverlap(input, indices, start, end, options) {
  const pending = new Set(indices)
  const uncertain = new Set()
  await options.control?.checkpoint()
  await run(options.ffprobe, [
    '-v', 'error', '-select_streams', 'a', ...(Number.isFinite(end) && end > 0 ? ['-read_intervals', `%${end.toFixed(6)}`] : []),
    '-show_entries', 'packet=stream_index,pts_time,duration_time', '-of', 'compact=p=0', ...input,
  ], {
    ...options, cwd: options.probeCwd,
    onLine(line) {
      const index = Number(/(?:^|\|)stream_index=(\d+)(?:\||$)/.exec(line)?.[1])
      if (!pending.has(index)) return
      const pts = time(/(?:^|\|)pts_time=([^|]+)/.exec(line)?.[1])
      const duration = time(/(?:^|\|)duration_time=([^|]+)/.exec(line)?.[1])
      if (pts === undefined) uncertain.add(index)
      else if (pts < end && (pts >= start || pts + (duration || 0) > start)) pending.delete(index)
      else if (pts < start && !duration) uncertain.add(index)
    },
    satisfied: () => !pending.size,
  })
  if ([...pending].some(index => uncertain.has(index))) throw new Error('No se pudo determinar el intervalo de una pista de audio.')
  return pending
}

async function mediaPackets(input, options, audio, audioOnly = false) {
  const tracks = new Map()
  const audioIndices = new Set(audio)
  await run(options.ffprobe, [
    '-v', 'error', ...(audioOnly ? ['-select_streams', 'a'] : []),
    '-show_packets', '-show_entries', 'packet=stream_index,pts_time,duration_time',
    '-of', 'compact=p=0', ...input,
  ], {
    ...options, cwd: options.probeCwd,
    onLine(line) {
      const index = Number(/(?:^|\|)stream_index=(\d+)(?:\||$)/.exec(line)?.[1])
      if (!Number.isInteger(index)) return
      const start = time(/(?:^|\|)pts_time=([^|]+)/.exec(line)?.[1])
      const duration = time(/(?:^|\|)duration_time=([^|]+)/.exec(line)?.[1])
      let track = tracks.get(index)
      if (!track) tracks.set(index, track = { count: 0 })
      track.count++
      if (start !== undefined) {
        // Audio timestamps should follow the previous packet's end.
        // Quantization in Matroska may differ by 1 ms. Bound the evidence
        // retained per stream even for long, highly discontinuous sources.
        if (audioIndices.has(index) && track.previousEnd !== undefined && start - track.previousEnd > 0.004) {
          track.gaps ??= []
          if (track.gaps.length < 64) track.gaps.push({ start: track.previousEnd, end: start })
          else track.moreGaps = true
        }
        track.start = Math.min(track.start ?? start, start)
        const end = start + (duration ?? 0)
        track.end = Math.max(track.end ?? end, end)
        track.previousEnd = duration > 0 ? end : undefined
      }
    },
  })
  return tracks
}

function checkAudioContinuity(before, after, offset, tolerance, index) {
  if (!before?.count || before.moreGaps) return false
  for (const gap of after.gaps) {
    if (before.gaps?.some(old => Math.abs(old.start - offset - gap.start) <= tolerance &&
        Math.abs(old.end - offset - gap.end) <= tolerance)) continue
    throw failure(messages.timing, `Audio ${index + 1} has a new gap from ${gap.start} to ${gap.end} s`)
  }
  return !after.moreGaps
}

function measuredTiming(track, packets) {
  const declared = streamTiming(track)
  // Prefer presentation metadata for the start of tracks with decoder
  // priming/edit lists. A packet view catches a file ending early despite
  // its expected duration still being present in a mux header or tag.
  return {
    start: declared.start ?? packets?.start,
    end: packets?.end === undefined || declared.end === undefined
      ? packets?.end ?? declared.end : Math.min(packets.end, declared.end),
  }
}

async function checkMediaTiming(probe, picture, audio, packets, expected, options) {
  const duration = time(probe.format?.duration)
  const origin = time(probe.format?.start_time) ?? 0
  const expectedDuration = expected.duration
  const frame = expected.fps > 0 ? 1 / expected.fps : 0.08
  const allowance = Math.max(0.12, frame * 2.5, ...audio.map(track => trackTolerance(track, expected.format)))
  const known = expectedDuration > 0
  if (known && !duration) throw failure(messages.duration, 'Output has no measurable container duration.')
  if (known && expected.segment.end !== undefined && Math.abs(duration - expectedDuration) > allowance) {
    throw failure(messages.duration, `Container duration ${duration} s != ${expectedDuration} s (tolerance ${allowance} s)`)
  }

  let limited = !known
  const sourceOrigin = expected.sourceOrigin ?? 0
  const cut = expected.segment.start ?? 0
  const videoOutput = measuredTiming(picture, packets.get(picture.index))
  if (expected.sourceVideo?.start !== undefined && videoOutput.start !== undefined) {
    const expectedStart = Math.max(0, expected.sourceVideo.start - sourceOrigin - cut)
    if (Math.abs(videoOutput.start - origin - expectedStart) > Math.max(0.06, frame * 1.5)) {
      throw failure(messages.timing, `Video starts at ${videoOutput.start - origin} s, expected ${expectedStart} s`)
    }
  }
  const sourceVideoEnd = expected.sourceVideo?.end
  const visualEnd = sourceVideoEnd !== undefined
    ? Math.max(0, Math.min(sourceVideoEnd - sourceOrigin, expected.segment.end ?? Infinity) - cut)
    : expected.segment.end === undefined ? undefined : expectedDuration
  if (visualEnd !== undefined && visualEnd > allowance && videoOutput.end !== undefined &&
      Math.abs(videoOutput.end - origin - visualEnd) > allowance) {
    throw failure(messages.duration, `Video end ${videoOutput.end - origin} s != ${visualEnd} s`)
  }
  if (videoOutput.end === undefined || visualEnd === undefined && known && videoOutput.end - origin < expectedDuration - allowance) {
    limited = true
  }

  let sourcePackets
  async function sourceTimeline(index) {
    if (!sourcePackets) {
      await options.control?.checkpoint()
      try {
        sourcePackets = await mediaPackets(expected.sourceArgs, options, expected.audio.map(item => item.sourceIndex), true)
      } catch (error) {
        options.signal?.throwIfAborted()
        throw failure(messages.timing, 'Cannot check the input audio timeline.', error)
      }
    }
    return sourcePackets.get(index)
  }
  for (const [index, track] of audio.entries()) {
    const wanted = expected.audio[index]
    const timeline = packets.get(track.index)
    const output = measuredTiming(track, timeline)
    const source = wanted.timing ?? {}
    const tolerance = wanted.losslessTrim ? 0.003 : trackTolerance(track, expected.format)
    if (!timeline?.count) {
      throw failure(messages.decode, `Audio ${index + 1} has no packets in its expected interval`)
    }
    if (timeline.gaps && !checkAudioContinuity(await sourceTimeline(wanted.sourceIndex), timeline,
      sourceOrigin + cut - origin, wanted.copied ? 0.004 : tolerance, index)) limited = true
    const originalStart = source.start ?? (await sourceTimeline(wanted.sourceIndex))?.start
    if (originalStart === undefined || output.start === undefined) {
      limited = true
    } else {
      const start = Math.max(0, originalStart - sourceOrigin - cut)
      const actual = output.start - origin
      if (Math.abs(actual - start) > tolerance) {
        throw failure(messages.timing, `Audio ${index + 1} starts at ${actual} s, expected ${start} s (tolerance ${tolerance} s)`)
      }
    }
    const originalEnd = source.end ?? (await sourceTimeline(wanted.sourceIndex))?.end
    if (originalEnd !== undefined && output.end !== undefined) {
      const end = Math.max(0, Math.min(originalEnd - sourceOrigin, expected.segment.end ?? Infinity) - cut)
      const actual = output.end - origin
      if (Math.abs(actual - end) > tolerance) {
        // Transport streams can under-report their duration by an entire
        // PES block. Accept the longer result only on direct packet evidence.
        if (actual > end && expected.segment.end === undefined) {
          const observedEnd = (await sourceTimeline(wanted.sourceIndex))?.end
          if (observedEnd !== undefined && Math.abs(actual - (observedEnd - sourceOrigin - cut)) <= tolerance) continue
        }
        throw failure(messages.timing, `Audio ${index + 1} ends at ${actual} s, expected ${end} s (tolerance ${tolerance} s)`)
      }
    } else {
      limited = true
    }
  }
  return { duration, limited }
}

function audioOrderKnown(tracks) {
  const identified = new Map()
  for (const track of tracks) {
    const key = JSON.stringify([track.codec, track.channels, track.sampleRate, track.language, track.title,
      track.flags.toSorted(), track.timing?.start, track.timing?.end])
    if (identified.has(key) && identified.get(key) !== track.sourceIndex && !track.losslessTrim) return false
    identified.set(key, track.sourceIndex)
  }
  return true
}

function checkChapters(observed, expected, format) {
  if (expected.length !== observed.length) {
    throw failure(messages.chapters, `Chapter count ${observed.length} != ${expected.length}`)
  }
  for (const [index, chapter] of expected.entries()) {
    const actual = observed[index]
    const start = time(actual.start_time)
    const end = time(actual.end_time)
    // MOV chapter lists encode starts, with each end implied by the next
    // chapter or track end. They cannot represent gaps in that list.
    const endTolerance = format === 'mp4' ? 0.25 : 0.024
    const next = expected[index + 1]?.start
    const impliedEnd = format === 'mp4' && next !== undefined ? next : chapter.end
    if (start === undefined || end === undefined || Math.abs(start - chapter.start) > 0.024 ||
        Math.abs(end - impliedEnd) > endTolerance ||
        Boolean(chapter.title) && actual.tags?.title !== chapter.title) {
      throw failure(messages.chapters, `Chapter ${index + 1}: ${start}–${end} s != ${chapter.start}–${impliedEnd} s or title differs`)
    }
  }
}

async function checkCovers(file, observed, expected, options) {
  if (observed.length !== expected.length) throw failure(messages.attachments, `Cover count ${observed.length} != ${expected.length}`)
  for (const [index, cover] of expected.entries()) {
    const stream = observed[index]
    if (stream.codec_name !== cover.codec || cover.name && stream.tags?.filename !== cover.name ||
        cover.mediaType && stream.tags?.mimetype !== cover.mediaType || cover.title && stream.tags?.title !== cover.title) {
      throw failure(messages.attachments, `Cover ${index + 1} has different metadata`)
    }
    await options.control?.checkpoint()
    let digest
    try {
      digest = await run(options.ffprobe, [
        '-v', 'error', '-select_streams', String(stream.index), '-read_intervals', '%+#1',
        '-show_data_hash', 'sha256', '-show_entries', 'packet=data_hash', '-of', 'csv=p=0', '-i', file,
      ], { ...options, cwd: options.probeCwd })
    } catch (error) {
      options.signal?.throwIfAborted()
      throw failure(messages.attachments, `Cover ${index + 1} could not be verified`, error)
    }
    if (digest.trim() !== cover.digest) throw failure(messages.attachments, `Cover ${index + 1} contains different bytes`)
  }
}

function checkAttachments(observed, expected) {
  if (observed.length !== expected.length) throw failure(messages.attachments, `Attachments ${observed.length} != ${expected.length}`)
  let limited = false
  for (const [index, attachment] of expected.entries()) {
    const actual = observed[index]
    if ((attachment.name && actual.tags?.filename !== attachment.name) ||
        (attachment.mediaType && actual.tags?.mimetype !== attachment.mediaType) ||
        (attachment.digest && actual.extradata_hash !== attachment.digest)) {
      throw failure(messages.attachments, `Attachment ${index + 1} has different metadata or bytes.`)
    }
    if (!attachment.digest || !actual.extradata_hash) limited = true
  }
  return limited
}

function subtitleEvents(text, segment = {}) {
  const events = []
  for (const block of text.replace(/^\uFEFF/, '').trim().split(/\r?\n\s*\r?\n/)) {
    const lines = block.split(/\r?\n/)
    const index = lines.findIndex(line => /^\d{2,}:\d{2}:\d{2},\d{3} --> \d{2,}:\d{2}:\d{2},\d{3}/.test(line.trim()))
    if (index < 0) continue
    const [startTime, endTime] = lines[index].trim().split(' --> ')
    const offset = segment.start ?? 0
    const start = Math.max(time(startTime.replace(',', '.')), offset) - offset
    const end = Math.min(time(endTime.split(' ')[0].replace(',', '.')), segment.end ?? Infinity) - offset
    const content = lines.slice(index + 1).join(' ').replace(/<\/?(?:b|i|u|s|font)(?:\s[^>]*)?>/gi, '')
      .replace(/\{\\[^}]*\}/g, '').replace(/\s+/g, ' ').trim().normalize('NFC')
    if (content && end > start) events.push({ start, end, content })
  }
  return events.sort((left, right) => left.start - right.start || left.end - right.end)
}

function matchSubtitleEvents(actual, expected) {
  // ASS clipping rounds to centiseconds. MP4 can insert a boundary event
  // between simultaneous cues at the same timestamp.
  if (actual.length !== expected.length) return false
  return actual.every((event, index) => {
    const wanted = expected[index]
    return event.content === wanted.content && Math.abs(event.start - wanted.start) <= 0.05 &&
      Math.abs(event.end - wanted.end) <= 0.05
  })
}

async function subtitlePackets(input, selector, options) {
  const packets = []
  let limited = false
  let visible = 0
  await run(options.ffprobe, [
    '-v', 'error', '-err_detect', 'explode', '-threads', '1', '-select_streams', selector,
    '-show_frames', '-show_packets', '-show_data_hash', 'sha256',
    '-show_entries', 'packet=pts_time,duration_time,data_hash:subtitle=pts,num_rects',
    '-of', 'compact=p=0', ...input,
  ], {
    ...options, cwd: options.probeCwd,
    onLine(line) {
      if (/(?:^|\|)num_rects=[1-9]/.test(line)) visible++
      const digest = /(?:^|\|)data_hash=SHA256:([a-f0-9]{64})/i.exec(line)?.[1]
      if (!digest) {
        if (line.includes('pts_time=')) limited = true
        return
      }
      const start = time(/(?:^|\|)pts_time=([^|]+)/.exec(line)?.[1])
      const duration = time(/(?:^|\|)duration_time=([^|]+)/.exec(line)?.[1])
      if (start === undefined || packets.length >= 64000) limited = true
      else packets.push({ digest, start, duration })
    },
  })
  return { packets, limited, visible }
}

async function checkSubtitlePackets(file, track, index, expected, options) {
  let before
  let after
  try {
    after = await subtitlePackets(['-i', file], `s:${index}`, options)
  } catch (error) {
    options.signal?.throwIfAborted()
    throw failure(messages.decode, `Subtitle ${index + 1} could not be decoded`, error)
  }
  // A cut may legitimately retain a clear-screen command without its
  // earlier display command. Still decode the output and keep the source.
  if (expected.segment.start || expected.segment.end !== undefined) return false
  try {
    await options.control?.checkpoint()
    before = await subtitlePackets(track.sourceArgs, track.sourceMap.slice(2), options)
  } catch (error) {
    options.signal?.throwIfAborted()
    return false
  }
  if (before.limited || after.limited) return false
  const origin = expected.sourceOrigin ?? 0
  if (before.visible !== after.visible || before.packets.length !== after.packets.length || before.packets.some((source, position) => {
    const output = after.packets[position]
    return source.digest !== output.digest || Math.abs(source.start - origin - output.start) > 0.06 ||
      source.duration !== undefined && output.duration !== undefined && Math.abs(source.duration - output.duration) > 0.06
  })) throw failure(subtitleIntegrity, `Subtitle ${index + 1} packet hashes or timing differ`)
  return Boolean(before.packets.length && before.visible)
}

async function checkSubtitleContents(file, expected, observed, options) {
  let checked = 0
  let limited = false
  for (const [index, track] of expected.subtitles.entries()) {
    await options.control?.checkpoint()
    const unchangedText = track.copied && !expected.segment.start && expected.segment.end === undefined &&
      ['subrip', 'ass', 'ssa', 'webvtt'].includes(track.codec)
    if (!textSubtitles.has(track.codec) || unchangedText) {
      // Check style tables and packet payloads before any conversion to
      // plain text can hide lost formatting or images.
      if (track.styleDigest && observed[index].extradata_hash !== track.styleDigest) {
        throw failure(subtitleIntegrity, `Subtitle ${index + 1} style information differs`)
      }
      if (await checkSubtitlePackets(file, track, index, expected, options)) checked++
      else limited = true
      continue
    }
    const decodeText = ['-c:s', 'srt', '-f', 'srt', 'pipe:1']
    let outputText
    try {
      outputText = await run(options.ffmpeg, [
        '-v', 'error', '-nostdin', '-i', file, '-map', `0:s:${index}`, ...decodeText,
      ], options)
    } catch (error) {
      options.signal?.throwIfAborted()
      throw failure(messages.decode, `Subtitle ${index + 1} did not decode`, error)
    }
    let sourceText
    try {
      await options.control?.checkpoint()
      sourceText = await run(options.ffmpeg, [
        '-v', 'error', '-nostdin', ...track.sourceArgs, '-map', track.sourceMap, ...decodeText,
      ], options)
    } catch (error) {
      options.signal?.throwIfAborted()
      limited = true
      continue
    }
    const off = subtitleEvents(sourceText, expected.segment)
    const out = subtitleEvents(outputText)
    if (!matchSubtitleEvents(out, off)) {
      throw failure(subtitleIntegrity, `Subtitle ${index + 1} cue counts ${out.length} != ${off.length}, or a cue differs`)
    }
    checked++
  }
  return { checked, limited }
}

// An intact packet timeline and correct language tags do not establish that
// the audio was copied from the requested stream. Digest the compressed
// payload per mapping, in one pass per file regardless of track count.
async function checkAudioCopies(file, expected, options) {
  const copied = expected.audio.flatMap((track, i) => track.copied ? [{ ...track, i }] : [])
  if (!copied.length) return
  const readHashes = async source => {
    await options.control?.checkpoint()
    const args = ['-v', 'error', '-nostdin', '-xerror', ...(source ? expected.sourceArgs : ['-i', file])]
    for (const track of copied) args.push('-map', source ? `0:${track.sourceIndex}` : `0:a:${track.i}`)
    if (source) args.push(...expected.segment.args)
    args.push('-c:a', 'copy')
    // MPEG-TS uses ADTS headers which the MP4 and MKV muxers strip.
    for (const [i, track] of copied.entries()) {
      const filters = [source && track.packetFilter, track.codec === 'aac' && 'aac_adtstoasc'].filter(Boolean)
      if (filters.length) args.push(`-bsf:a:${i}`, filters.join(','))
    }
    const output = await run(options.ffmpeg, [...args, '-f', 'streamhash', '-hash', 'sha256', 'pipe:1'], options)
    const digests = new Map()
    for (const match of output.matchAll(/^(\d+),a,SHA256=([a-f0-9]{64})\s*$/gim)) digests.set(Number(match[1]), match[2])
    return digests
  }
  let source
  let output
  try {
    source = await readHashes(true)
    output = await readHashes(false)
  } catch (error) {
    options.signal?.throwIfAborted()
    throw failure(messages.decode, 'Could not verify the copied audio payloads.', error)
  }
  for (const [i, track] of copied.entries()) {
    if (!source.has(i) || source.get(i) !== output.get(i)) {
      throw failure(messages.audioCopy, `Audio ${track.i + 1} copied payload differs from stream ${track.sourceIndex}`)
    }
  }
}

async function checkFlacSamples(file, expected, options) {
  let count = 0
  for (const [index, track] of expected.audio.entries()) {
    if (!track.losslessTrim) continue
    // Use the same decoded window as the encode without comparing encoded
    // FLAC blocks, which now have a different boundary and checksum.
    const hash = ['-c:a', 'pcm_s32le', '-f', 'hash', '-hash', 'sha256', 'pipe:1']
    await options.control?.checkpoint()
    let source
    let output
    try {
      source = await run(options.ffmpeg, [
        '-v', 'error', '-nostdin', ...expected.sourceArgs, '-map', `0:${track.sourceIndex}`, ...expected.segment.args, ...hash,
      ], options)
      await options.control?.checkpoint()
      output = await run(options.ffmpeg, [
        '-v', 'error', '-nostdin', '-i', file, '-map', `0:a:${index}`, ...hash,
      ], options)
    } catch (error) {
      options.signal?.throwIfAborted()
      throw failure(flacIntegrity, `FLAC audio ${index + 1} could not be read for verification`, error)
    }
    if (!/^SHA256=[a-f0-9]{64}\s*$/i.test(source) || source.trim() !== output.trim()) {
      throw failure(flacIntegrity, `FLAC audio ${index + 1} decoded PCM differs`)
    }
    count++
  }
  return count
}

async function verifyOutput(file, expected, options) {
  await options.control?.checkpoint()
  let probe
  try {
    const stdout = await run(options.ffprobe, [
      '-v', 'error', '-show_streams', '-show_format', '-show_chapters', '-show_data_hash', 'sha256', '-of', 'json',
      '-i', file,
    ], { ...options, cwd: options.probeCwd })
    probe = JSON.parse(stdout)
  } catch (error) {
    options.signal?.throwIfAborted()
    throw failure(messages.probe, 'FFprobe could not inspect the output.', error)
  }
  if (!muxerMatches(expected.format, probe.format?.format_name)) {
    throw failure(messages.format, `Detected format: ${probe.format?.format_name}`)
  }
  const streams = probe.streams ?? []
  const video = streams.filter(stream => stream.codec_type === 'video' && !stream.disposition?.attached_pic)
  const audio = streams.filter(stream => stream.codec_type === 'audio')
  const subtitles = streams.filter(stream => stream.codec_type === 'subtitle')
  const attachments = streams.filter(stream => stream.codec_type === 'attachment')
  const covers = streams.filter(stream => stream.codec_type === 'video' && stream.disposition?.attached_pic)
  if (expected.dimensions && (video[0]?.width !== expected.dimensions.width || video[0]?.height !== expected.dimensions.height)) {
    throw failure(messages.format, `Video ${video[0]?.width}x${video[0]?.height}, expected ${expected.dimensions.width}x${expected.dimensions.height}`)
  }
  if (video.length !== 1 || video[0].codec_name !== 'av1' || video[0].pix_fmt !== expected.pixelFormat ||
      audio.length !== expected.audio.length || subtitles.length !== expected.subtitles.length) {
    throw failure(messages.tracks, `Video ${video.length} (${video[0]?.codec_name}/${video[0]?.pix_fmt}), audio ${audio.length}, subtitles ${subtitles.length}; expected AV1/${expected.pixelFormat}, audio ${expected.audio.length}, subtitles ${expected.subtitles.length}`)
  }
  const sar = expected.dimensions?.sar
  if (sar > 0) {
    const [horizontal, vertical] = (video[0].sample_aspect_ratio ?? '').split(/[:/]/).map(Number)
    const actual = horizontal > 0 && vertical > 0 ? horizontal / vertical : 1
    // Matroska stores the display width/height as integers. Allow at most
    // the corresponding one-pixel rounding error. Rotation is already baked in.
    const tolerance = 1 / Math.max(video[0].width * sar, video[0].height)
    const rotation = video[0].side_data_list?.some(item => Number(item.rotation) % 360)
    if (rotation || Math.abs(actual / sar - 1) > tolerance + 1e-6) {
      throw failure(messages.aspect, `Pixel aspect ratio ${actual} != ${sar} or unexpected rotation`)
    }
  }
  audio.forEach((track, index) => compareTrack(track, expected.audio[index], 'audio', expected.format, index))
  const subtitleDefault = expected.subtitles.some(track => track.flags.includes('default'))
  subtitles.forEach((track, index) => compareTrack(track, expected.subtitles[index], 'subtitle', expected.format, index, subtitleDefault))
  let packets
  try {
    await options.control?.checkpoint()
    packets = await mediaPackets(['-i', file], options, audio.map(track => track.index))
  } catch (error) {
    options.signal?.throwIfAborted()
    throw failure(messages.decode, 'FFprobe could not finish reading the packet timeline.', error)
  }
  const timing = await checkMediaTiming(probe, video[0], audio, packets, expected, options)
  checkChapters(probe.chapters ?? [], expected.chapters, expected.format)
  const attachmentLimited = checkAttachments(attachments, expected.attachments ?? [])
  await checkCovers(file, covers, expected.covers ?? [], options)

  await options.control?.checkpoint()
  let decodedFrames = 0
  let decodedToEnd = false
  try {
    await run(options.ffmpeg, [
      '-v', 'error', '-nostdin', '-xerror', '-err_detect', 'explode', '-threads', '1', '-i', file,
      // Preserve demux timestamps during the null decode. Quantizing to whole
      // frames can otherwise duplicate DTS at a half-frame AAC offset (21 ms at 24 fps).
      '-map', '0:V:0', '-map', '0:a?', '-c:v', 'wrapped_avframe', '-fps_mode:v', 'passthrough',
      '-enc_time_base:v', 'demux', '-c:a', 'pcm_s16le',
      '-progress', 'pipe:1', '-nostats', '-stats_period', '1', '-f', 'null', '-',
    ], {
      ...options,
      onLine(line) {
        const frames = Number(/^frame=(\d+)\s*$/.exec(line)?.[1])
        if (Number.isSafeInteger(frames) && frames > decodedFrames) {
          decodedFrames = frames
          options.control?.stageProgress?.(frames)
        }
        if (line === 'progress=end') decodedToEnd = true
      },
    })
    if (!decodedFrames || !decodedToEnd) throw new Error('No decoded video frames.')
    if (expected.frames && decodedFrames !== expected.frames) {
      throw new Error(`Decoded ${decodedFrames} frames, expected ${expected.frames}.`)
    }
  } catch (error) {
    options.signal?.throwIfAborted()
    throw failure(messages.decode, 'Full FFmpeg audio/video decode did not finish.', error)
  }
  const subtitleContents = await checkSubtitleContents(file, expected, subtitles, options)
  await checkAudioCopies(file, expected, options)
  const losslessAudioTracks = await checkFlacSamples(file, expected, options)
  const warnings = []
  if (expected.format === 'mp4' && !subtitleDefault && subtitles[0]?.disposition?.default) {
    warnings.push(messages.subtitleDefault)
  }
  if (timing.limited) warnings.push(messages.timingLimited)
  if (subtitleContents.limited) warnings.push(messages.subtitleLimited)
  if (expected.burnedSubtitle) warnings.push(messages.burn)
  if (!audioOrderKnown(expected.audio)) warnings.push(messages.orderLimited)
  if (attachmentLimited) warnings.push(messages.attachmentLimited)
  if (metadataChanged(expected.sourceMetadata, expected, probe, video[0], audio, subtitles)) warnings.push(messages.metadataLimited)
  if (!await hdrPreserved(expected, file, video[0], options)) warnings.push(messages.colorLimited)
  return {
    verified: true, safeToRecycle: warnings.length === 0, mode: 'full', format: expected.format,
    durationSeconds: timing.duration, videoFrames: decodedFrames, width: video[0].width, height: video[0].height,
    audioTracks: audio.length, subtitleTracks: subtitles.length, chapters: expected.chapters.length, attachments: attachments.length + covers.length,
    subtitleContents: subtitleContents.checked, losslessAudioTracks, warnings,
  }
}

module.exports = { verifyOutput, streamTiming, packetOverlap, hdrSource, metadataTags }
