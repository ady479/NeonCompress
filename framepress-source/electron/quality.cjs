const { spawn } = require('node:child_process')
const { mediaInputArgs } = require('./dvd.cjs')

const ffmpeg = process.env.FRAMEPRESS_FFMPEG || 'ffmpeg'
const unavailable = 'No se pudo medir la calidad del video.'
const hdrMessage = 'VMAF no está disponible para video HDR.'
const vmafMessage = 'No se pudo calcular VMAF.'

function isHdr(video, plan) {
  // A transfer override can tag HDR even if the input had no tag.
  const key = plan.input?.indexOf('-color_trc:v') ?? -1
  const transfer = key >= 0 ? plan.input[key + 1] : ''
  return [video.colorTransfer, transfer].some(value =>
    ['smpte2084', 'arib-std-b67', '16', '18'].includes(String(value)))
}

function referenceOutput({ plan, segment }, format) {
  // Replay the actual output-side timing (-r/-fps_mode/-ss/-t). Comparing
  // the source directly, even at nearest timestamps, mismatches dropped /
  // duplicated frames after CFR conversion. A loopback decoder passes the
  // filtered frames in memory without a second lossy encode or temp file.
  const index = plan.input?.indexOf('-r:v') ?? -1
  return [
    '-map', '0:V:0', ...(plan.filterChain.length ? ['-vf', plan.filterChain.join(',')] : []),
    ...(index < 0 ? [] : ['-r:v', plan.input[index + 1]]),
    '-fps_mode:v', plan.constantRate ? 'cfr' : 'vfr',
    '-c:v', 'wrapped_avframe', '-pix_fmt', format, ...(segment.args ?? []),
    '-f', 'null', '-', '-threads', '1', '-dec', '0:0',
  ]
}

function comparisonGraph(format, container, withVmaf) {
  // Match Matroska/WebM timestamp rounding before subtracting the first PTS.
  // Otherwise a final 24000/1001 frame can land just beyond the reference.
  const clock = container === 'mp4' ? 'AVTB' : '1/1000'
  const normalize = `format=${format},setsar=1,settb=${clock},setpts=PTS-STARTPTS`
  // Match by presentation time (including VFR and container rounding).
  // Do not stretch the last reference frame across an unmatched tail.
  const sync = 'ts_sync_mode=nearest:shortest=1:repeatlast=0'
  const graph = [
    `[dec:0]${normalize}${withVmaf ? ',split=2[refV]' : ''}[refS]`,
    `[1:V:0]${normalize}[encoded]`,
    `[encoded][refS]ssim=${sync}${withVmaf ? '[measured]' : '[quality]'}`,
  ]
  // SSIM forwards the first input unchanged. Feed it to VMAF to decode once.
  // Synchronous mode. A worker thread can queue decoded pictures much faster
  // than the model consumes them, outside FFmpeg's filter-buffer limit.
  if (withVmaf) graph.push(`[measured][refV]libvmaf=n_threads=0:${sync}[quality]`)
  return graph.join(';')
}

function measure(context, withVmaf) {
  const { signal, video, file, cwd, control } = context
  const format = context.settings.video.bitDepth === 10 ? 'yuv420p10le' : 'yuv420p'
  const args = [
    '-hide_banner', '-nostdin', '-nostats', '-loglevel', 'info', '-xerror',
    '-filter_threads', '1', '-filter_complex_threads', '1', '-filter_buffered_frames', '64',
    ...mediaInputArgs(video, ['-threads:v', '1']),
    ...mediaInputArgs({ path: file }, ['-threads:v', '1']),
    ...referenceOutput(context, format),
    '-filter_complex', comparisonGraph(format, context.plan.format, withVmaf),
    '-map', '[quality]', '-an', '-sn', '-dn', '-fps_mode', 'passthrough',
    // Count only frames emitted AFTER framesync by the metric filters.
    '-stats_mux_pre:v:0', 'pipe:1', '-stats_mux_pre_fmt:v:0', 'measured={n}', '-f', 'null', '-',
  ]
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpeg, args, { cwd, windowsHide: true, signal, stdio: ['ignore', 'pipe', 'pipe'] })
    let failure
    let report = ''
    let progress = ''
    let lastUpdate = -Infinity
    let lastFrame = 0
    const failed = error => {
      failure = error
      if (!child.killed) child.kill()
    }
    child.on('error', error => { failure = error })
    child.stdout.on('error', failed)
    child.stderr.on('error', failed)
    // Only the final summary is needed. Never accumulate per-frame data.
    child.stderr.on('data', chunk => { report = (report + chunk).slice(-16384) })
    child.stdout.on('data', chunk => {
      progress = (progress + chunk).slice(-2048)
      const now = performance.now()
      if (!control?.stageProgress || now - lastUpdate < 500) return
      // Include only complete lines. Pipe chunks can split the frame number.
      const frames = Number([...progress.matchAll(/measured=(\d+)\r?\n/g)].at(-1)?.[1]) + 1
      if (!(frames > lastFrame)) return
      lastUpdate = now
      lastFrame = frames
      try { control.stageProgress(frames) } catch (error) { failed(error) }
    })
    child.once('close', code => {
      if (failure) return reject(failure)
      resolve({ code, report, progress, lastFrame })
    })
    try { control?.track(child) } catch (error) { failed(error) }
  })
}

async function compareQuality(context) {
  const { signal, video, plan, control, log, expectedFrames } = context
  try {
    await control?.checkpoint()
    signal?.throwIfAborted()
    const hdr = isHdr(video, plan)
    let result = await measure(context, !hdr)
    signal?.throwIfAborted()
    if (result.code && !hdr && /No such filter: ['"]?libvmaf|could not load libvmaf model/i.test(result.report)) {
      await control?.checkpoint()
      signal?.throwIfAborted()
      result = await measure(context, false)
      signal?.throwIfAborted()
    }
    const { code, report, progress, lastFrame } = result
    const frames = Number(progress.match(/measured=(\d+)\s*$/)?.[1]) + 1
    const scores = [...report.matchAll(/^\[Parsed_ssim_\d+ @ [^\]]+\] SSIM .* All:(-?[\d.]+)\s/gm)]
    const ssim = Number(scores[0]?.[1])
    if (code !== 0 || !(frames > 0) || (expectedFrames != null && expectedFrames !== frames) || scores.length !== 1 ||
        !(ssim >= -1 && ssim <= 1)) {
      log?.(`${unavailable}\n${report.slice(-2048)}\n`)
      return { warning: unavailable }
    }
    if (frames > lastFrame) control?.stageProgress?.(frames)
    const results = [...report.matchAll(/^\[Parsed_libvmaf_\d+ @ [^\]]+\] VMAF score: ([\d.]+)\s/gm)]
    const vmaf = Number(results[0]?.[1])
    log?.(`Calidad · ${frames} fotogramas · SSIM ${ssim}${Number.isFinite(vmaf) ? ' · VMAF ' + vmaf : ''}\n`)
    if (hdr || results.length !== 1 || !(vmaf >= 0 && vmaf <= 100)) {
      return { frames, ssim, warning: hdr ? hdrMessage : vmafMessage }
    }
    return { frames, ssim, vmaf }
  } catch (error) {
    signal?.throwIfAborted()
    log?.(`${unavailable} ${error.message}\n`)
    return { warning: unavailable }
  }
}

module.exports = { compareQuality }
