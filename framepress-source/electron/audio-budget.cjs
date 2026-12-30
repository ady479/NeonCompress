const { spawn } = require('node:child_process')
const { createInterface } = require('node:readline')
const { mediaInputArgs } = require('./dvd.cjs')

const budgetError = 'No se pudo calcular el tamaño del audio copiado. Elige otro modo de video o recodifica el audio.'

function scanAudioPackets(video, selected, segment, { ffprobe, probeCwd, signal, control }) {
  const tracks = new Map(selected.map(track => [track.sourceIndex, { bytes: 0, count: 0 }]))
  const origin = video.timelineStart || 0
  const start = segment.start + origin
  const end = segment.end === undefined ? Infinity : segment.end + origin
  const trim = start > origin || end < Infinity
  return new Promise((resolve, reject) => {
    const child = spawn(ffprobe, [
      '-v', 'error', '-select_streams', 'a', ...mediaInputArgs(video),
      '-show_packets', '-show_entries', 'packet=stream_index,pts_time,duration_time,size', '-of', 'compact=p=0',
    ], { windowsHide: true, cwd: probeCwd, stdio: ['ignore', 'pipe', 'pipe'], signal })
    const lines = createInterface({ input: child.stdout })
    lines.on('line', line => {
      const stream = Number(/(?:^|\|)stream_index=(\d+)(?:\||$)/.exec(line)?.[1])
      const track = tracks.get(stream)
      if (!track) return
      const size = Number(/(?:^|\|)size=(\d+)(?:\||$)/.exec(line)?.[1])
      if (!(size > 0)) return
      track.count++
      const timestamp = Number(/(?:^|\|)pts_time=([^|]+)/.exec(line)?.[1])
      const duration = Number(/(?:^|\|)duration_time=([^|]+)/.exec(line)?.[1]) || 0
      // Include boundary packets that intersect the interval. Unknown PTS
      // must reserve its bytes too, rather than underestimate the budget.
      if (!trim || !Number.isFinite(timestamp) || (timestamp + duration >= start && timestamp <= end)) track.bytes += size
    })
    let failed = false
    child.stderr.on('data', () => { failed = true })
    let failure
    child.on('error', error => { failure ??= error })
    child.once('close', code => {
      if (signal?.aborted) return reject(signal.reason)
      if (failure) return reject(failure)
      if (code !== 0 || failed) return reject(new Error(budgetError))
      resolve(tracks)
    })
    try { control?.track(child) }
    catch (error) { failure = error; child.kill() }
  })
}

async function copiedAudioBudget(video, audio, segment, options) {
  const unknown = audio.expected.filter(track => (track.copied || track.losslessTrim) && !(track.kbps > 0))
  if (!unknown.length) return audio.kbps
  await options.control?.checkpoint()
  options.signal?.throwIfAborted()
  let packets
  try { packets = await scanAudioPackets(video, unknown, segment, options) }
  catch (error) {
    options.signal?.throwIfAborted()
    throw new Error(budgetError, { cause: error })
  }
  let audioKbps = audio.kbps
  for (const track of unknown) {
    const record = packets.get(track.sourceIndex)
    if (!record?.count) throw new Error(budgetError)
    audioKbps += record.bytes * 8 / (segment.duration * 1000)
  }
  return audioKbps
}

module.exports = { copiedAudioBudget }
