'use strict'

function validVideoRange({ range, start, end, firstChapter, lastChapter }) {
  if (range === 'time') return Number.isFinite(start) && Number.isFinite(end) && start >= 0 && (end === 0 || end > start)
  if (range === 'chapters') return Number.isInteger(firstChapter) && Number.isInteger(lastChapter) && firstChapter >= 1 && (lastChapter === 0 || lastChapter >= firstChapter)
  return range === 'all'
}

function videoSegment(video, selection = {}) {
  const mode = selection.range ?? 'all'
  if (!validVideoRange({ start: 0, end: 0, firstChapter: 1, lastChapter: 0, ...selection, range: mode })) {
    throw new Error(mode === 'chapters' ? 'El rango de capítulos no está disponible en este video.' : 'Introduce un intervalo de tiempo válido.')
  }
  if (mode === 'all') return { start: 0, duration: Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0, args: [] }

  let start
  let end
  if (mode === 'time') {
    start = selection.start ?? 0
    end = selection.end || video.duration || 0
    if (!Number.isFinite(start) || start < 0 || !Number.isFinite(end) || end < 0) {
      throw new Error('Introduce un intervalo de tiempo válido.')
    }
    if (video.duration > 0) end = Math.min(end, video.duration)
  } else if (mode === 'chapters') {
    const chapters = video.chapters ?? []
    const first = selection.firstChapter ?? 1
    const last = selection.lastChapter || chapters.length
    if (!Number.isInteger(first) || !Number.isInteger(last) || first < 1 || last < first || last > chapters.length) {
      throw new Error('El rango de capítulos no está disponible en este video.')
    }
    start = Math.max(0, chapters[first - 1].start)
    end = chapters[last - 1].end
    if (video.duration > 0) end = Math.min(end, video.duration)
  } else {
    throw new Error('El tipo de rango de video no es válido.')
  }

  if (!(end > start) && !end && !video.duration && mode === 'time' && !selection.end) {
    return { start, duration: 0, args: start ? ['-ss', start.toFixed(6)] : [] }
  }
  if (!Number.isFinite(end) || !Number.isFinite(start) || !(end > start)) throw new Error('El final del rango de video debe quedar después del inicio.')
  const duration = end - start
  return { start, end, duration, args: [
    ...(start ? ['-ss', start.toFixed(6)] : []), '-t', duration.toFixed(6),
  ] }
}

module.exports = { videoSegment, validVideoRange }
