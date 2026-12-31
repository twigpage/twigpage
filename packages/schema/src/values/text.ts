/**
 * Reading values that people typed or pasted, and checking values before they are stored. German and English formats
 * are accepted.
 *
 * Numbers: a single `,` or `.` is always the decimal mark (`1,5` and `1.5` are both 1.5). Several of the same mark are
 * thousands separators (`1.234.567`, `1,234,567`). With both marks, the last one is the decimal mark (`1.234,56`,
 * `1,234.56`). Spaces, apostrophes, currency signs and a trailing `%` are ignored.
 */
export function parseNumber(text: string): number | null {
  let s = text
    .trim()
    .replace(/[\s  ']/g, '')
    .replace(/^[€$£]|[€$£%]$|^(EUR|USD|GBP)|(EUR|USD|GBP)$/gi, '')
    .replace(/^−/, '-')
  if (s === '') return null
  if (/^[+-]?\d+(\.\d+)?e[+-]?\d+$/i.test(s)) return finite(Number(s))
  if (!/^[+-]?[\d.,]+$/.test(s)) return null
  const sign = s.startsWith('-') ? -1 : 1
  s = s.replace(/^[+-]/, '')
  const dots = s.split('.').length - 1
  const commas = s.split(',').length - 1
  let normalized: string
  if (dots > 0 && commas > 0) {
    const decimal = s.lastIndexOf('.') > s.lastIndexOf(',') ? '.' : ','
    const group = decimal === '.' ? ',' : '.'
    const [whole = '', fraction, ...rest] = s.split(decimal)
    if (rest.length > 0 || fraction === undefined || !groupedOk(whole, group)) return null
    normalized = `${whole.replaceAll(group, '')}.${fraction}`
  } else if (dots > 1 || commas > 1) {
    const group = dots > 1 ? '.' : ','
    if (!groupedOk(s, group)) return null
    normalized = s.replaceAll(group, '')
  } else {
    normalized = s.replace(',', '.')
  }
  if (!/^\d*\.?\d+$|^\d+\.$/.test(normalized)) return null
  return finite(sign * Number(normalized))
}

const groupedOk = (whole: string, group: string): boolean =>
  !whole.includes(group) || new RegExp(`^\\d{1,3}(\\${group}\\d{3})+$`).test(whole)
const finite = (n: number): number | null => (Number.isFinite(n) ? n : null)

const TRUE = new Set(['true', 'yes', 'ja', 'y', 'j', 'x', '1', '✓', '✔', '☑', 'checked', 'wahr', 'on', 'done'])
const FALSE = new Set(['false', 'no', 'nein', 'n', '0', '', '☐', 'unchecked', 'falsch', 'off', '-'])
export function parseBoolean(text: string): boolean | null {
  const s = text.trim().toLowerCase()
  if (TRUE.has(s)) return true
  if (FALSE.has(s)) return false
  return null
}

/** Schemes that cannot run code in a browser. */
const URL_SCHEMES = new Set(['http:', 'https:', 'mailto:', 'tel:', 'ftp:', 'sftp:'])
export const MAX_URL = 2048

/** Checks a URL for storage: absolute, with a harmless scheme, without spaces or control characters. */
export function validUrl(text: string): boolean {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this refuses
  if (text.length > MAX_URL || /[\s\u0000-\u001f\u007f]/.test(text)) return false
  try {
    return URL_SCHEMES.has(new URL(text).protocol)
  } catch {
    return false
  }
}

/** Like `validUrl`, but accepts `example.com/path` as an https address. */
export function parseUrl(text: string): string | null {
  const s = text.trim()
  if (validUrl(s)) return s
  if (/^[\w-]+(\.[\w-]+)+(:\d+)?(\/\S*)?$/.test(s) && validUrl(`https://${s}`)) return `https://${s}`
  return null
}

export const MAX_EMAIL = 320
export const validEmail = (text: string): boolean =>
  text.length <= MAX_EMAIL && /^[^\s@<>()",;:]+@[^\s@<>()",;:.]+(\.[^\s@<>()",;:.]+)+$/.test(text)

export const MAX_PHONE = 50
export const validPhone = (text: string): boolean =>
  text.length <= MAX_PHONE && /^\+?[0-9 ()./-]+$/.test(text) && (text.match(/\d/g)?.length ?? 0) >= 3

/** The first `max` characters. Never ends with half of an emoji, which cannot be stored. */
export const cut = (text: string, max: number): string =>
  text.length > max ? text.slice(0, max).replace(/[\uD800-\uDBFF]$/, '') : text

/** Option names are at most this long; longer text is cut before it is compared or stored. */
export const MAX_OPTION_NAME = 200

/**
 * The option a typed or pasted name means: the one with exactly that name, else the first whose name differs only in
 * case. Spaces around the name do not count.
 */
export function optionNamed<T extends { name: string }>(options: readonly T[], name: string): T | undefined {
  const clean = cut(name.trim(), MAX_OPTION_NAME)
  if (clean === '') return undefined
  const lower = clean.toLowerCase()
  return (
    options.find((option) => option.name === clean) ?? options.find((option) => option.name.toLowerCase() === lower)
  )
}
