/** Checks before an upload starts, so the person learns at once instead of after sending megabytes. */
export type FileProblem = { code: 'empty' } | { code: 'tooLarge'; maxBytes: number }

export function checkFile(file: { size: number }, maxBytes: number): FileProblem | null {
  if (file.size === 0) return { code: 'empty' }
  if (maxBytes > 0 && file.size > maxBytes) return { code: 'tooLarge', maxBytes }
  return null
}

/** 1536 → "1.5 KB". Decimal steps of 1024, like file managers show them. */
export function formatBytes(bytes: number, locale = 'en'): string {
  const units = ['B', 'KB', 'MB', 'GB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  const digits = unit === 0 || value >= 100 ? 0 : 1
  return `${value.toLocaleString(locale, { maximumFractionDigits: digits })} ${units[unit]}`
}

export const isPdf = (name: string, mime?: string): boolean =>
  mime === 'application/pdf' || /\.pdf$/i.test(name.split(/[?#]/)[0] ?? '')
