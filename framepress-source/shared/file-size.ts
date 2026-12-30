export function formatFileSize(size: number, number: Intl.NumberFormat) {
  if (size >= 1_000_000_000) return `${number.format(size / 1_000_000_000)} GB`
  if (size >= 1_000_000) return `${number.format(size / 1_000_000)} MB`
  if (size >= 1_000) return `${number.format(size / 1_000)} KB`
  return `${number.format(size)} B`
}

export function knownFileSize(size: unknown): size is number {
  return typeof size === 'number' && Number.isFinite(size) && size > 0
}

export function formatSizeDifference(original: number, final: number, decimal: Intl.NumberFormat) {
  const magnitude = Math.abs(final - original) / original * 100
  return magnitude > 0 && magnitude < 0.01 ? '<' + decimal.format(0.01) : decimal.format(magnitude)
}
