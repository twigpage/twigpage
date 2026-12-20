import { cleanPastedHtml, isOwnAddress } from './cleanHtml.ts'

/** Marks a paste or drop that we dispatch ourselves with cleaned data, so it is not cleaned twice. */
const CLEANED = 'application/x-twigpage-cleaned'

/** Content of our own editor, and what we have cleaned already. */
export const needsNoCleaning = (data: DataTransfer): boolean =>
  data.types.includes(CLEANED) || data.types.includes('blocknote/html')

/**
 * "Copy picture" in a browser gives the file and, beside it, HTML with nothing but the address of the picture on the
 * other website. Office programs also give a file, but as a picture of the text that is in their HTML.
 */
export function isOnlyPicture(html: string): boolean {
  const { body } = new DOMParser().parseFromString(html, 'text/html')
  return body.querySelectorAll('img').length === 1 && body.textContent.trim() === '' && !body.querySelector('table')
}

/** File managers give the names of the files as text. */
function isOnlyNames(text: string, files: readonly File[]): boolean {
  const lines = text.split(/\r?\n/).filter((line) => line.trim() !== '')
  return lines.length > 0 && lines.every((line) => files.some((file) => line.trim().endsWith(file.name)))
}

/** Whether cleaning takes out pictures: those of other websites become links, embedded ones their description. */
function losesPictures(html: string, origin: string): boolean {
  const { body } = new DOMParser().parseFromString(html, 'text/html')
  return [...body.querySelectorAll('img')].some(
    // Mails and websites count their readers with invisible pictures.
    (image) => !isOwnAddress(image.getAttribute('src') ?? '', origin) && image.getAttribute('width') !== '1',
  )
}

export interface Cleaned {
  /** What the editor gets instead. */
  data: DataTransfer
  /** There were pictures in it that the editor does not get. */
  lostPictures: boolean
}

/** What the editor should get from a clipboard or a drop, or null if it can take it as it is. */
export function cleanedTransfer(data: DataTransfer, origin: string): Cleaned | null {
  if (needsNoCleaning(data)) return null
  const html = data.getData('text/html')
  const files = Array.from(data.files)
  const onlyFiles = files.length > 0 && (html ? isOnlyPicture(html) : isOnlyNames(data.getData('text/plain'), files))
  if (!html && !onlyFiles) return null
  const next = new DataTransfer()
  next.setData(CLEANED, '1')
  if (onlyFiles) {
    for (const file of files) next.items.add(file)
    return { data: next, lostPictures: false }
  }
  for (const type of data.types) if (type !== 'text/html' && type !== 'Files') next.setData(type, data.getData(type))
  const clean = cleanPastedHtml(html, origin)
  next.setData('text/html', clean)
  return { data: next, lostPictures: losesPictures(html, origin) }
}
