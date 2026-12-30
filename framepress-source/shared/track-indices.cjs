'use strict'
function indexList(value, preview = false) {
  if (Array.isArray(value)) return value.filter(index => Number.isInteger(index) && index >= 1 && index <= 1024).slice(0, 64)
  if (typeof value !== 'string' || !value.trim()) return []
  const result = []
  for (const item of value.trim().split(/[\s,;]+/)) {
    const match = /^(\d+)(?:[-–](\d+))?$/.exec(item)
    if (!match) {
      if (preview === true) continue
      throw new Error('Introduce índices de pista como 1, 3 o 4-6.')
    }
    const first = Number(match[1])
    const last = Number(match[2] || first)
    if (first < 1 || last < first || last > 1024 || last - first >= 64) {
      if (preview === true) continue
      throw new Error('El rango de índices de pistas no es válido.')
    }
    for (let index = first; index <= last; index++) result.push(index)
    if (result.length > 64) throw new Error('Selecciona un máximo de 64 índices de pistas.')
  }
  return [...new Set(result)]
}

module.exports = { indexList }
