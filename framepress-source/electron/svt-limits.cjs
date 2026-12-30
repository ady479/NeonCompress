'use strict'

// The shipped encoder silently clamps some integer options or casts them to
// narrower fields. Reject impossible values before passing them to its parser.
const bounds = {
  'adaptive-film-grain': [0, 1], 'enable-cdef': [-1, 4], 'enable-dg': [0, 1], 'enable-dlf': [0, 2],
  'enable-intrabc': [0, 1], 'enable-kf-tf': [0, 1], 'enable-mfmv': [-1, 1], 'enable-overlays': [0, 1],
  'enable-qm': [0, 1], 'enable-restoration': [-1, 1], 'enable-stat-report': [0, 1], 'enable-variance-boost': [0, 1],
  'hbd-mds': [-1, 2], 'use-fixed-qindex-offsets': [0, 2], 'irefresh-type': [1, 2], 'pred-struct': [0, 2],
  'recode-loop': [0, 4], 'hierarchical-levels': [0, 5], 'variance-boost-curve': [0, 2], 'variance-octile': [1, 8],
  'sframe-mode': [0, 4], 'sframe-dist': [0, 2147483647], 'sframe-posi': [0, 2147483647],
  'superres-mode': [0, 4], 'gop-constraint-rc': [0, 1],
  lp: [0, 6], lookahead: [0, 120], 'film-grain': [0, 50], 'film-grain-denoise': [0, 1],
  'tile-rows': [0, 6], 'tile-columns': [0, 4], 'aq-mode': [0, 2],
  'min-qp': [0, 63], 'max-qp': [0, 63], 'color-range': [0, 1], 'chroma-sample-position': [0, 2],
  'color-primaries': [0, 255], 'transfer-characteristics': [0, 255],
  sharpness: [-7, 7], 'tf-strength': [0, 4],
  'superres-denom': [8, 16], 'superres-kf-denom': [8, 16],
  'qm-min': [0, 15], 'qm-max': [0, 15], 'chroma-qm-min': [0, 15], 'chroma-qm-max': [0, 15],
  'content-light': [0, 65535], rtc: [0, 1], tier: [0, 1],
}
function checkParameters(params, settings) {
  function invalid(key) {
    throw new Error(`El valor de «${key}» está fuera de rango o es incompatible con los demás ajustes.`)
  }
  for (const [key, value] of params) {
    // The bundled SVT parser only accepts whole seconds, even for "1.0s".
    if (key === 'keyint' && value.includes('.')) {
      throw new Error('Usa un número entero de fotogramas o de segundos para «keyint», por ejemplo 48 o 2s.')
    }
    // FFmpeg must support the conversion to our 8/10-bit 4:2:0 output as well as the AV1 tag.
    if (key === 'matrix-coefficients' && ![1, 2, 4, 5, 6, 7, 9].includes(Number(value))) {
      throw new Error('Para «matrix-coefficients» usa 1, 2, 4, 5, 6, 7 o 9 con la salida 4:2:0.')
    }
    const [min, max] = bounds[key] ?? [-2147483648, 2147483647]
    const values = value.split(',')
    if (key === 'content-light' && values.length !== 2) invalid(key)
    for (const item of values) {
      const n = Number(item.replace(/[bkms]$/, ''))
      if (!Number.isFinite(n) || n < min || n > max) invalid(key)
    }
  }
  for (const [min, max] of [['min-qp','max-qp'], ['qm-min','qm-max'], ['chroma-qm-min','chroma-qm-max'], ['minsection-pct','maxsection-pct']]) {
    if (Number(params.get(min)) > Number(params.get(max))) invalid(min)
  }
  const n = key => Number(params.get(key) ?? 0)
  // The encoder only accepts explicit switch frame positions in flexible ARF modes.
  if (params.has('sframe-posi') && ![3, 4].includes(n('sframe-mode'))) invalid('sframe-posi')
  if (n('sframe-dist') && params.has('sframe-mode') && !n('sframe-mode')) invalid('sframe-mode')
  if (n('tile-rows') + n('tile-columns') > 7) invalid('tile-columns')
  if (![0, 2, 3, 4].includes(n('startup-mg-size'))) invalid('startup-mg-size')
  if (n('film-grain-denoise') && !n('film-grain')) invalid('film-grain-denoise')
  if (n('gop-constraint-rc') && settings.mode === 'crf') invalid('gop-constraint-rc')
  if (n('rtc') && settings.twoPass) invalid('rtc')
  if (n('mbr-overshoot-pct') && !params.has('mbr')) invalid('mbr-overshoot-pct')
  if (settings.tune === 'ms-ssim') {
    for (const key of ['sharpness', 'variance-boost-strength', 'variance-boost-curve', 'enable-qm', 'qm-min', 'qm-max']) {
      if (params.has(key)) invalid(key)
    }
  }
}
module.exports = { checkParameters }
