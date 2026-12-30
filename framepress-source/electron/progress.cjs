// FFmpeg writes one key/value block per sample. Keep the clock and frame count
// from the same block, including reports with no timestamp during encoder warmup.
function readProgress(report) {
  let block = Object.create(null)
  return line => {
    const split = line.indexOf('=')
    if (split < 1) return
    const key = line.slice(0, split)
    const value = line.slice(split + 1).trim()
    if (key === 'progress') {
      const micros = Number(block.out_time_us ?? block.out_time_ms)
      report({ frame: Number(block.frame), fps: Number(block.fps), seconds: micros / 1e6, end: value === 'end', bytes: Number(block.total_size) })
      block = Object.create(null)
    } else if (['total_size', 'frame', 'fps', 'out_time_us', 'out_time_ms'].includes(key) && value !== 'N/A' && value !== '') {
      // Despite its historical name, FFmpeg reports out_time_ms in microseconds.
      block[key] = value
    }
  }
}

function createProgress(onProgress, passes = 1, now = () => performance.now() / 1000) {
  const started = now()
  let pass = 1
  let percent = 0
  let frame = 0
  let preparedFrames = 0
  let encodingFps = null
  let averageFps = null
  let analysedFrames = 0
  let estimatedBytes = null
  let muxBytes = 0
  let finalFrames
  let encodingComplete = false
  function send(phase, speed = null, etaExactSeconds = null, knownDuration = true) {
    // Keep the legacy per-pass ETA. The total must round only after adding
    // the checks and save, or short jobs gain a spurious second.
    const etaSeconds = etaExactSeconds === null ? null : Math.ceil(etaExactSeconds)
    onProgress(percent, {
      phase, pass, passes, frame, preparedFrames, encodingFps, averageFps, speed, etaSeconds, etaExactSeconds, knownDuration,
      elapsedSeconds: Math.max(0, now() - started), estimatedBytes, encodingComplete, muxBytes,
    })
  }

  function beginPass(index, { duration, fps, constantRate, videoClock = false, audioCount = 0, copiedRates = [] }) {
    pass = index
    encodingComplete = false
    muxBytes = 0
    estimatedBytes = null
    let lastSize = 0
    frame = 0
    preparedFrames = 0
    encodingFps = null
    averageFps = null
    if (index === 1) analysedFrames = 0
    const knownDuration = Number.isFinite(duration) && duration > 0
    let position = 0
    const passStarted = now()
    let lastMove = passStarted
    // The global output clock can be held back by a sparse subtitle track.
    // Keep bounded per-stream totals, never the packet list for a long film.
    // Our mux order is video, the selected audio streams, then subtitles.
    const mux = new Map()
    let projectedPackets = 0
    let packetTime = null
    let packetsWithoutTime = 0
    function videoPacket(line) {
      const match = /^(?:(\d+) )?(\d+) (-?\d+|N\/A) (\d+)\/(\d+)(?: (\d+))?$/.exec(line)
      if (!match) { if (!line.includes(' ') || line.startsWith('0 ')) packetsWithoutTime++; return }
      const stream = Number(match[1] || 0)
      const seconds = Number(match[3]) * Number(match[4]) / Number(match[5])
      const valid = Number.isFinite(seconds) && seconds >= 0 && Number(match[4]) > 0
      if (pass === passes && knownDuration && match[6] && stream < 1024) {
        const row = mux.get(stream) || { bytes: 0, seconds: 0, packets: 0 }
        row.bytes += Number(match[6])
        if (valid) row.seconds = Math.max(row.seconds, seconds)
        row.packets++
        mux.set(stream, row)
      }
      if (stream !== 0) return
      if (!valid) { packetsWithoutTime++; return }
      packetsWithoutTime = 0
      packetTime = Math.max(packetTime ?? 0, seconds)
    }
    function clockUnavailable() { videoClock = false }
    // Measure completed video frames against real elapsed time, independent
    // of source frame rate, VFR timestamps and the playback speed multiplier.
    const frameSamples = [{ stamp: lastMove, frame: 0 }]
    let baseline
    let advances = 0
    let speed = null
    const samples = []
    percent = 100 * (pass - 1) / passes
    send('encoding', null, null, knownDuration)
    const readLine = readProgress(sample => {
      const stamp = now()
      if (sample.end && index === passes) encodingComplete = true
      if (Number.isSafeInteger(sample.bytes) && sample.bytes > muxBytes) muxBytes = sample.bytes
      // A quiet interval can end with a new packet. Reset before updating
      // lastMove, so a stale baseline cannot bias the estimate after a gap.
      if (stamp - lastMove >= 30 && baseline) {
        samples.length = 0
        frameSamples.length = 0
        baseline = undefined
        advances = 0
        speed = null
        encodingFps = null
      }
      const hasFrame = Number.isSafeInteger(sample.frame) && sample.frame >= 0
      const newFrame = hasFrame && sample.frame > frame
      if (hasFrame) {
        frame = Math.max(frame, sample.frame)
        if (frame && stamp > passStarted) averageFps = frame / (stamp - passStarted)
        if (sample.end && index === 1 && passes > 1) analysedFrames = frame
        if (sample.end && index === passes && frame > 0) finalFrames = frame
        frameSamples.push({ stamp, frame })
        while (frameSamples.length > 1 && frameSamples[1].stamp <= stamp - 8) frameSamples.shift()
        const oldest = frameSamples[0]
        const interval = stamp - oldest.stamp
        if (interval >= 0.4) encodingFps = (frame - oldest.frame) / interval
        else if (oldest.frame === 0 && Number.isFinite(sample.fps) && sample.fps > 0) encodingFps = sample.fps
      }
      const frameTime = frame > 0 && fps > 0 ? frame / fps : 0
      // Both passes use the same video filters and range. Once measured,
      // the count is more reliable than an estimated number of input frames.
      let seconds = sample.seconds
      if (index > 1 && analysedFrames && knownDuration) seconds = duration * frame / analysedFrames
      else if (hasFrame && !frame) seconds = 0
      else if (constantRate && frameTime) seconds = frameTime
      else if (videoClock && hasFrame) {
        // The two pipes can arrive in either order. Never borrow audio time
        // while waiting for the first valid PTS, or jump on negative PTS.
        seconds = packetsWithoutTime >= 3 || (packetTime === null && sample.end)
          ? frameTime || sample.seconds : packetTime ?? 0
      } else if (!(seconds > 0)) seconds = newFrame ? frameTime : 0
      const next = knownDuration ? Math.min(duration, seconds) : seconds
      const moved = Number.isFinite(next) && next > position
      if (moved) {
        position = next
        lastMove = stamp
        advances++
        samples.push({ stamp, position })
        baseline ??= samples[0]
      }
      if (knownDuration) {
        const fraction = Math.min(1, position / duration)
        percent = Math.min(100 * pass / passes - 0.01, 100 * (pass - 1 + fraction) / passes)
        // A container can buffer several seconds before flushing a cluster.
        // Estimate from packets already emitted. Audio can run far ahead
        // during video lookahead, and sparse subtitle bytes are not a rate.
        const video = mux.get(0)
        if (sample.end && pass === passes && sample.bytes > 0) {
          estimatedBytes = sample.bytes
        } else if (video?.bytes && video.packets > projectedPackets && video.packets >= 12 &&
            position >= 1 && (fraction >= 0.01 || position >= 15)) {
          const through = Math.min(duration, Math.max(position, video.seconds + (fps > 0 ? 1 / fps : 0)))
          let projection = 0
          for (const [i, rate] of copiedRates.entries()) {
            if (!mux.has(i + 1) && rate > 0) projection += rate * duration
          }
          for (const [stream, row] of mux) {
            const span = Math.min(duration, Math.max(through, row.seconds))
            projection += stream > audioCount ? row.bytes : row.bytes * duration / span
          }
          const weight = Math.max(0.35, fraction)
          projectedPackets = video.packets
          estimatedBytes = Math.round(Math.max(sample.bytes || 0, estimatedBytes === null ? projection :
            weight * projection + (1 - weight) * estimatedBytes))
        } else if (!video?.bytes && pass === passes && Number.isSafeInteger(sample.bytes) && sample.bytes > lastSize &&
            sample.bytes >= 262144 && fraction >= 0.01 && (position >= 4 || fraction >= 0.25)) {
          lastSize = sample.bytes
          const projection = sample.bytes / fraction
          const weight = Math.max(0.25, fraction)
          estimatedBytes = Math.round(Math.max(lastSize, estimatedBytes === null ? projection :
            weight * projection + (1 - weight) * estimatedBytes))
        }
      }

      // Include quiet intervals in elapsed time, without counting duplicate
      // reports as new observations of work.
      while (samples.length > 1 && samples[1].stamp <= stamp - 30) samples.shift()
      const first = samples[0]
      // The first encoded frame may spend minutes in lookahead. Measure from
      // there, not from process launch, and require two distinct positions.
      // Repeated reports with identical video time are heartbeats, not new
      // rate measurements. The next actual advance includes the quiet time.
      if (stamp - lastMove >= 8) speed = null
      else if (moved && baseline && position > baseline.position && stamp - baseline.stamp >= 0.4) {
        const average = (position - baseline.position) / (stamp - baseline.stamp)
        const window = stamp - first.stamp
        const weight = Math.min(0.8, window / 35)
        const recent = window > 0 ? (position - first.position) / window : average
        const rate = average * (1 - weight) + recent * weight
        speed = speed === null || stamp - baseline.stamp < 5 ? rate : 0.8 * speed + 0.2 * rate
      }
      // The analysis and encoding passes have very different speeds. Estimate
      // only the current pass, resetting all timing samples on the next one.
      const settled = duration < 30 || (baseline && advances >= 3 && lastMove - baseline.stamp >= 4)
      const estimate = settled && !sample.end && knownDuration && speed > 0 && position < duration
        ? (duration - position) / speed : null
      send('encoding', speed, Number.isFinite(estimate) ? estimate : null, knownDuration)
    })
    // Frames entering the encoder can sit in its lookahead queue for a long
    // time. Show them separately, never using them as completed work.
    let lastPreparationReport = -Infinity
    function prepared(line) {
      if (frame || !/^\d+$/.test(line)) return
      preparedFrames = Math.max(preparedFrames, Number(line) + 1)
      const stamp = now()
      if (stamp - lastPreparationReport >= 0.5) {
        lastPreparationReport = stamp
        send('encoding', null, null, knownDuration)
      }
    }
    return { readLine, prepared, videoPacket, clockUnavailable }
  }

  return {
    prepare() { send('preparing') },
    get finalFrames() { return finalFrames },
    beginPass,
    verifying() { percent = 99.99; send('verifying') },
    quality() { percent = 99.99; send('quality') },
    saving() { percent = 99.99; send('saving') },
    done() { percent = 100; send('done') },
  }
}

module.exports = { createProgress }
