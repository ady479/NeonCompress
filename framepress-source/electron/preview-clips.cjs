const fs = require('node:fs/promises')
const path = require('node:path')
const { execFile } = require('node:child_process')
const { promisify } = require('node:util')
const { mediaInputArgs, verifyDvdTitle } = require('./dvd.cjs')
const { videoSegment } = require('./selection.cjs')
const { compressVideo } = require('./ffmpeg.cjs')

const run = promisify(execFile)
const maximumSeconds = 10
const maximumBytes = 32 * 1024 * 1024
const muxerOverheadMB = 4096 / 985_000
const toSeconds = value => String(Number(value.toFixed(6)))

function clipWindow(video, selection, { position, length, audioTrack = 0 } = {}, availableDuration) {
  const segment = videoSegment(video, selection)
  const available = availableDuration > 0
    ? Math.min(segment.duration || availableDuration, availableDuration) : segment.duration
  if (!Number.isFinite(position) || position < 0 || !Number.isFinite(length) || length < 0.1 || length > maximumSeconds) {
    throw new Error('Elige una posición válida y una muestra de hasta 10 segundos.')
  }
  if (available > 0 && position >= available) throw new Error('La posición queda fuera del tramo seleccionado.')
  const duration = available > 0 ? Math.min(length, available - position) : length
  if (duration < 0.1) throw new Error('Elige una posición con al menos 0,1 segundos disponibles.')
  if (!Number.isInteger(audioTrack) || audioTrack < 0 || audioTrack > (video.audioTracks?.length ?? 0)) {
    throw new Error('La pista de audio elegida no está disponible.')
  }
  return { position, start: segment.start + position, duration, available, audioTrack }
}

async function withTemporaryFolder(tempRoot, signal, action) {
  signal.throwIfAborted()
  await fs.mkdir(tempRoot, { recursive: true })
  const folder = await fs.mkdtemp(path.join(tempRoot, 'NeonCompress-preview-'))
  try {
    return await action(folder)
  } finally {
    await fs.rm(folder, { recursive: true, force: true }).catch(() => {})
  }
}

async function mediaUrl(file, signal) {
  signal.throwIfAborted()
  const { size } = await fs.stat(file)
  if (!size) throw new Error('No hay fotogramas disponibles en esta posición.')
  if (size > maximumBytes) throw new Error('La muestra es demasiado grande. Prueba con un fragmento más corto.')
  const data = await fs.readFile(file, { signal })
  if (data.length > maximumBytes) throw new Error('La muestra es demasiado grande. Prueba con un fragmento más corto.')
  return 'data:video/webm;base64,' + data.toString('base64')
}

function playbackAudio(ordinal) {
  return ordinal > 0 ? ['-map', `0:a:${ordinal - 1}?`, '-c:a', 'libopus', '-b:a', '96k', '-ac', '2'] : ['-an']
}

async function videoProxy(video, start, duration, audioTrack, file, signal) {
  if (video.dvd) await verifyDvdTitle(video.dvd)
  const ffmpeg = process.env.FRAMEPRESS_FFMPEG || 'ffmpeg'
  try {
    await run(ffmpeg, [
      '-hide_banner', '-nostdin', '-loglevel', 'error', '-n', '-threads', '2',
      ...mediaInputArgs(video, ['-ss', toSeconds(start)]),
      '-t', toSeconds(duration), '-map', '0:V:0', ...playbackAudio(audioTrack), '-sn', '-dn',
      '-vf', "scale=w='max(2,2*trunc(min(min(iw*sar,1280),720*dar)/2))':h='max(2,2*trunc(min(min(ih,720),1280/dar)/2))',setsar=1",
      '-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-cpu-used', '5', '-row-mt', '1',
      '-crf', '12', '-b:v', '0', '-threads:v', '2', '-pix_fmt', 'yuv420p',
      '-f', 'webm', file,
    ], { windowsHide: true, signal, timeout: 120_000, maxBuffer: 128 * 1024 })
  } catch (error) {
    if (signal.aborted) throw error
    throw new Error('No se pudo preparar el video para la comparación.')
  }
  return mediaUrl(file, signal)
}

async function remuxSample(output, audioTrack, file, signal) {
  const ffmpeg = process.env.FRAMEPRESS_FFMPEG || 'ffmpeg'
  try {
    await run(ffmpeg, [
      '-hide_banner', '-nostdin', '-loglevel', 'error', '-n',
      ...mediaInputArgs({ path: output }),
      '-map', '0:V:0', ...playbackAudio(audioTrack), '-sn', '-dn', '-c:v', 'copy', '-f', 'webm', file,
    ], { windowsHide: true, signal, timeout: 30_000, maxBuffer: 128 * 1024 })
  } catch (error) {
    if (signal.aborted) throw error
    throw new Error('No se pudo preparar la muestra codificada para su reproducción.')
  }
  return mediaUrl(file, signal)
}

function outputAudioTrack(audioIndices, audioTrack) {
  return audioTrack > 0 && Array.isArray(audioIndices) ? audioIndices.indexOf(audioTrack) + 1 : 0
}

async function createEncodedPreview(video, request, clip, { signal, onProgress, tempRoot }) {
  const window = clipWindow(video, request.selection?.video, clip)
  const settings = { ...request.settings, video: { ...request.settings.video } }
  if (settings.video.mode === 'size') {
    if (!window.available) throw new Error('El tamaño objetivo requiere conocer la duración del video.')
    settings.video.size = (settings.video.size - muxerOverheadMB) * window.duration / window.available + muxerOverheadMB
  }
  return withTemporaryFolder(tempRoot, signal, async folder => {
    const result = await compressVideo(video, folder, {
      settings,
      selection: {
        ...request.selection,
        video: { range: 'time', start: window.start, end: window.start + window.duration },
        destination: { folder, template: 'preview', single: 'rename', batch: 'rename' },
      },
      runtime: {
        cpuPercent: Math.min(60, request.runtime?.cpuPercent ?? 60), previewCount: request.runtime?.previewCount,
        decoder: request.runtime?.decoder, logFolder: folder, logLevel: 'minimal',
      },
      batchSize: 1, sequence: 1, profileName: '', allowTrackOmissions: true,
    }, { signal, onProgress, onSaving() {}, resolveConflict: () => 'rename' })
    if (!result?.path || result.skipped) throw new Error('No se pudo generar la muestra codificada.')
    const encodedAudio = outputAudioTrack(result.audioIndices, window.audioTrack)
    const encoded = await remuxSample(result.path, encodedAudio, path.join(folder, 'encoded.webm'), signal)
    const original = await videoProxy(video, window.start, window.duration, window.audioTrack, path.join(folder, 'source.webm'), signal)
    return { original, encoded, ...window, originalAudio: window.audioTrack > 0, encodedAudio: encodedAudio > 0 }
  })
}

async function createOutputComparison(video, output, clip, { signal, tempRoot }) {
  const window = clipWindow(video, output.selection, clip, output.duration)
  return withTemporaryFolder(tempRoot, signal, async folder => {
    const encodedAudio = outputAudioTrack(output.audioIndices, window.audioTrack)
    const original = await videoProxy(video, window.start, window.duration, window.audioTrack, path.join(folder, 'source.webm'), signal)
    const encoded = await videoProxy({ path: output.path }, window.position, window.duration, encodedAudio, path.join(folder, 'encoded.webm'), signal)
    return { original, encoded, ...window, originalAudio: window.audioTrack > 0, encodedAudio: encodedAudio > 0 }
  })
}

module.exports = { clipWindow, createEncodedPreview, createOutputComparison }
