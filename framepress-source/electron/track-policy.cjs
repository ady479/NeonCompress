// Flags that survive a write and a second read with the bundled muxers.
// Only advertise a flag as preserved when the final check will enforce it.
const supportedFlags = {
  mkv: ['default', 'forced', 'hearing_impaired', 'visual_impaired', 'original', 'comment'],
  mp4: ['default', 'forced', 'hearing_impaired', 'visual_impaired', 'dub', 'comment'],
  webm: ['default', 'forced'],
}

function planFlags(marks, format, row) {
  const requested = marks === '0' ? [] : marks.split('+')
  const supported = supportedFlags[format]
  row.flags = requested.filter(flag => supported.includes(flag))
  const dropped = requested.filter(flag => !supported.includes(flag))
  if (dropped.length) row.droppedFlags = dropped
  return row.flags.join('+') || '0'
}

module.exports = { supportedFlags, planFlags }
